-- User-defined saved views for the Documents list.
-- config_json holds { columns: [orderedKeys], widths: {key: px}, sort: {key, dir} }.
CREATE TABLE IF NOT EXISTS document_list_views (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  config_json TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, user_id, name)
);

CREATE INDEX IF NOT EXISTS idx_dlv_tenant_user
  ON document_list_views (tenant_id, user_id);
