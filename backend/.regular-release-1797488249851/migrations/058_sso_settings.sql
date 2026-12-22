-- 058_sso_settings.sql — per-tenant OpenID Connect SSO configuration.
-- One row per tenant. client_secret_enc holds the AES-256-GCM-encrypted
-- client secret (encrypted app-side with a key derived from SESSION_SECRET).

CREATE TABLE IF NOT EXISTS tenant_sso_settings (
  tenant_id          INTEGER PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  issuer_url         TEXT NOT NULL DEFAULT '',
  client_id          TEXT NOT NULL DEFAULT '',
  client_secret_enc  TEXT NOT NULL DEFAULT '',
  enabled            INTEGER NOT NULL DEFAULT 0,
  enforce            INTEGER NOT NULL DEFAULT 0,
  updated_at         TEXT NOT NULL DEFAULT (datetime('now'))
);
