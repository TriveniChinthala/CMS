-- 013_claims.sql — Step 13: pi_sections normalization + Claims Library
--
-- 1. Normalize pi_sections out of pi_documents.sections_json.
-- 2. Backfill from existing sections_json (preserving section.name, .content).
-- 3. Drop pi_documents.sections_json (single source of truth: pi_sections).
-- 4. Create 5 claims tables (claims, claim_pi_sections, claim_pairings,
--    document_claims, claim_approvals).
-- 5. Extend documents with needs_re_review + re_review_reason.
--
-- pi_sections.content is a preservation column — existing UI stores section
-- text body alongside the name; dropping it would discard tenant data.

-- ---------------------------------------------------------------------------
-- 1. pi_sections
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS pi_sections (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id       INTEGER NOT NULL REFERENCES tenants(id),
  pi_document_id  INTEGER NOT NULL REFERENCES pi_documents(id) ON DELETE CASCADE,
  section_name    TEXT NOT NULL,
  section_code    TEXT,
  content         TEXT,
  ordinal         INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (pi_document_id, section_name)
);
CREATE INDEX IF NOT EXISTS idx_pi_sections_tenant ON pi_sections(tenant_id);
CREATE INDEX IF NOT EXISTS idx_pi_sections_pi_doc ON pi_sections(pi_document_id);

-- ---------------------------------------------------------------------------
-- 2. Backfill from sections_json. JSON1 is bundled with better-sqlite3.
--    Existing shape per UI: [{ name, content }]
-- ---------------------------------------------------------------------------
INSERT INTO pi_sections (tenant_id, pi_document_id, section_name, section_code, content, ordinal)
SELECT
  p.tenant_id,
  p.id,
  COALESCE(NULLIF(TRIM(json_extract(j.value, '$.name')), ''), 'Section ' || (j.key + 1)),
  json_extract(j.value, '$.section_code'),
  json_extract(j.value, '$.content'),
  j.key
FROM pi_documents p, json_each(p.sections_json) j
WHERE p.sections_json IS NOT NULL AND json_valid(p.sections_json);

-- ---------------------------------------------------------------------------
-- 3. Drop the column. SQLite >= 3.35 supports DROP COLUMN directly.
-- ---------------------------------------------------------------------------
ALTER TABLE pi_documents DROP COLUMN sections_json;

-- ---------------------------------------------------------------------------
-- 4. claims
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS claims (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id              INTEGER NOT NULL REFERENCES tenants(id),
  claim_text             TEXT NOT NULL,
  claim_type             TEXT NOT NULL,
  brand_id               INTEGER REFERENCES brands(id),
  molecule_id            INTEGER REFERENCES molecules(id),
  approval_status        TEXT NOT NULL DEFAULT 'draft',
  approved_at            TEXT,
  approved_by            INTEGER REFERENCES users(id) ON DELETE SET NULL,
  expires_at             TEXT,
  withdrawn_at           TEXT,
  withdrawn_by           INTEGER REFERENCES users(id) ON DELETE SET NULL,
  withdrawn_reason       TEXT,
  version                INTEGER NOT NULL DEFAULT 1,
  superseded_by_claim_id INTEGER REFERENCES claims(id),
  created_by             INTEGER NOT NULL REFERENCES users(id),
  created_at             TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at             TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_claims_tenant ON claims(tenant_id);
CREATE INDEX IF NOT EXISTS idx_claims_status ON claims(approval_status);
CREATE INDEX IF NOT EXISTS idx_claims_type ON claims(claim_type);
CREATE INDEX IF NOT EXISTS idx_claims_brand ON claims(brand_id);
CREATE INDEX IF NOT EXISTS idx_claims_molecule ON claims(molecule_id);

-- ---------------------------------------------------------------------------
-- 5. claim_pi_sections
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS claim_pi_sections (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id       INTEGER NOT NULL REFERENCES tenants(id),
  claim_id        INTEGER NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  pi_section_id   INTEGER NOT NULL REFERENCES pi_sections(id) ON DELETE RESTRICT,
  page_reference  TEXT,
  created_at      TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (claim_id, pi_section_id)
);
CREATE INDEX IF NOT EXISTS idx_cps_tenant ON claim_pi_sections(tenant_id);
CREATE INDEX IF NOT EXISTS idx_cps_claim ON claim_pi_sections(claim_id);
CREATE INDEX IF NOT EXISTS idx_cps_section ON claim_pi_sections(pi_section_id);

-- ---------------------------------------------------------------------------
-- 6. claim_pairings (efficacy <-> safety, stored canonically by direction)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS claim_pairings (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id         INTEGER NOT NULL REFERENCES tenants(id),
  efficacy_claim_id INTEGER NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  safety_claim_id   INTEGER NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  pairing_reason    TEXT,
  created_at        TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (efficacy_claim_id, safety_claim_id)
);
CREATE INDEX IF NOT EXISTS idx_cp_tenant ON claim_pairings(tenant_id);
CREATE INDEX IF NOT EXISTS idx_cp_eff ON claim_pairings(efficacy_claim_id);
CREATE INDEX IF NOT EXISTS idx_cp_saf ON claim_pairings(safety_claim_id);

-- ---------------------------------------------------------------------------
-- 7. document_claims
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS document_claims (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id),
  document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  claim_id    INTEGER NOT NULL REFERENCES claims(id) ON DELETE RESTRICT,
  added_by    INTEGER NOT NULL REFERENCES users(id),
  added_at    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (document_id, claim_id)
);
CREATE INDEX IF NOT EXISTS idx_dc_tenant ON document_claims(tenant_id);
CREATE INDEX IF NOT EXISTS idx_dc_doc ON document_claims(document_id);
CREATE INDEX IF NOT EXISTS idx_dc_claim ON document_claims(claim_id);

-- ---------------------------------------------------------------------------
-- 8. claim_approvals — immutable audit, snapshot pattern (mirrors esignatures)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS claim_approvals (
  id                      INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id               INTEGER NOT NULL REFERENCES tenants(id),
  claim_id                INTEGER NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  approver_user_id        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  approver_name_snapshot  TEXT NOT NULL,
  approver_email_snapshot TEXT NOT NULL,
  intent                  TEXT NOT NULL,
  comment                 TEXT,
  password_verified       INTEGER NOT NULL DEFAULT 0,
  ip_address              TEXT,
  user_agent              TEXT,
  acted_at                TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_ca_tenant ON claim_approvals(tenant_id);
CREATE INDEX IF NOT EXISTS idx_ca_claim ON claim_approvals(claim_id);
CREATE INDEX IF NOT EXISTS idx_ca_intent ON claim_approvals(intent);

-- ---------------------------------------------------------------------------
-- 9. documents extensions for withdrawal cascade
-- ---------------------------------------------------------------------------
ALTER TABLE documents ADD COLUMN needs_re_review INTEGER NOT NULL DEFAULT 0;
ALTER TABLE documents ADD COLUMN re_review_reason TEXT;
