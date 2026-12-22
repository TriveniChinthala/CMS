-- Migration 134: history of Salesforce -> CMS "send email" connection events.
--
-- One row per authenticated call (send-email or ping), written best-effort next
-- to the crm_email_connections summary row, so the super admin can see WHEN
-- Salesforce called, from which key/IP, and what happened. Operational log, not
-- an audit table; nothing in the application deletes from it.
CREATE TABLE IF NOT EXISTS crm_email_connection_events (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  occurred_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  kind        text NOT NULL CHECK (kind IN ('ping', 'send')),
  outcome     text NOT NULL CHECK (outcome IN ('success', 'client_error', 'server_error', 'refused')),
  code        text,
  message     text,
  key_id      integer,
  ip          text,
  request_id  text
);

CREATE INDEX IF NOT EXISTS idx_crm_email_conn_events_tenant_time
  ON crm_email_connection_events (tenant_id, occurred_at DESC, id DESC);
