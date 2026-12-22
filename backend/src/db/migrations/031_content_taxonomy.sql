-- Step 27: standardized life-sciences document type taxonomy.
--
-- Reference table holding the baseline industry-standard content types
-- (e.g. Brochure, Detail Aid, Email) that documents can be classified as.
-- These are universal life-sciences vocabulary; the `is_standard` flag
-- distinguishes the platform-shipped baseline (is_standard=1) from
-- tenant-added customisations (is_standard=0).
--
-- Seeding of the 17 baseline types is handled at tenant provision time
-- (see seed/hetero.ts seedContentTaxonomy()).

CREATE TABLE IF NOT EXISTS content_taxonomy (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  type_code TEXT NOT NULL,
  type_label TEXT NOT NULL,
  description TEXT,
  category TEXT,
  display_order INTEGER NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  is_standard INTEGER NOT NULL DEFAULT 1,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id, type_code)
);

CREATE INDEX IF NOT EXISTS idx_content_taxonomy_active
  ON content_taxonomy(tenant_id, is_active, display_order);
