-- Per-tenant maximum asset upload size, in whole megabytes.
--
-- Default 5 MB. Deliberately NOT capped by a policy ceiling: a tenant admin may
-- raise it as far as they need (the UI asks for confirmation above 50 MB). The
-- CHECK is input sanity only — uploads are buffered in memory, so a mistyped
-- value must not be able to overflow or exhaust the process.
--
-- Enforced per request in routes/assets.ts, which builds its multer instance
-- from this value so an oversized stream is aborted rather than buffered.
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS max_upload_mb integer NOT NULL DEFAULT 5;

ALTER TABLE tenant_settings DROP CONSTRAINT IF EXISTS tenant_settings_max_upload_mb_check;
ALTER TABLE tenant_settings ADD CONSTRAINT tenant_settings_max_upload_mb_check
  CHECK (max_upload_mb >= 1 AND max_upload_mb <= 2048);
