-- 3-level org hierarchy: Company (tenant) -> Business Unit -> Division.
-- Divisions gain a nullable business_unit_id; boot ensure creates a default
-- "General" BU per tenant and backfills NULL divisions onto it.
CREATE TABLE IF NOT EXISTS business_units (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, name),
  UNIQUE (tenant_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_business_units_tenant_status
  ON business_units (tenant_id, status);

ALTER TABLE divisions ADD COLUMN business_unit_id INTEGER REFERENCES business_units(id);

-- Default "General" BU per tenant + backfill existing divisions.
INSERT OR IGNORE INTO business_units (tenant_id, name, slug, status)
SELECT t.id, 'General', 'general', 'active' FROM tenants t;

UPDATE divisions
   SET business_unit_id = (
     SELECT bu.id FROM business_units bu
      WHERE bu.tenant_id = divisions.tenant_id AND bu.slug = 'general'
   )
 WHERE business_unit_id IS NULL;
