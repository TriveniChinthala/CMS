-- 005_object_types.sql — dynamic object type & field definition engine

CREATE TABLE IF NOT EXISTS object_types (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  icon TEXT,
  id_prefix TEXT NOT NULL,
  default_expiry_months INTEGER NOT NULL DEFAULT 24,
  description TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(tenant_id, slug)
);

CREATE TABLE IF NOT EXISTS field_definitions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  object_type_id INTEGER NOT NULL REFERENCES object_types(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  field_type TEXT NOT NULL,
  required INTEGER NOT NULL DEFAULT 0,
  order_index INTEGER NOT NULL DEFAULT 0,
  config_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(object_type_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_object_types_tenant ON object_types(tenant_id);
CREATE INDEX IF NOT EXISTS idx_field_definitions_tenant ON field_definitions(tenant_id);
CREATE INDEX IF NOT EXISTS idx_field_definitions_object_type ON field_definitions(object_type_id);
