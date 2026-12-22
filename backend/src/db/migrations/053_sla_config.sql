-- 053_sla_config.sql
-- Per-lifecycle default SLA, per-document breach notification timestamp, and
-- a feature-level role_permissions table for "configure_lifecycle_sla".

ALTER TABLE lifecycles ADD COLUMN default_sla_days INTEGER;
ALTER TABLE documents  ADD COLUMN last_sla_breach_notified_at TEXT;

CREATE TABLE IF NOT EXISTS role_permissions (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id      INTEGER NOT NULL,
  role_id        INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission_key TEXT    NOT NULL,
  created_at     TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  UNIQUE (tenant_id, role_id, permission_key)
);
CREATE INDEX IF NOT EXISTS idx_role_permissions_tenant
  ON role_permissions (tenant_id, permission_key);

-- Seed configure_lifecycle_sla for Super Admin, Tenant Admin, and Compliance
-- Officer across all existing tenants.  OR IGNORE is safe on reruns.
INSERT OR IGNORE INTO role_permissions (tenant_id, role_id, permission_key)
SELECT r.tenant_id, r.id, 'configure_lifecycle_sla'
FROM   roles r
WHERE  r.slug IN ('super-admin','tenant-admin','compliance-officer');
