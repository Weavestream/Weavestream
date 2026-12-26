-- Optional Cloudflare setting: archive a domain whose lapsed registration
-- Cloudflare stopped listing. The first miss sets this date; a later sync
-- that still finds no registration archives the domain once it has passed.
-- NULL = no archive is pending, which is right for every existing row.
ALTER TABLE "monitored_domains"
    ADD COLUMN "registrar_archive_after" TIMESTAMP(3);

-- Older versions stored any key in this config. Only a save that passes the
-- access check may turn the setting on, so a key that is already there is
-- removed: every existing integration starts with the setting off.
UPDATE "integrations"
   SET "config" = "config" - 'autoArchiveExpiredDomains'
 WHERE "driver" = 'cloudflare'
   AND "config" ? 'autoArchiveExpiredDomains';
