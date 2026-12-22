-- Migration 193: Approved Email fragments (sprint 7: G1 part 1, Veeva Vault "Email Fragments").
--
-- A fragment is a rep-selectable approved block about ONE product. It is an email template row of kind 'fragment' and
-- runs through the same pipeline (editor, submit, review document on the MLR engine, approval binding, publish,
-- status outbox, recall cascade, expiry reminders). It is published to Salesforce's /cms/v1/email-fragment receiver,
-- never as a sendable template.
--
-- A template offers fragments through a {{insertEmailFragments}} slot. Its settings (min/max per email, restrict to
-- the template's product, an optional allow-list of fragment CMS ids) are snapshotted at submit, bound into the
-- approval hash and sent with the template. Required content (ISI and the like) never sits in a fragment (D-7).
-- Idempotent.

ALTER TABLE email_templates ADD COLUMN IF NOT EXISTS crm_kind text NOT NULL DEFAULT 'template';
ALTER TABLE email_templates DROP CONSTRAINT IF EXISTS email_templates_crm_kind_check;
ALTER TABLE email_templates ADD CONSTRAINT email_templates_crm_kind_check CHECK (crm_kind IN ('template', 'fragment'));

ALTER TABLE crm_email_template_lifecycle ADD COLUMN IF NOT EXISTS crm_kind text NOT NULL DEFAULT 'template';
ALTER TABLE crm_email_template_lifecycle DROP CONSTRAINT IF EXISTS crm_email_template_lifecycle_crm_kind_check;
ALTER TABLE crm_email_template_lifecycle ADD CONSTRAINT crm_email_template_lifecycle_crm_kind_check CHECK (crm_kind IN ('template', 'fragment'));

-- The slot of a template ({"min":0,"max":3,"restrictToProduct":true,"allowedFragmentCmsDocumentIds":[]}); NULL = no slot.
ALTER TABLE crm_email_template_lifecycle ADD COLUMN IF NOT EXISTS fragment_slot_json text;
-- When the owner was told the slot has no usable fragment left (cleared once one is usable again).
ALTER TABLE crm_email_template_lifecycle ADD COLUMN IF NOT EXISTS fragment_slot_alerted_at text;
