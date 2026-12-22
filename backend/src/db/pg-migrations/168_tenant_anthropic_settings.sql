-- Per-tenant Anthropic credentials. The key is AES-256-GCM encrypted by the application.
CREATE TABLE IF NOT EXISTS tenant_anthropic_settings (
  tenant_id integer PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  api_key_enc text,
  enabled integer NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  model text,
  created_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at text
);
