-- Step 20: indications reference table.
-- A tenant-scoped picklist sourced per molecule (e.g. Empagliflozin → T2DM,
-- T2DM-CV, T2DM-CKD, HFrEF, HFpEF). Documents reference indications by
-- `code` inside their data_json under the indication_disease multi-select.
-- Lives in tenant_id space and obeys the tenantDb auto-injector.
CREATE TABLE IF NOT EXISTS indications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  molecule_id INTEGER NOT NULL REFERENCES molecules(id),
  code TEXT NOT NULL,
  label TEXT NOT NULL,
  display_order INTEGER,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, molecule_id, code)
);

CREATE INDEX IF NOT EXISTS idx_indications_tenant_molecule
  ON indications (tenant_id, molecule_id, is_active);
