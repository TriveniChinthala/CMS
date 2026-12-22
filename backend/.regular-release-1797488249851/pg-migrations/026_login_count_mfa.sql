-- Optional daily login-count MFA: after N known-network skips for that user
-- in a UTC day, that user's next known-network sign-in requires MFA.
-- Counts are per user (PRIMARY KEY tenant_id, user_id, login_date), not tenant-wide.

ALTER TABLE tenant_mfa_settings
  ADD COLUMN IF NOT EXISTS login_count_mfa_enabled integer NOT NULL DEFAULT 0;

ALTER TABLE tenant_mfa_settings
  ADD COLUMN IF NOT EXISTS login_count_mfa_limit integer NOT NULL DEFAULT 5;

ALTER TABLE tenant_mfa_settings
  DROP CONSTRAINT IF EXISTS tenant_mfa_settings_login_count_limit_check;

ALTER TABLE tenant_mfa_settings
  ADD CONSTRAINT tenant_mfa_settings_login_count_limit_check
  CHECK (login_count_mfa_limit >= 1 AND login_count_mfa_limit <= 50);

CREATE TABLE IF NOT EXISTS user_daily_logins (
  tenant_id    integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id      integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  login_date   text NOT NULL,
  login_count  integer NOT NULL DEFAULT 0
               CHECK (login_count >= 0),
  PRIMARY KEY (tenant_id, user_id, login_date)
);

CREATE INDEX IF NOT EXISTS idx_user_daily_logins_user
  ON user_daily_logins (user_id, tenant_id, login_date);
