-- Remember which asset uploads were ever the value of a FILE field.
--
-- An asset upload row records only the asset, so a file that a FILE field no
-- longer holds (cleared, replaced, or the field removed) looked like a panel
-- attachment, and client users could read it even when the field it came from
-- was hidden from them. The flag is set when an asset save puts the upload in
-- a FILE field and is never cleared; a flagged upload no field holds is
-- not readable by client users.
--
-- Backfill, only for `asset` uploads. First collect the id of every upload
-- some record shows in a FILE field, with its company, whether or not the
-- upload row still exists:
--   1. held by a FILE field value now;
--   2. held by a FILE field value in any stored asset version;
--   3. held by a FILE field value in an asset audit row: `asset.create` and
--      `asset.update` keep the full field values (`fieldValues`, keyed by
--      slug) in `before`/`after`, and only FILE entries carry an `uploadId`.
--      This covers files cleared before version history existed, including
--      those the editor before v1.9.2 uploaded with the asset id already set;
--   4. created by the FILE field editor since v1.9.2: its `upload.create`
--      audit row names the `asset` type with no asset id (panel attachments
--      always name the asset), and an asset save linked it since or an asset
--      copy copied it;
--   5. copied (asset copy, `upload.copy`) from a collected upload, repeated so
--      a copy of a copy is collected too. A copy is collected from the audit
--      rows alone, so it is flagged even when its source row is gone.
-- Then flag the collected uploads. An upload that no field, version or audit
-- row ever showed in a FILE field stays unflagged and keeps the
-- panel-attachment rule. The gap: a file cleared from a field before asset
-- version history existed, whose asset audit row is missing or no longer
-- holds the field values (pruned or scrubbed by an operator, or never written
-- because the audit write failed after the save), cannot be told from a panel
-- attachment. The audit log is never pruned automatically. The changelog
-- tells operators to check such files.
--
-- All backfill steps are in the one DO block below, so a test can run exactly
-- this SQL against legacy data (`uploads.file-field-backfill.db.spec.ts`).

ALTER TABLE "uploads"
  ADD COLUMN "file_field_upload" BOOLEAN NOT NULL DEFAULT false;

DO $$
DECLARE
  added INTEGER;
BEGIN
  CREATE TEMP TABLE "file_field_upload_ids" (
    "company_id" UUID NOT NULL,
    "upload_id" TEXT NOT NULL,
    PRIMARY KEY ("company_id", "upload_id")
  );

  -- 1. Held by a FILE field value now.
  INSERT INTO "file_field_upload_ids" ("company_id", "upload_id")
  SELECT DISTINCT afv."company_id", lower(e.entry ->> 'uploadId')
    FROM "asset_field_values" afv
    JOIN "asset_fields" f ON f."id" = afv."asset_field_id" AND f."field_type" = 'FILE'
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(afv."value") = 'array' THEN afv."value" ELSE '[]'::jsonb END
    ) AS e(entry)
   WHERE jsonb_typeof(e.entry) = 'object'
     AND jsonb_typeof(e.entry -> 'uploadId') = 'string'
  ON CONFLICT DO NOTHING;

  -- 2. Held by a FILE field value in a stored asset version (`field_values`
  --    is keyed by asset_fields.id, values as stored in asset_field_values).
  INSERT INTO "file_field_upload_ids" ("company_id", "upload_id")
  SELECT DISTINCT av."company_id", lower(e.entry ->> 'uploadId')
    FROM "asset_versions" av
    CROSS JOIN LATERAL jsonb_each(
      CASE WHEN jsonb_typeof(av."field_values") = 'object' THEN av."field_values" ELSE '{}'::jsonb END
    ) AS fv(field_id, value)
    JOIN "asset_fields" f ON f."id"::text = fv.field_id AND f."field_type" = 'FILE'
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(fv.value) = 'array' THEN fv.value ELSE '[]'::jsonb END
    ) AS e(entry)
   WHERE jsonb_typeof(e.entry) = 'object'
     AND jsonb_typeof(e.entry -> 'uploadId') = 'string'
  ON CONFLICT DO NOTHING;

  -- 3. Held by a FILE field value in an asset audit row.
  INSERT INTO "file_field_upload_ids" ("company_id", "upload_id")
  SELECT DISTINCT al."company_id", lower(e.entry ->> 'uploadId')
    FROM "audit_log" al
    CROSS JOIN LATERAL (VALUES (al."before" -> 'fieldValues'), (al."after" -> 'fieldValues')) AS s(field_values)
    CROSS JOIN LATERAL jsonb_each(
      CASE WHEN jsonb_typeof(s.field_values) = 'object' THEN s.field_values ELSE '{}'::jsonb END
    ) AS fv(slug, value)
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(fv.value) = 'array' THEN fv.value ELSE '[]'::jsonb END
    ) AS e(entry)
   WHERE al."entity_type" = 'Asset'
     AND al."company_id" IS NOT NULL
     AND jsonb_typeof(e.entry) = 'object'
     AND jsonb_typeof(e.entry -> 'uploadId') = 'string'
  ON CONFLICT DO NOTHING;

  -- 4. Uploaded by a FILE field editor (no asset id at upload), and linked to
  --    an asset since or copied by an asset copy.
  INSERT INTO "file_field_upload_ids" ("company_id", "upload_id")
  SELECT DISTINCT al."company_id", lower(al."entity_id")
    FROM "audit_log" al
   WHERE al."entity_type" = 'Upload'
     AND al."action" = 'upload.create'
     AND al."company_id" IS NOT NULL
     AND al."after" ->> 'attachedToType' = 'asset'
     AND al."after" ->> 'attachedToId' IS NULL
     AND (
       EXISTS (
         SELECT 1
           FROM "uploads" u
          WHERE u."id"::text = lower(al."entity_id")
            AND u."company_id" = al."company_id"
            AND u."attached_to_id" IS NOT NULL
       )
       OR EXISTS (
         SELECT 1
           FROM "audit_log" c
          WHERE c."entity_type" = 'Upload'
            AND c."action" = 'upload.copy'
            AND lower(c."after" ->> 'sourceUploadId') = lower(al."entity_id")
       )
     )
  ON CONFLICT DO NOTHING;

  -- 5. Copies of collected uploads, to any depth (each pass collects at least
  --    one more id or stops). A copy row is in the target company; its audit
  --    row names the source and, since the copy was added, the source company.
  LOOP
    INSERT INTO "file_field_upload_ids" ("company_id", "upload_id")
    SELECT DISTINCT c."company_id", lower(c."entity_id")
      FROM "audit_log" c
      JOIN "file_field_upload_ids" src
        ON src."upload_id" = lower(c."after" ->> 'sourceUploadId')
       AND (c."after" ->> 'sourceCompanyId' IS NULL
            OR lower(c."after" ->> 'sourceCompanyId') = src."company_id"::text)
     WHERE c."entity_type" = 'Upload'
       AND c."action" = 'upload.copy'
       AND c."company_id" IS NOT NULL
    ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS added = ROW_COUNT;
    EXIT WHEN added = 0;
  END LOOP;

  UPDATE "uploads" u
     SET "file_field_upload" = true
    FROM "file_field_upload_ids" ids
   WHERE u."attached_to_type" = 'asset'
     AND u."company_id" = ids."company_id"
     AND u."id"::text = ids."upload_id";

  DROP TABLE "file_field_upload_ids";
END $$;
