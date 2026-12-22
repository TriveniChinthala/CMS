-- 008_approval_codes.sql — approval code templates + issued codes

CREATE TABLE IF NOT EXISTS approval_code_templates (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id         INTEGER NOT NULL REFERENCES tenants(id),
  object_type_id    INTEGER NOT NULL REFERENCES object_types(id) ON DELETE CASCADE,
  name              TEXT NOT NULL,
  template_string   TEXT NOT NULL,
  is_default        INTEGER NOT NULL DEFAULT 0,
  sequence_counter  INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(tenant_id, object_type_id, name)
);

CREATE INDEX IF NOT EXISTS idx_act_tenant ON approval_code_templates(tenant_id);
CREATE INDEX IF NOT EXISTS idx_act_object_type ON approval_code_templates(object_type_id);

CREATE TABLE IF NOT EXISTS approval_codes (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id           INTEGER NOT NULL REFERENCES tenants(id),
  template_id         INTEGER NOT NULL REFERENCES approval_code_templates(id),
  document_id         INTEGER,
  document_version_id INTEGER,
  code                TEXT NOT NULL,
  issued_by           INTEGER REFERENCES users(id),
  issued_at           TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expiry_date         TEXT,
  created_at          TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(tenant_id, code)
);

CREATE INDEX IF NOT EXISTS idx_ac_tenant ON approval_codes(tenant_id);
CREATE INDEX IF NOT EXISTS idx_ac_template ON approval_codes(template_id);
CREATE INDEX IF NOT EXISTS idx_ac_document ON approval_codes(document_id);
