-- Methods of Delivery master data + document join table (Step 33)
CREATE TABLE IF NOT EXISTS methods_of_delivery (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name       TEXT    NOT NULL,
  slug       TEXT    NOT NULL,
  status     TEXT    NOT NULL DEFAULT 'active' CHECK(status IN ('active','inactive')),
  created_at TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE(tenant_id, name),
  UNIQUE(tenant_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_mod_tenant_status ON methods_of_delivery(tenant_id, status);

CREATE TABLE IF NOT EXISTS document_methods_of_delivery (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id)              ON DELETE CASCADE,
  document_id INTEGER NOT NULL REFERENCES documents(id)            ON DELETE CASCADE,
  method_id   INTEGER NOT NULL REFERENCES methods_of_delivery(id)  ON DELETE CASCADE,
  UNIQUE(document_id, method_id)
);

CREATE INDEX IF NOT EXISTS idx_dmod_document ON document_methods_of_delivery(document_id);
CREATE INDEX IF NOT EXISTS idx_dmod_tenant   ON document_methods_of_delivery(tenant_id);
