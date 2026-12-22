-- CMS-250: per-file upload limit defaults to 500 MB (was 5 MB), still
-- configurable per tenant (1..2048, constraint unchanged from migration 010).
--
-- Tenants still on the old 5 MB default move to 500 MB. A tenant an admin set
-- to any other value keeps it. (A tenant deliberately set to exactly 5 cannot be
-- told apart from the default, and moves too — accepted on the ticket.)
--
-- Safe at this size because uploads now stream to a temp file instead of being
-- held in memory (services/uploadedFile.ts).

ALTER TABLE tenant_settings ALTER COLUMN max_upload_mb SET DEFAULT 500;

UPDATE tenant_settings SET max_upload_mb = 500 WHERE max_upload_mb = 5;
