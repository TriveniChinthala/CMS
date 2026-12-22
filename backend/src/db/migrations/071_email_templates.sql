-- Step: configurable email templates (tenant-admin overrides).
-- One row per overridden event per tenant. No row = built-in default is used.
-- enabled=0 keeps the saved draft but falls back to the built-in default.
CREATE TABLE IF NOT EXISTS email_templates (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id          INTEGER NOT NULL REFERENCES tenants(id),
  event_type         TEXT    NOT NULL,
  enabled            INTEGER NOT NULL DEFAULT 1,
  subject_template   TEXT    NOT NULL,
  body_html_template TEXT    NOT NULL,
  headline_template  TEXT,
  preheader_template TEXT,
  cta_label          TEXT,
  updated_by         INTEGER REFERENCES users(id),
  updated_at         TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, event_type)
);

CREATE INDEX IF NOT EXISTS idx_email_templates_tenant
  ON email_templates (tenant_id, event_type);
