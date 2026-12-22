-- 077_email_config.sql — per-tenant email transport configuration.
--
-- 1) email_provider switch on tenant_settings (default 'none' = file-drop
--    only; zero behavior change for existing tenants until they configure one).
-- 2) mail_from on tenant_settings — shared "From" address for all sends.
-- 3) tenant_email_ses_settings — AWS SESv2 API credentials (secret encrypted).
-- 4) tenant_email_smtp_settings — generic SMTP credentials (password encrypted).
--
-- Secrets (secret_access_key_enc, password_enc) are AES-256-GCM encrypted
-- with a key derived from SESSION_SECRET using a DISTINCT salt from S3/SSO.

ALTER TABLE tenant_settings ADD COLUMN email_provider TEXT NOT NULL DEFAULT 'none'
  CHECK (email_provider IN ('none','ses','smtp'));

ALTER TABLE tenant_settings ADD COLUMN mail_from TEXT;

CREATE TABLE IF NOT EXISTS tenant_email_ses_settings (
  tenant_id             INTEGER PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  region                TEXT,
  access_key_id         TEXT,
  secret_access_key_enc TEXT,
  enabled               INTEGER NOT NULL DEFAULT 0,
  updated_at            TEXT
);

CREATE TABLE IF NOT EXISTS tenant_email_smtp_settings (
  tenant_id    INTEGER PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  host         TEXT,
  port         INTEGER,
  secure       INTEGER NOT NULL DEFAULT 0,
  username     TEXT,
  password_enc TEXT,
  enabled      INTEGER NOT NULL DEFAULT 0,
  updated_at   TEXT
);
