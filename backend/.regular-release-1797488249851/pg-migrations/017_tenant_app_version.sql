-- Per-tenant application version assignment (Super Admin only).
-- Platform system versions stay in platform_app_version*; tenants get an
-- assigned display version that can be:
--   manual  — Super Admin enters a new YYRQ.N for that tenant
--   system  — Super Admin picks from platform history (manual/auto/seed)

CREATE TABLE IF NOT EXISTS tenant_app_version (
  tenant_id         INTEGER PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  version           TEXT NOT NULL,
  display_label     TEXT NOT NULL,
  assignment_mode   TEXT NOT NULL CHECK (assignment_mode IN ('manual', 'system')),
  system_history_id BIGINT REFERENCES platform_app_version_history(id),
  notes             TEXT,
  updated_by        INTEGER REFERENCES super_admins(id),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tenant_app_version_history (
  id                BIGSERIAL PRIMARY KEY,
  tenant_id         INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  version           TEXT NOT NULL,
  display_label     TEXT NOT NULL,
  assignment_mode   TEXT NOT NULL CHECK (assignment_mode IN ('manual', 'system')),
  system_history_id BIGINT REFERENCES platform_app_version_history(id),
  notes             TEXT,
  changed_by        INTEGER REFERENCES super_admins(id),
  changed_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_tenant_app_version_history_tenant
  ON tenant_app_version_history (tenant_id, changed_at DESC);
