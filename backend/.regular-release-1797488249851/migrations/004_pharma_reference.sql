-- 004_pharma_reference.sql — pharma master reference data tables

CREATE TABLE IF NOT EXISTS brands (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  launch_year INTEGER,
  registered_countries TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS molecules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  inn_name TEXT NOT NULL,
  atc_code TEXT,
  therapeutic_class TEXT,
  route_of_administration TEXT,
  strengths TEXT NOT NULL DEFAULT '[]',
  is_combination INTEGER NOT NULL DEFAULT 0,
  parent_molecule_ids TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS therapy_areas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  name TEXT NOT NULL,
  parent_id INTEGER REFERENCES therapy_areas(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS countries_in_scope (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  country_code TEXT NOT NULL,
  country_name TEXT,
  is_home INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(tenant_id, country_code)
);

CREATE TABLE IF NOT EXISTS regulatory_authorities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  name TEXT NOT NULL,
  country_code TEXT,
  framework TEXT,
  region TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS pi_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  brand_id INTEGER REFERENCES brands(id),
  country_code TEXT,
  version TEXT NOT NULL,
  effective_date TEXT,
  sections_json TEXT NOT NULL DEFAULT '[]',
  source_url TEXT,
  supersedes_pi_id INTEGER REFERENCES pi_documents(id),
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_brands_tenant ON brands (tenant_id);
CREATE INDEX IF NOT EXISTS idx_molecules_tenant ON molecules (tenant_id);
CREATE INDEX IF NOT EXISTS idx_therapy_areas_tenant ON therapy_areas (tenant_id);
CREATE INDEX IF NOT EXISTS idx_countries_tenant ON countries_in_scope (tenant_id);
CREATE INDEX IF NOT EXISTS idx_regulatory_tenant ON regulatory_authorities (tenant_id);
CREATE INDEX IF NOT EXISTS idx_pi_docs_tenant ON pi_documents (tenant_id);
CREATE INDEX IF NOT EXISTS idx_pi_docs_brand ON pi_documents (brand_id);
