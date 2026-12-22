-- Migration 189: market, sender and delivery tracking for Approved Email (sprint 5: P1-4, P1-11, P1-10).
--
-- P1-4  A template is approved for the countries and language of its source document. They are copied at submit
--       (allowed_countries: ISO codes from documents.countries_json; language_code: the document's language slug),
--       bound into the approval hash and sent to the CRM, which refuses a doctor outside those countries.
-- P1-11 The tenant's approved sender identity (display name: the rep or the company; reply-to: the rep or one fixed
--       address) is copied into each submission (sender_json), so MLR reviews it and the approval binds it. The From
--       address stays the CRM's verified sending domain.
-- P1-10 The CRM reports delivery and engagement per email (delivered, bounced, opened, clicked, unsubscribed,
--       complained) through the existing email log; the CMS keeps them against the send.
-- Idempotent.

ALTER TABLE tenant_crm_oauth_settings
  ADD COLUMN IF NOT EXISTS sender_display text NOT NULL DEFAULT 'rep' CHECK (sender_display IN ('rep', 'company')),
  ADD COLUMN IF NOT EXISTS sender_company_name text,
  ADD COLUMN IF NOT EXISTS reply_to_mode text NOT NULL DEFAULT 'rep' CHECK (reply_to_mode IN ('rep', 'fixed')),
  ADD COLUMN IF NOT EXISTS reply_to_address text;

ALTER TABLE crm_email_template_lifecycle
  ADD COLUMN IF NOT EXISTS allowed_countries text,
  ADD COLUMN IF NOT EXISTS language_code text,
  ADD COLUMN IF NOT EXISTS sender_json text;

ALTER TABLE crm_email_send_log
  ADD COLUMN IF NOT EXISTS delivery_status text,
  ADD COLUMN IF NOT EXISTS delivered_at text,
  ADD COLUMN IF NOT EXISTS bounced_at text,
  ADD COLUMN IF NOT EXISTS bounce_reason text,
  ADD COLUMN IF NOT EXISTS open_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS first_opened_at text,
  ADD COLUMN IF NOT EXISTS click_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_clicked_at text,
  ADD COLUMN IF NOT EXISTS unsubscribed_at text,
  ADD COLUMN IF NOT EXISTS complained_at text;
