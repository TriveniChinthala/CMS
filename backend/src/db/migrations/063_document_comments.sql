-- Document-level comments with @mentions.
CREATE TABLE IF NOT EXISTS document_comments (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  document_id   INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  user_id       INTEGER NOT NULL REFERENCES users(id),
  body          TEXT    NOT NULL,
  mentions_json TEXT    NOT NULL DEFAULT '[]',
  created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_doccomments_doc ON document_comments(document_id, created_at);
