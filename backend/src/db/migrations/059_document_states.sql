-- Document States master data (Feature 2) + stage → state mapping.
CREATE TABLE IF NOT EXISTS document_states (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        TEXT    NOT NULL,
  slug        TEXT    NOT NULL,
  description TEXT,
  color       TEXT    NOT NULL DEFAULT '#64748B',
  sort_order  INTEGER NOT NULL DEFAULT 0,
  status      TEXT    NOT NULL DEFAULT 'active' CHECK(status IN ('active','inactive')),
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE(tenant_id, name),
  UNIQUE(tenant_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_docstates_tenant ON document_states(tenant_id, status, sort_order);

ALTER TABLE stages ADD COLUMN document_state_id INTEGER REFERENCES document_states(id) ON DELETE SET NULL;
