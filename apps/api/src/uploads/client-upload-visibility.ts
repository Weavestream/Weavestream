import { Prisma } from '@prisma/client';

/**
 * The entries of a FILE field value (`[{ uploadId, ... }]`) as rows of
 * `e(entry)`, for a lateral join. A value that is not an array has none.
 *
 * Compare `lower(e.entry ->> 'uploadId')` with an upload id: the id inside
 * the JSON is text in whatever case it was submitted, while a uuid column
 * always prints in lower case.
 */
export const fileEntriesSql = Prisma.sql`jsonb_array_elements(
  CASE WHEN jsonb_typeof(afv.value) = 'array' THEN afv.value ELSE '[]'::jsonb END
) AS e(entry)`;

/**
 * SQL form of the CLIENT_USER read rule for one upload row, for queries that
 * cannot afford to check rows one by one (search paging and totals).
 *
 * It must stay in step with `UploadsService.assertReadable`, which is the
 * rule of record; `search.client-uploads.db.spec.ts` runs both over the same
 * fixtures and compares them. Parent by `attached_to_type`:
 *
 *   password     -> visible, non-archived password of the same company
 *   asset_field  -> visible, non-archived field
 *   article      -> with a parent: visible, non-archived article; without one:
 *                   embedded in the live body (content, else markdown_source)
 *                   of a visible, non-archived article
 *   asset        -> held by a FILE field value: only if at least one such field
 *                   is visible and not archived; otherwise not if it was ever
 *                   a FILE field value (`file_field_upload`); otherwise, when
 *                   linked to an asset, only if that asset still exists in
 *                   the company; when unlinked, only for its uploader
 *   anything else, including no type -> not readable
 *
 * A soft-deleted upload is not readable. An embedded URL must name the
 * upload's own company, so this is never wider than the rule of record, which
 * looks at the upload id only (the URL of another company does not resolve to
 * this file). The body is searched for that fixed text, with no pattern.
 *
 * `uploadAlias` is the alias of the `uploads` row in the surrounding query (a
 * constant of the caller, never user input); the actor id is a bound value.
 */
export function clientReadableUploadSql(uploadAlias: 'u' | 'c', actorId: string): Prisma.Sql {
  const u = Prisma.raw(uploadAlias);
  return Prisma.sql`(
    ${u}.deleted_at IS NULL
    AND CASE ${u}.attached_to_type
      WHEN 'password' THEN ${u}.attached_to_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM passwords p
        WHERE p.id = ${u}.attached_to_id AND p.company_id = ${u}.company_id
          AND p.archived_at IS NULL AND p.visible_to_clients = TRUE
      )
      WHEN 'asset_field' THEN ${u}.attached_to_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM asset_fields f
        WHERE f.id = ${u}.attached_to_id AND f.visible_to_clients = TRUE AND f.archived_at IS NULL
      )
      WHEN 'article' THEN CASE
        WHEN ${u}.attached_to_id IS NOT NULL THEN EXISTS (
          SELECT 1 FROM articles a
          WHERE a.id = ${u}.attached_to_id AND a.company_id = ${u}.company_id
            AND a.visible_to_clients = TRUE AND a.archived_at IS NULL
        )
        ELSE EXISTS (
          SELECT 1 FROM articles a
          WHERE a.company_id = ${u}.company_id
            AND a.visible_to_clients = TRUE AND a.archived_at IS NULL
            AND position(
              '/api/v1/companies/' || ${u}.company_id::text || '/uploads/' || ${u}.id::text
              IN lower(COALESCE(a.content::text, a.markdown_source))
            ) > 0
        ) END
      WHEN 'asset' THEN COALESCE(
        (
          SELECT bool_or(f.visible_to_clients AND f.archived_at IS NULL)
          FROM asset_field_values afv
          JOIN asset_fields f ON f.id = afv.asset_field_id AND f.field_type = 'FILE'
          CROSS JOIN LATERAL ${fileEntriesSql}
          WHERE afv.company_id = ${u}.company_id
            AND lower(e.entry ->> 'uploadId') = ${u}.id::text
        ),
        CASE
          WHEN ${u}.file_field_upload THEN FALSE
          WHEN ${u}.attached_to_id IS NOT NULL THEN EXISTS (
            SELECT 1 FROM assets a
            WHERE a.id = ${u}.attached_to_id AND a.company_id = ${u}.company_id
          )
          ELSE ${u}.uploader_id = ${actorId}::uuid
        END,
        FALSE
      )
      ELSE FALSE
    END
  )`;
}

/**
 * Orders an asset save that puts uploads in FILE fields against the
 * confirmation of those uploads. A save can name an upload before its row
 * exists (the id is known from the presign), so each side flags
 * `file_field_upload` with what it can see: the save the rows that exist,
 * confirmation the field values already committed. The save holds a shared
 * lock per upload until it commits; confirmation takes the exclusive lock,
 * then reads the field values and creates the row in the same transaction.
 * Whichever gets the lock second sees the other's committed write. Saves
 * never wait for each other.
 */
export async function lockFileFieldUploads(
  tx: Prisma.TransactionClient,
  uploadIds: string[],
  mode: 'save' | 'confirm',
): Promise<void> {
  const keys = [...new Set(uploadIds.map((id) => `upload-file-field:${id.toLowerCase()}`))].sort();
  if (keys.length === 0) return;
  // Sorted, and the subquery keeps that order, so the locks are taken in it.
  await (mode === 'save'
    ? tx.$executeRaw`
        SELECT pg_advisory_xact_lock_shared(hashtextextended(k.key, 0))
          FROM (SELECT key FROM unnest(${keys}::text[]) WITH ORDINALITY AS u(key, n) ORDER BY n OFFSET 0) AS k`
    : tx.$executeRaw`
        SELECT pg_advisory_xact_lock(hashtextextended(k.key, 0))
          FROM (SELECT key FROM unnest(${keys}::text[]) WITH ORDINALITY AS u(key, n) ORDER BY n OFFSET 0) AS k`);
}
