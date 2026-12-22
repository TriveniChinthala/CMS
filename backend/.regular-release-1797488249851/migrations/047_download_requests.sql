-- Migration 047: Download permission model
-- tenant_settings: per-tenant feature flags (restrict_source_download default ON)
CREATE TABLE IF NOT EXISTS tenant_settings (
  tenant_id INTEGER PRIMARY KEY NOT NULL,
  restrict_source_download INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- download_requests: document-level source-file access requests
CREATE TABLE IF NOT EXISTS download_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL,
  document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  requester_id INTEGER NOT NULL REFERENCES users(id),
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  approver_id INTEGER REFERENCES users(id),
  denial_reason TEXT,
  approved_at TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_download_requests_doc ON download_requests(document_id);
CREATE INDEX IF NOT EXISTS idx_download_requests_requester ON download_requests(requester_id, status);
