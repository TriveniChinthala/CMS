-- Migration 126: API keys, for the Salesforce -> CMS calls of Approved Email.
--
-- Salesforce and the iPad report each sent email and ping the CMS with a scoped API key (scope 'crm:send-email'),
-- not a browser session. The key is shown once at creation; only its sha256 hash is stored. Same table as the
-- one the MCP server migration creates on the main development line (IF NOT EXISTS keeps both compatible).
CREATE TABLE IF NOT EXISTS mcp_api_keys (
  id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name          text NOT NULL,
  key_prefix    text NOT NULL,
  key_hash      text NOT NULL,
  scopes        jsonb NOT NULL DEFAULT '["*"]'::jsonb,
  created_by    integer REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz,
  revoked_at    timestamptz
);
CREATE INDEX IF NOT EXISTS idx_mcp_api_keys_tenant ON mcp_api_keys (tenant_id, revoked_at);
CREATE INDEX IF NOT EXISTS idx_mcp_api_keys_prefix ON mcp_api_keys (key_prefix);
