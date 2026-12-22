-- Migration 137: verified sessions for the CMS-hosted document links.
--
-- A link alone no longer opens a document. The recipient must first prove they
-- control the mailbox the email was sent to (a one-time code), which creates a
-- short-lived server-side session; the content endpoints require that session.
-- This stops forwarded/leaked URLs, link scanners and other sites from reaching
-- the document.
--
--  * recipient_email_enc: the address, encrypted at rest (AES-GCM, CRM key) — needed
--    only to send the code; recipient_masked is what the page shows.
--  * otp_*: the pending code (hash only), its expiry and the brute-force counters.
--  * crm_email_view_sessions: opaque session ids (hash only), idle + absolute
--    expiry, bound to the browser's user-agent, revocable, capped per link.

ALTER TABLE crm_email_view_links
  ADD COLUMN IF NOT EXISTS recipient_email_enc text,
  ADD COLUMN IF NOT EXISTS recipient_masked text,
  ADD COLUMN IF NOT EXISTS otp_hash text,
  ADD COLUMN IF NOT EXISTS otp_expires_at text,
  ADD COLUMN IF NOT EXISTS otp_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS otp_sent_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS otp_last_sent_at text,
  ADD COLUMN IF NOT EXISTS otp_locked_until text;

CREATE TABLE IF NOT EXISTS crm_email_view_sessions (
  id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  link_id      integer NOT NULL REFERENCES crm_email_view_links(id) ON DELETE CASCADE,
  session_hash text NOT NULL UNIQUE,
  created_at   text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  last_seen_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  expires_at   text NOT NULL,
  ua_hash      text,
  ip_hash      text,
  revoked_at   text
);

CREATE INDEX IF NOT EXISTS idx_crm_evs_link ON crm_email_view_sessions (tenant_id, link_id);

ALTER TABLE crm_email_view_events
  DROP CONSTRAINT IF EXISTS crm_email_view_events_kind_check;
ALTER TABLE crm_email_view_events
  ADD CONSTRAINT crm_email_view_events_kind_check
    CHECK (kind IN ('open', 'file', 'denied', 'code_sent', 'code_failed', 'verified', 'blocked', 'logout'));
