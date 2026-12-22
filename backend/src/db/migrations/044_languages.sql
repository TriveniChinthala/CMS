-- Step 33: New `languages` reference table for dynamic country-filtered
-- multi-select language picker, plus `languages_json` denorm on documents.
CREATE TABLE IF NOT EXISTS languages (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id        INTEGER NOT NULL REFERENCES tenants(id),
  name             TEXT NOT NULL,
  slug             TEXT NOT NULL,
  country_association TEXT NOT NULL DEFAULT 'common'
                   CHECK (country_association IN ('common', 'country-specific')),
  countries_json   TEXT,   -- JSON array of country_codes; NULL when 'common'
  status           TEXT NOT NULL DEFAULT 'active'
                   CHECK (status IN ('active', 'inactive')),
  sort_order       INTEGER NOT NULL DEFAULT 0,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(tenant_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_languages_tenant_status
  ON languages (tenant_id, status, sort_order);

ALTER TABLE documents ADD COLUMN languages_json TEXT;
