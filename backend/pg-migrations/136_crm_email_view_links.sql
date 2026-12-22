-- Migration 136: CMS-hosted, view-only links to the documents attached to an approved email.
--
-- The email a doctor receives never contains a storage (S3) URL. It contains
-- https://<cms>/v/<token>; the CMS page behind it checks, on EVERY request, that
-- the document is still approved / not expired / not withdrawn, then streams the
-- approved (watermarked) rendition inline. One link per (email, document).
--
--  * token_hash is the SHA-256 of the token; the raw token is derived on demand
--    (HMAC) so a retried mint returns the same URL, and is never stored.
--  * document_version_id / asset_id pin the exact approved content that was sent.
--  * crm_email_view_events records what the doctor opened (IPs are stored hashed).

CREATE TABLE IF NOT EXISTS crm_email_view_links (
  id                       integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id                integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  token_hash               text NOT NULL UNIQUE,
  request_id               text NOT NULL,            -- the email (Sent_Email__c.Client_Id__c)
  template_cms_document_id text,                     -- the email template the document was attached to
  document_id              integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  document_version_id      integer,
  asset_id                 integer NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  cms_document_id          text NOT NULL,            -- the attached document's number
  created_by_key_id        integer,
  created_at               text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  expires_at               text NOT NULL,
  revoked_at               text,
  revoked_reason           text,
  first_viewed_at          text,
  last_viewed_at           text,
  view_count               integer NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_crm_evl_request
  ON crm_email_view_links (tenant_id, request_id);

CREATE TABLE IF NOT EXISTS crm_email_view_events (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  link_id     integer NOT NULL REFERENCES crm_email_view_links(id) ON DELETE CASCADE,
  occurred_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  kind        text NOT NULL CHECK (kind IN ('open', 'file', 'denied')),
  detail      text,
  ip_hash     text,
  user_agent  text
);

CREATE INDEX IF NOT EXISTS idx_crm_eve_link
  ON crm_email_view_events (tenant_id, link_id, occurred_at DESC);
