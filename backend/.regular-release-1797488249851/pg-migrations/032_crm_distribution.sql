-- CMS-221: Salesforce CRM OAuth per tenant + distribution send log.
-- Super Admin stores OAuth client-credentials; tenant admins send approved
-- documents. Secrets are AES-256-GCM encrypted in application code (never
-- stored as plaintext). Both tables are tenant-scoped.

CREATE TABLE IF NOT EXISTS tenant_crm_oauth_settings (
  tenant_id          integer PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  token_name         text NOT NULL DEFAULT 'Salesforce',
  grant_type         text NOT NULL DEFAULT 'client_credentials'
                       CHECK (grant_type = 'client_credentials'),
  access_token_url   text NOT NULL DEFAULT '',
  client_id          text NOT NULL DEFAULT '',
  client_secret_enc  text,
  scope              text NOT NULL DEFAULT '',
  client_auth        text NOT NULL DEFAULT 'basic'
                       CHECK (client_auth IN ('basic', 'body')),
  api_url            text NOT NULL DEFAULT '',
  enabled            integer NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  created_at         text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at         text
);

CREATE TABLE IF NOT EXISTS crm_distribution_log (
  id             integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  document_id    integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  asset_id       integer REFERENCES assets(id) ON DELETE SET NULL,
  initiated_by   integer REFERENCES users(id) ON DELETE SET NULL,
  initiated_at   text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  is_resend      integer NOT NULL DEFAULT 0 CHECK (is_resend IN (0, 1)),
  request_json   text,
  http_status    integer,
  response_body  text,
  status         text NOT NULL CHECK (status IN ('success', 'failed')),
  error          text,
  salesforce_id  text
);

CREATE INDEX IF NOT EXISTS idx_crm_distribution_log_tenant_time
  ON crm_distribution_log (tenant_id, initiated_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_crm_distribution_log_document
  ON crm_distribution_log (document_id, tenant_id);
