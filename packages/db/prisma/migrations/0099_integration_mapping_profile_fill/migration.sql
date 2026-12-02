-- Opt-in company profile fill per integration company mapping (HaloPSA).
-- Additive only: both columns have defaults, so existing rows need no backfill
-- and existing mappings keep the old behaviour (no company writes).
ALTER TABLE "integration_company_mappings"
  ADD COLUMN "profile_fill_enabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "profile_fill_checksums" JSONB NOT NULL DEFAULT '{}';
