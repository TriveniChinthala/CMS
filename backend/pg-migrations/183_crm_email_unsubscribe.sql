-- Migration 183: unsubscribe from Approved Email (sprint 1 — P0-1 of the Veeva gap analysis).
--
-- Every Approved Email carries an unsubscribe link to a CMS page (/api/public/unsubscribe/<token>). Salesforce signs
-- the token with a per-org key the platform admin creates here and pastes into the org (Approved Email Setting); the
-- token names the sent email, the product and an expiry — no address or name. The doctor confirms on the page (a
-- POST: mail scanners only GET), choosing this product or all promotional email. The CMS records the choice and
-- posts it to Salesforce (CMSConsentReceiver), retrying until Salesforce accepts it; Salesforce writes a new consent
-- capture and stops sending.
--
--   tenant_crm_oauth_settings.unsubscribe_key_id / unsubscribe_key_enc / unsubscribe_key_created_at
--   crm_email_unsubscribes   one row per (sent email, scope): what the doctor chose, and its delivery to the CRM
-- Idempotent.

ALTER TABLE tenant_crm_oauth_settings
  ADD COLUMN IF NOT EXISTS unsubscribe_key_id text,
  ADD COLUMN IF NOT EXISTS unsubscribe_key_enc text,
  ADD COLUMN IF NOT EXISTS unsubscribe_key_created_at text;

CREATE UNIQUE INDEX IF NOT EXISTS uidx_tcos_unsubscribe_key_id
  ON tenant_crm_oauth_settings (unsubscribe_key_id) WHERE unsubscribe_key_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS crm_email_unsubscribes (
  id               integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        integer NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  -- Public, random: sent to the CRM as the idempotency key (Client_Id__c "cms-unsubscribe:<request_id>").
  request_id       text    NOT NULL UNIQUE,
  crm_sent_email_id text   NOT NULL,
  scope            text    NOT NULL CHECK (scope IN ('product', 'all')),
  crm_product_id   text,
  product_name     text,
  -- 'link' (the page) or 'one_click' (RFC 8058 List-Unsubscribe-Post).
  channel          text    NOT NULL DEFAULT 'link' CHECK (channel IN ('link', 'one_click')),
  unsubscribed_at  text    NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  -- pending until Salesforce accepted it; failed = gave up retrying (alerted).
  crm_status       text    NOT NULL DEFAULT 'pending' CHECK (crm_status IN ('pending', 'pushed', 'failed')),
  attempts         integer NOT NULL DEFAULT 0,
  last_error       text,
  last_attempt_at  text,
  pushed_at        text,
  crm_consent_id   text,
  alerted_at       text,
  -- SHA-256 of the client IP with the tenant key id: proves a person acted, without keeping the address.
  ip_hash          text,
  user_agent       text,
  UNIQUE (tenant_id, crm_sent_email_id, scope)
);
CREATE INDEX IF NOT EXISTS idx_crm_email_unsub_pending ON crm_email_unsubscribes (crm_status, last_attempt_at);
CREATE INDEX IF NOT EXISTS idx_crm_email_unsub_tenant ON crm_email_unsubscribes (tenant_id, unsubscribed_at);
