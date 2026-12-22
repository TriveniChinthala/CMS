-- Division master data: tenant-scoped classification for documents and users.
-- division_id on documents is nullable — pre-existing docs won't have one.
-- user_divisions is a many-to-many join between users and divisions.
CREATE TABLE IF NOT EXISTS divisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, name),
  UNIQUE (tenant_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_divisions_tenant_status
  ON divisions (tenant_id, status);

CREATE TABLE IF NOT EXISTS user_divisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  division_id INTEGER NOT NULL REFERENCES divisions(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, user_id, division_id)
);

CREATE INDEX IF NOT EXISTS idx_user_divisions_user
  ON user_divisions (user_id, tenant_id);

-- Nullable: app-layer validation requires division_id only on NEW creates.
-- Pre-existing documents are left with NULL and continue to work normally.
ALTER TABLE documents ADD COLUMN division_id INTEGER REFERENCES divisions(id);
