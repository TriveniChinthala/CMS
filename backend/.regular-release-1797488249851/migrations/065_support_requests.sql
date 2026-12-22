-- Raise a Request feature: central support inbox email (tenant-configurable)
-- + support_requests storage so nothing is lost when email fails.
ALTER TABLE tenant_settings ADD COLUMN support_request_email TEXT;

CREATE TABLE IF NOT EXISTS support_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  issue_type TEXT NOT NULL CHECK (issue_type IN ('bug', 'feature', 'other')),
  subject TEXT,
  message TEXT NOT NULL,
  page_url TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_support_requests_tenant ON support_requests(tenant_id, created_at);
