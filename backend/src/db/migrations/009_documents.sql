-- 009_documents.sql — document runtime engine
-- Adds: documents, document_versions, document_transitions, esignatures,
-- re_review_schedule. Also adds per-OT sequence_counter for document numbers.

ALTER TABLE object_types ADD COLUMN sequence_counter INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS documents (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id           INTEGER NOT NULL REFERENCES tenants(id),
  object_type_id      INTEGER NOT NULL REFERENCES object_types(id),
  lifecycle_id        INTEGER NOT NULL REFERENCES lifecycles(id),
  document_number     TEXT    NOT NULL,
  title               TEXT    NOT NULL,
  current_stage_id    INTEGER NOT NULL REFERENCES stages(id),
  current_version_id  INTEGER,             -- nullable to break circular FK on insert
  created_by          INTEGER NOT NULL REFERENCES users(id),

  -- Denormalized picker FKs for fast list filtering. Source of truth
  -- stays in document_versions.data_json; these are rebuilt on every write.
  brand_id            INTEGER REFERENCES brands(id),
  molecule_id         INTEGER REFERENCES molecules(id),
  therapy_area_id     INTEGER REFERENCES therapy_areas(id),
  target_country      TEXT,

  created_at          TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at          TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id, document_number)
);

CREATE INDEX IF NOT EXISTS idx_doc_tenant      ON documents(tenant_id);
CREATE INDEX IF NOT EXISTS idx_doc_object_type ON documents(object_type_id);
CREATE INDEX IF NOT EXISTS idx_doc_stage       ON documents(current_stage_id);
CREATE INDEX IF NOT EXISTS idx_doc_creator     ON documents(created_by);

CREATE TABLE IF NOT EXISTS document_versions (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id       INTEGER NOT NULL REFERENCES tenants(id),
  document_id     INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version_number  INTEGER NOT NULL,
  data_json       TEXT    NOT NULL,
  created_by      INTEGER NOT NULL REFERENCES users(id),
  created_at      TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (document_id, version_number)
);

CREATE INDEX IF NOT EXISTS idx_dv_tenant ON document_versions(tenant_id);
CREATE INDEX IF NOT EXISTS idx_dv_doc    ON document_versions(document_id);

CREATE TABLE IF NOT EXISTS document_transitions (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id           INTEGER NOT NULL REFERENCES tenants(id),
  document_id         INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  document_version_id INTEGER NOT NULL REFERENCES document_versions(id),
  transition_id       INTEGER NOT NULL REFERENCES transitions(id),
  from_stage_id       INTEGER NOT NULL REFERENCES stages(id),
  to_stage_id         INTEGER NOT NULL REFERENCES stages(id),
  performed_by        INTEGER NOT NULL REFERENCES users(id),
  comment             TEXT,
  esignature_id       INTEGER,             -- FK to esignatures (nullable)
  approval_code_id    INTEGER,             -- FK to approval_codes (nullable)
  performed_at        TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_dt_tenant ON document_transitions(tenant_id);
CREATE INDEX IF NOT EXISTS idx_dt_doc    ON document_transitions(document_id);

CREATE TABLE IF NOT EXISTS esignatures (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id             INTEGER NOT NULL REFERENCES tenants(id),
  document_id           INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  document_version_id   INTEGER NOT NULL REFERENCES document_versions(id),
  signer_user_id        INTEGER NOT NULL REFERENCES users(id),
  signer_name_snapshot  TEXT    NOT NULL,  -- §11.50 identity at sign time
  signer_email_snapshot TEXT    NOT NULL,
  meaning               TEXT    NOT NULL,  -- slug: medical_approval | legal_approval | regulatory_approval | general
  statement_text        TEXT    NOT NULL,  -- literal text user saw
  binding_hash          TEXT    NOT NULL,  -- SHA-256(data_json) → tamper-evident
  intent                TEXT    NOT NULL,  -- approve | reject | acknowledge
  ip_address            TEXT,
  user_agent            TEXT,
  signed_at             TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at            TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_es_tenant ON esignatures(tenant_id);
CREATE INDEX IF NOT EXISTS idx_es_doc    ON esignatures(document_id);

CREATE TABLE IF NOT EXISTS re_review_schedule (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id           INTEGER NOT NULL REFERENCES tenants(id),
  document_id         INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  document_version_id INTEGER NOT NULL REFERENCES document_versions(id),
  due_date            TEXT    NOT NULL,
  status              TEXT    NOT NULL DEFAULT 'pending',
  created_at          TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_rrs_tenant ON re_review_schedule(tenant_id);
CREATE INDEX IF NOT EXISTS idx_rrs_doc    ON re_review_schedule(document_id);
CREATE INDEX IF NOT EXISTS idx_rrs_due    ON re_review_schedule(due_date, status);
