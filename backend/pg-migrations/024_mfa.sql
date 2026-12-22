-- IP-aware MFA: tenant policy, per-user methods, trusted networks.
-- Tenant-scoped tables (added to TENANT_SCOPED_TABLES). Pre-auth login
-- reads them via the raw db handle with an explicit tenant_id predicate.

CREATE TABLE IF NOT EXISTS tenant_mfa_settings (
  tenant_id                 integer PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  enabled                   integer NOT NULL DEFAULT 0,
  allow_email_otp           integer NOT NULL DEFAULT 1,
  allow_authenticator_app   integer NOT NULL DEFAULT 0,
  allow_security_text       integer NOT NULL DEFAULT 0,
  max_registered_ips        integer NOT NULL DEFAULT 10
                            CHECK (max_registered_ips >= 1 AND max_registered_ips <= 50),
  updated_at                text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE TABLE IF NOT EXISTS user_mfa_methods (
  id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id       integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  method        text NOT NULL CHECK (method IN ('email_otp', 'totp', 'security_text')),
  secret_enc    text,
  enabled       integer NOT NULL DEFAULT 1,
  verified_at   text,
  created_at    text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE (tenant_id, user_id, method)
);

CREATE INDEX IF NOT EXISTS idx_user_mfa_methods_user
  ON user_mfa_methods (user_id, tenant_id);

CREATE TABLE IF NOT EXISTS user_registered_ips (
  id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id       integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ip_address    text NOT NULL,
  user_agent    text,
  verified_via  text CHECK (verified_via IN ('email_otp', 'totp', 'security_text', 'first_setup')),
  first_seen_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  last_seen_at  text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE (tenant_id, user_id, ip_address)
);

CREATE INDEX IF NOT EXISTS idx_user_registered_ips_user
  ON user_registered_ips (user_id, tenant_id);

-- MFA email OTPs are distinct from passwordless login OTPs.
ALTER TABLE auth_tokens DROP CONSTRAINT IF EXISTS auth_tokens_kind_check;
ALTER TABLE auth_tokens ADD CONSTRAINT auth_tokens_kind_check
  CHECK (kind IN ('otp', 'reset', 'mfa'));
