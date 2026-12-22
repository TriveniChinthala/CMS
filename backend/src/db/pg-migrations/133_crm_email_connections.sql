-- Migration 133: per-tenant state of the Salesforce -> CMS "send email" connection.
--
-- Salesforce calls the CMS over plain HTTPS (no open connection), so the state
-- is derived from the requests the CMS receives: every authenticated call
-- (send-email or ping) updates this row. `enabled` is the super-admin switch the
-- send endpoint enforces. A missing row means "enabled, never connected", so
-- existing tenants keep working untouched.
CREATE TABLE IF NOT EXISTS crm_email_connections (
  id                    integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id             integer NOT NULL UNIQUE REFERENCES tenants(id) ON DELETE CASCADE,

  enabled               integer NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  disabled_by           integer REFERENCES users(id) ON DELETE SET NULL,
  disabled_at           text,
  disabled_reason       text,

  last_seen_at          text,      -- any authenticated request, even a rejected one
  last_ping_at          text,
  last_success_at       text,      -- last successful ping or send
  last_error_at         text,
  last_error_code       text,
  last_error_message    text,
  consecutive_failures  integer NOT NULL DEFAULT 0,

  last_key_id           integer,   -- mcp_api_keys.id that made the last call
  last_ip               text,

  total_requests        integer NOT NULL DEFAULT 0,
  total_sent            integer NOT NULL DEFAULT 0,
  total_failed          integer NOT NULL DEFAULT 0,

  created_at            text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at            text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
);
