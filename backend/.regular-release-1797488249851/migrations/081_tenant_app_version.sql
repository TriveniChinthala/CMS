-- Per-tenant application version assignment (Super Admin only).
-- Legacy SQLite parity with pg-migrations/017_tenant_app_version.sql.

CREATE TABLE IF NOT EXISTS tenant_app_version (
  tenant_id         INTEGER PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  version           TEXT NOT NULL,
  display_label     TEXT NOT NULL,
  assignment_mode   TEXT NOT NULL CHECK (assignment_mode IN ('manual', 'system')),
  system_history_id INTEGER REFERENCES platform_app_version_history(id),
  notes             TEXT,
  updated_by        INTEGER REFERENCES super_admins(id),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS tenant_app_version_history (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id         INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  version           TEXT NOT NULL,
  display_label     TEXT NOT NULL,
  assignment_mode   TEXT NOT NULL CHECK (assignment_mode IN ('manual', 'system')),
  system_history_id INTEGER REFERENCES platform_app_version_history(id),
  notes             TEXT,
  changed_by        INTEGER REFERENCES super_admins(id),
  changed_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_tenant_app_version_history_tenant
  ON tenant_app_version_history (tenant_id, changed_at DESC);
