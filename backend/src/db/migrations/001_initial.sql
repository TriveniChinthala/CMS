-- 001_initial.sql — platform tables

CREATE TABLE IF NOT EXISTS migrations (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  filename  TEXT UNIQUE NOT NULL,
  run_at    TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS tenants (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  name                TEXT NOT NULL,
  slug                TEXT UNIQUE NOT NULL,
  logo_url            TEXT,
  primary_color       TEXT DEFAULT '#3B3B98',
  status              TEXT DEFAULT 'active',
  company_type        TEXT,
  home_country        TEXT,
  operating_countries TEXT,
  compliance_profile  TEXT,
  settings            TEXT,
  created_at          TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS super_admins (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  name          TEXT,
  created_at    TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS system_audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id    INTEGER,
  actor_type  TEXT,
  action      TEXT,
  target_type TEXT,
  target_id   INTEGER,
  before_json TEXT,
  after_json  TEXT,
  ip_address  TEXT,
  user_agent  TEXT,
  created_at  TEXT DEFAULT CURRENT_TIMESTAMP
);
