import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * Runs the backfill of migration 0100 (`uploads.file_field_upload`) against
 * legacy rows: an upload counts as a former FILE field file when a current
 * value, a stored version, an asset audit snapshot or its own create/copy
 * audit row shows it in a FILE field, and never otherwise.
 *
 * The SQL is the migration's own DO block, read from the file. Everything,
 * including the (append-only) audit rows, is written in one transaction that
 * is rolled back, so nothing stays behind.
 *
 * Opt-in via `WEAVESTREAM_RUN_DB_INTEGRATION_TESTS=1`, like the other
 * `*.db.spec.ts` files. Run locally with:
 *   WEAVESTREAM_RUN_DB_INTEGRATION_TESTS=1 pnpm --filter @weavestream/api test uploads.file-field-backfill.db
 */
const describeIfDb =
  process.env.WEAVESTREAM_RUN_DB_INTEGRATION_TESTS === '1' ? describe : describe.skip;

const MIGRATION = join(
  __dirname,
  '..',
  '..',
  '..',
  '..',
  'packages',
  'db',
  'prisma',
  'migrations',
  '0100_upload_file_field_flag',
  'migration.sql',
);

/** The backfill: the migration's DO block, as written. */
function backfillSql(): string {
  const match = /DO \$\$[\s\S]*?END \$\$;/.exec(readFileSync(MIGRATION, 'utf8'));
  if (!match) throw new Error('migration 0100 has no DO block');
  return match[0];
}

class Rollback extends Error {}

describeIfDb('migration 0100 backfill of uploads.file_field_upload (DB integration)', () => {
  const prisma = new PrismaService();

  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('flags exactly the uploads some record shows in a FILE field', async () => {
    const C = randomUUID();
    const C2 = randomUUID();
    const LAYOUT = randomUUID();
    const F_FILE = randomUUID();
    const F_TEXT = randomUUID();
    const A = randomUUID();
    const A2 = randomUUID();
    const U = {
      // Uploaded by the editor before v1.9.2 (asset id set), cleared from a
      // hidden field before version history: only the asset audit shows it.
      legacyCleared: randomUUID(),
      panel: randomUUID(),
      heldNow: randomUUID(),
      inVersion: randomUUID(),
      editorSince: randomUUID(),
      editorNeverLinked: randomUUID(),
      copyOfEditor: randomUUID(),
      copyOfCopy: randomUUID(),
      copyOfPanel: randomUUID(),
      namedOnlyByOtherCompanyAudit: randomUUID(),
      articleUpload: randomUUID(),
      upperCaseInAudit: randomUUID(),
      // Copies whose source upload row is gone (reaped after a delete).
      copyOfReapedEditor: randomUUID(),
      copyOfReapedInAudit: randomUUID(),
      // An asset copy into another company.
      copyInOtherCompany: randomUUID(),
    };
    // Sources that have audit rows but no upload row any more.
    const reapedEditor = randomUUID();
    const reapedInAudit = randomUUID();
    const expected: Record<string, boolean> = {
      legacyCleared: true,
      panel: false,
      heldNow: true,
      inVersion: true,
      editorSince: true,
      editorNeverLinked: false,
      copyOfEditor: true,
      copyOfCopy: true,
      copyOfPanel: false,
      namedOnlyByOtherCompanyAudit: false,
      articleUpload: false,
      upperCaseInAudit: true,
      copyOfReapedEditor: true,
      copyOfReapedInAudit: true,
      copyInOtherCompany: true,
    };
    const entry = (uploadId: string) => ({ uploadId, filename: 'f.txt' });
    const json = (value: unknown) => JSON.stringify(value);

    let flags: Record<string, boolean> = {};
    await prisma
      .$transaction(
        async (tx: Prisma.TransactionClient) => {
          await tx.$executeRaw`
            INSERT INTO companies (id, name, slug, updated_at) VALUES
              (${C}::uuid, 'Backfill spec', ${`backfill-${C}`}, now()),
              (${C2}::uuid, 'Backfill spec other', ${`backfill-${C2}`}, now())`;
          await tx.$executeRaw`
            INSERT INTO asset_layouts (id, name, slug, icon, color, updated_at)
            VALUES (${LAYOUT}::uuid, 'Backfill spec', ${`backfill-${LAYOUT}`}, 'dns', '#0d7d72', now())`;
          await tx.$executeRaw`
            INSERT INTO asset_fields (id, asset_layout_id, name, slug, field_type, position, updated_at) VALUES
              (${F_FILE}::uuid, ${LAYOUT}::uuid, 'Docs', 'docs', 'FILE', 0, now()),
              (${F_TEXT}::uuid, ${LAYOUT}::uuid, 'Notes', 'notes', 'TEXT', 1, now())`;
          await tx.$executeRaw`
            INSERT INTO assets (id, company_id, asset_layout_id, name, updated_at) VALUES
              (${A}::uuid, ${C}::uuid, ${LAYOUT}::uuid, 'A', now()),
              (${A2}::uuid, ${C2}::uuid, ${LAYOUT}::uuid, 'A2', now())`;

          for (const [key, uploadId] of Object.entries(U)) {
            const type = key === 'articleUpload' ? 'article' : 'asset';
            const attachedTo = key === 'editorNeverLinked' || key === 'articleUpload' ? null : A;
            const [company, asset] = key === 'copyInOtherCompany' ? [C2, A2] : [C, attachedTo];
            await tx.$executeRaw`
              INSERT INTO uploads (id, company_id, filename, mime_type, size_bytes, storage_key, sha256,
                                   attached_to_type, attached_to_id, file_field_upload)
              VALUES (${uploadId}::uuid, ${company}::uuid, ${key}, 'text/plain', 1, ${`backfill-spec/${uploadId}`},
                      'x', ${type}, ${asset}::uuid, false)`;
          }

          await tx.$executeRaw`
            INSERT INTO asset_field_values (id, asset_id, asset_field_id, value, updated_at, company_id) VALUES
              (gen_random_uuid(), ${A}::uuid, ${F_FILE}::uuid, ${json([entry(U.heldNow)])}::jsonb, now(), ${C}::uuid),
              -- A TEXT field value naming an upload id is not a FILE value.
              (gen_random_uuid(), ${A}::uuid, ${F_TEXT}::uuid, ${json([entry(U.panel)])}::jsonb, now(), ${C}::uuid)`;
          await tx.$executeRaw`
            INSERT INTO asset_versions (asset_id, company_id, version, name, field_values)
            VALUES (${A}::uuid, ${C}::uuid, 1, 'A', ${json({ [F_FILE]: [entry(U.inVersion)], [F_TEXT]: 'text' })}::jsonb)`;

          const audit = async (
            action: string,
            entityType: string,
            entityId: string,
            companyId: string,
            before: unknown,
            after: unknown,
          ) => {
            await tx.$executeRaw`
              INSERT INTO audit_log (id, action, entity_type, entity_id, company_id, before, after)
              VALUES (gen_random_uuid(), ${action}, ${entityType}, ${entityId}, ${companyId}::uuid,
                      ${json(before)}::jsonb, ${json(after)}::jsonb)`;
          };
          // Asset audit snapshots: `fieldValues` keyed by slug.
          await audit('asset.update', 'Asset', A, C,
            { name: 'A', fieldValues: { docs: [entry(U.legacyCleared), entry(reapedInAudit)], notes: 'x' } },
            { name: 'A', fieldValues: { docs: [entry(U.upperCaseInAudit.toUpperCase())], notes: 'x' } });
          await audit('asset.update', 'Asset', A2, C2,
            { name: 'A2', fieldValues: { docs: [entry(U.namedOnlyByOtherCompanyAudit)] } },
            { name: 'A2', fieldValues: { docs: [entry(U.articleUpload)] } });
          // Upload create rows: the old editor and the panel name the asset;
          // the editor since v1.9.2 does not.
          await audit('upload.create', 'Upload', U.legacyCleared, C, null, { attachedToType: 'asset', attachedToId: A });
          await audit('upload.create', 'Upload', U.panel, C, null, { attachedToType: 'asset', attachedToId: A });
          await audit('upload.create', 'Upload', U.editorSince, C, null, { attachedToType: 'asset', attachedToId: null });
          await audit('upload.create', 'Upload', U.editorNeverLinked, C, null, { attachedToType: 'asset', attachedToId: null });
          await audit('upload.copy', 'Upload', U.copyOfEditor, C, null, { sourceUploadId: U.editorSince });
          await audit('upload.copy', 'Upload', U.copyOfCopy, C, null, { sourceUploadId: U.copyOfEditor });
          await audit('upload.copy', 'Upload', U.copyOfPanel, C, null, { sourceUploadId: U.panel });
          await audit('upload.create', 'Upload', reapedEditor, C, null, { attachedToType: 'asset', attachedToId: null });
          await audit('upload.copy', 'Upload', U.copyOfReapedEditor, C, null, { sourceUploadId: reapedEditor });
          await audit('upload.copy', 'Upload', U.copyOfReapedInAudit, C, null, { sourceUploadId: reapedInAudit });
          await audit('upload.copy', 'Upload', U.copyInOtherCompany, C2, null, {
            sourceUploadId: U.heldNow,
            sourceCompanyId: C,
          });

          await tx.$executeRawUnsafe(backfillSql());

          const rows = await tx.$queryRaw<Array<{ id: string; file_field_upload: boolean }>>`
            SELECT id::text AS id, file_field_upload FROM uploads
             WHERE company_id IN (${C}::uuid, ${C2}::uuid)`;
          const byId = new Map(rows.map((r) => [r.id, r.file_field_upload]));
          flags = Object.fromEntries(Object.entries(U).map(([key, uploadId]) => [key, byId.get(uploadId)!]));
          throw new Rollback();
        },
        { timeout: 30_000 },
      )
      .catch((err: unknown) => {
        if (!(err instanceof Rollback)) throw err;
      });

    expect(flags).toEqual(expected);
  });
});
