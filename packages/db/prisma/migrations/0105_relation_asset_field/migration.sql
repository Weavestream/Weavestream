-- Remember which ASSET_REFERENCE field wrote a link.
--
-- A link written by a field was known only by its label (the field's slug, or
-- its `relationType` option). After the slug or the label changed, a save
-- cleaned up links under the new label only, so the old row stayed for good,
-- and nothing told that it came from a field that may be hidden from clients.
-- NULL = the link was made by a person or an integration.
--
-- Backfill: name the field for each existing asset-to-asset link that a field
-- wrote. Nothing is deleted. A link bound to an integration is never claimed.
-- The candidates are the reference fields (archived ones too) on the layout of
-- the source asset. In order of strength:
--   1. the field's current label matches and its stored value holds the target;
--   2. a former label matches and its stored value holds the target. Former
--      labels come from the `layout.field.updated` audit rows, which keep the
--      old slug and options;
--   3. the field's current or a former label matches;
--   4. no label matches, but the field's stored value holds the target.
-- A link that a person or an integration made, as its audit rows say, is never
-- claimed. `relation.create` counts only when it was written together with the
-- link: adding a link that already exists writes the same audit row later.
-- 4 does not apply to the default label `manual`.
-- Between equal candidates, a hidden or archived field wins, so an unclear
-- link stays away from client users.
-- The gap: a link that a field wrote before a change that has no audit row,
-- and whose target the field no longer holds, stays NULL.
--
-- The backfill is one DO block, so a test can run exactly this SQL against
-- legacy data (`relations.field-links.db.spec.ts`).

ALTER TABLE "relations" ADD COLUMN "asset_field_id" UUID;

ALTER TABLE "relations"
  ADD CONSTRAINT "relations_asset_field_id_fkey"
  FOREIGN KEY ("asset_field_id") REFERENCES "asset_fields"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

CREATE INDEX "relations_asset_field_id_idx" ON "relations"("asset_field_id");

DO $$
BEGIN
  WITH "labels" AS (
    SELECT f."id" AS field_id,
           COALESCE(NULLIF(f."options" ->> 'relationType', ''), f."slug") AS label,
           true AS is_current
      FROM "asset_fields" f
     WHERE f."field_type" = 'ASSET_REFERENCE'
    UNION
    SELECT f."id", former.label, false
      FROM "audit_log" al
      JOIN "asset_fields" f
        ON f."id"::text = al."entity_id" AND f."field_type" = 'ASSET_REFERENCE'
      CROSS JOIN LATERAL (VALUES
        (al."before" ->> 'slug'),
        (al."before" -> 'options' ->> 'relationType')
      ) AS former(label)
     WHERE al."entity_type" = 'AssetField'
       AND al."action" = 'layout.field.updated'
       AND former.label <> ''
  ),
  "candidates" AS (
    SELECT r."id" AS relation_id,
           r."relation_type",
           f."id" AS field_id,
           (f."archived_at" IS NULL AND f."visible_to_clients") AS is_shown,
           EXISTS (
             SELECT 1 FROM "labels" l
              WHERE l.field_id = f."id" AND l.label = r."relation_type" AND l.is_current
           ) AS has_current_label,
           EXISTS (
             SELECT 1 FROM "labels" l
              WHERE l.field_id = f."id" AND l.label = r."relation_type"
           ) AS has_label,
           EXISTS (
             SELECT 1 FROM "asset_field_values" afv
              WHERE afv."asset_id" = a."id"
                AND afv."asset_field_id" = f."id"
                AND lower(afv."value"::text)::jsonb ? r."target_id"::text
           ) AS holds_target,
           EXISTS (
             SELECT 1 FROM "audit_log" al
              WHERE al."entity_type" = 'Relation'
                AND al."entity_id" = r."id"::text
                AND (
                  al."action" IN ('integration.relation.created', 'integration.relation.updated')
                  OR (al."action" = 'relation.create'
                      AND al."created_at" < r."created_at" + interval '5 seconds')
                )
           ) AS made_by_other
      FROM "relations" r
      JOIN "assets" a ON a."id" = r."source_id" AND a."company_id" = r."company_id"
      JOIN "asset_fields" f
        ON f."asset_layout_id" = a."asset_layout_id" AND f."field_type" = 'ASSET_REFERENCE'
     WHERE r."source_type" = 'Asset'
       AND r."target_type" = 'Asset'
       AND NOT EXISTS (
         SELECT 1 FROM "integration_sync_records" isr WHERE isr."relation_id" = r."id"
       )
  ),
  "ranked" AS (
    SELECT relation_id, field_id, is_shown,
           CASE
             WHEN made_by_other THEN NULL
             WHEN has_current_label AND holds_target THEN 1
             WHEN has_label AND holds_target THEN 2
             WHEN has_label THEN 3
             WHEN holds_target AND "relation_type" <> 'manual' THEN 4
           END AS strength
      FROM "candidates"
  ),
  "owners" AS (
    SELECT DISTINCT ON (relation_id) relation_id, field_id
      FROM "ranked"
     WHERE strength IS NOT NULL
     ORDER BY relation_id, strength, is_shown, field_id
  )
  UPDATE "relations" r
     SET "asset_field_id" = o.field_id
    FROM "owners" o
   WHERE r."id" = o.relation_id;
END $$;
