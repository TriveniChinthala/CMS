-- Many-to-many link: which brands belong to which division.
-- Used by Division admin (assign brands) and document create (filter brand picker).
CREATE TABLE IF NOT EXISTS division_brands (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  division_id INTEGER NOT NULL REFERENCES divisions(id) ON DELETE CASCADE,
  brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, division_id, brand_id)
);

CREATE INDEX IF NOT EXISTS idx_division_brands_division
  ON division_brands (division_id, tenant_id);

CREATE INDEX IF NOT EXISTS idx_division_brands_brand
  ON division_brands (brand_id, tenant_id);
