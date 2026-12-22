-- IP-aware MFA: tenant policy, per-user methods, trusted networks.
CREATE TABLE IF NOT EXISTS tenant_mfa_settings (
  tenant_id                 INTEGER PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  enabled                   INTEGER NOT NULL DEFAULT 0,
  allow_email_otp           INTEGER NOT NULL DEFAULT 1,
  allow_authenticator_app   INTEGER NOT NULL DEFAULT 0,
  allow_security_text       INTEGER NOT NULL DEFAULT 0,
  max_registered_ips        INTEGER NOT NULL DEFAULT 10
                            CHECK (max_registered_ips >= 1 AND max_registered_ips <= 50),
  updated_at                TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS user_mfa_methods (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  method        TEXT NOT NULL CHECK (method IN ('email_otp', 'totp', 'security_text')),
  secret_enc    TEXT,
  enabled       INTEGER NOT NULL DEFAULT 1,
  verified_at   TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, user_id, method)
);

CREATE INDEX IF NOT EXISTS idx_user_mfa_methods_user
  ON user_mfa_methods (user_id, tenant_id);

CREATE TABLE IF NOT EXISTS user_registered_ips (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ip_address    TEXT NOT NULL,
  user_agent    TEXT,
  verified_via  TEXT CHECK (verified_via IN ('email_otp', 'totp', 'security_text', 'first_setup')),
  first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen_at  TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, user_id, ip_address)
);

CREATE INDEX IF NOT EXISTS idx_user_registered_ips_user
  ON user_registered_ips (user_id, tenant_id);
