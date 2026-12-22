-- Step 23: SKUs reference table + documents.sku_id denorm column.
-- Tenant-scoped picklist sourced per brand (e.g. Empazox-L → EMP-10-10S,
-- EMP-10-30S, EMP-25-10S, EMP-25-30S). Documents reference a SKU via the
-- denorm `documents.sku_id` column (mirrored from data_json via the same
-- deriveDenormCols pipeline that handles brand_id/molecule_id/etc).
-- Lives in tenant_id space and obeys the tenantDb auto-injector.
-- Note: 026 was annotation_resolved_in_version (Step 22b); 027 is the next slot.
CREATE TABLE IF NOT EXISTS skus (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  brand_id INTEGER NOT NULL REFERENCES brands(id),
  code TEXT NOT NULL,
  label TEXT NOT NULL,
  strength TEXT,
  dosage_form TEXT,
  pack_size TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, brand_id, code)
);

CREATE INDEX IF NOT EXISTS idx_skus_brand
  ON skus (brand_id, is_active);

-- Nullable: existing documents pre-Step-23 won't have a SKU; the API
-- requires sku_id on NEW promotional-material creates via app-layer
-- validation (not a DB CHECK) so historical rows can coexist gracefully.
ALTER TABLE documents ADD COLUMN sku_id INTEGER REFERENCES skus(id);
