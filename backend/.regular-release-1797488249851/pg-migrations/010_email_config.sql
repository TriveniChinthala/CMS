-- 010_email_config.sql — per-tenant email transport configuration.

ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS email_provider TEXT NOT NULL DEFAULT 'none'
  CHECK (email_provider IN ('none','ses','smtp'));

ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS mail_from TEXT;

CREATE TABLE IF NOT EXISTS tenant_email_ses_settings (
  tenant_id             integer PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  region                text,
  access_key_id         text,
  secret_access_key_enc text,
  enabled               integer NOT NULL DEFAULT 0,
  updated_at            text
);

CREATE TABLE IF NOT EXISTS tenant_email_smtp_settings (
  tenant_id    integer PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  host         text,
  port         integer,
  secure       integer NOT NULL DEFAULT 0,
  username     text,
  password_enc text,
  enabled      integer NOT NULL DEFAULT 0,
  updated_at   text
);
