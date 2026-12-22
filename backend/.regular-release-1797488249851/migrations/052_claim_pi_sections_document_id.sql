-- Migration 052: Add document_id to claim_pi_sections
-- Enables document-scoped PI-section backing (a claim can be linked to a
-- specific promotional document + PI section, not only at the library level).
--
-- We recreate the table because SQLite does not support dropping or modifying
-- inline UNIQUE constraints via ALTER TABLE.  The new schema replaces the
-- single UNIQUE(claim_id, pi_section_id) with two partial indexes:
--   - Library-level:  UNIQUE(claim_id, pi_section_id) WHERE document_id IS NULL
--   - Document-level: UNIQUE(claim_id, pi_section_id, document_id) WHERE document_id IS NOT NULL

PRAGMA foreign_keys = OFF;

CREATE TABLE IF NOT EXISTS claim_pi_sections_new (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id      INTEGER NOT NULL REFERENCES tenants(id),
  claim_id       INTEGER NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  pi_section_id  INTEGER NOT NULL REFERENCES pi_sections(id) ON DELETE RESTRICT,
  document_id    INTEGER NULL REFERENCES documents(id) ON DELETE CASCADE,
  page_reference TEXT,
  created_at     TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO claim_pi_sections_new
  (id, tenant_id, claim_id, pi_section_id, document_id, page_reference, created_at)
SELECT id, tenant_id, claim_id, pi_section_id, NULL, page_reference, created_at
FROM claim_pi_sections;

DROP TABLE claim_pi_sections;
ALTER TABLE claim_pi_sections_new RENAME TO claim_pi_sections;

-- Library-level uniqueness: one row per (claim, pi_section) with no document
CREATE UNIQUE INDEX idx_cps_lib ON claim_pi_sections(claim_id, pi_section_id)
  WHERE document_id IS NULL;

-- Document-level uniqueness: one row per (claim, pi_section, document)
CREATE UNIQUE INDEX idx_cps_doc ON claim_pi_sections(claim_id, pi_section_id, document_id)
  WHERE document_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_cps_tenant   ON claim_pi_sections(tenant_id);
CREATE INDEX IF NOT EXISTS idx_cps_claim    ON claim_pi_sections(claim_id);
CREATE INDEX IF NOT EXISTS idx_cps_section  ON claim_pi_sections(pi_section_id);
CREATE INDEX IF NOT EXISTS idx_cps_document ON claim_pi_sections(document_id)
  WHERE document_id IS NOT NULL;

PRAGMA foreign_keys = ON;
