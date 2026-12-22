-- 078_email_microsoft_graph.sql — Microsoft 365 / Outlook via Graph API.
--
-- Microsoft tenants typically block SMTP basic auth. Sending from an M365
-- mailbox requires OAuth client-credentials + Graph Mail.Send.
-- Generic SMTP remains for SendGrid / SES SMTP / other basic-auth relays.

CREATE TABLE IF NOT EXISTS tenant_email_ms_graph_settings (
  tenant_id          INTEGER PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  azure_tenant_id    TEXT,
  client_id          TEXT,
  client_secret_enc  TEXT,
  enabled            INTEGER NOT NULL DEFAULT 0,
  updated_at         TEXT
);
