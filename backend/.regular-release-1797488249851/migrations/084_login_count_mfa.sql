-- Optional daily login-count MFA (SQLite). Per-user skip counts, not tenant-wide.
ALTER TABLE tenant_mfa_settings ADD COLUMN login_count_mfa_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tenant_mfa_settings ADD COLUMN login_count_mfa_limit INTEGER NOT NULL DEFAULT 5;

CREATE TABLE IF NOT EXISTS user_daily_logins (
  tenant_id    INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  login_date   TEXT NOT NULL,
  login_count  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, user_id, login_date)
);

CREATE INDEX IF NOT EXISTS idx_user_daily_logins_user
  ON user_daily_logins (user_id, tenant_id, login_date);
