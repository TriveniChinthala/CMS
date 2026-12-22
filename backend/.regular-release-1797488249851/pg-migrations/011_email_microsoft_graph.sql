-- 011_email_microsoft_graph.sql — Microsoft 365 / Outlook via Graph API.

CREATE TABLE IF NOT EXISTS tenant_email_ms_graph_settings (
  tenant_id          integer PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  azure_tenant_id    text,
  client_id          text,
  client_secret_enc  text,
  enabled            integer NOT NULL DEFAULT 0,
  updated_at         text
);

-- Widen email_provider CHECK to include microsoft_graph.
ALTER TABLE tenant_settings DROP CONSTRAINT IF EXISTS tenant_settings_email_provider_check;
ALTER TABLE tenant_settings ADD CONSTRAINT tenant_settings_email_provider_check
  CHECK (email_provider IN ('none','ses','smtp','microsoft_graph'));
