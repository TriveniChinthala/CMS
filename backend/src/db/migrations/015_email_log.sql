-- 015_email_log.sql — Step 15 Email Notifications Scope A
--
-- Captures every notification email rendered by the (stub) notification
-- service. Scope A: no real SMTP — emails are written as .html files to
-- backend/email-outbox/ AND a row is inserted here for the
-- admin Email Log viewer.
--
-- Tenant-scoped: tenantDb auto-injects WHERE email_log.tenant_id = ?.
-- Status:
--   'sent'    — rendered + written to outbox + row inserted (the only path
--               in Scope A; "sent" is aspirational for the stub).
--   'skipped' — recipient had no email or de-duplication suppressed it.
--   'failed'  — render or disk write threw (error captured in `error`).

CREATE TABLE IF NOT EXISTS email_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  event_type TEXT NOT NULL,
  document_id INTEGER REFERENCES documents(id),
  recipient_user_id INTEGER REFERENCES users(id),
  recipient_name_snapshot TEXT NOT NULL,
  recipient_email_snapshot TEXT NOT NULL,
  subject TEXT NOT NULL,
  body_html TEXT NOT NULL,
  outbox_file_path TEXT,
  context_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'sent',
  error TEXT,
  sent_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_email_log_tenant_sent ON email_log(tenant_id, sent_at DESC);
CREATE INDEX IF NOT EXISTS idx_email_log_document ON email_log(document_id);
CREATE INDEX IF NOT EXISTS idx_email_log_event ON email_log(event_type);
