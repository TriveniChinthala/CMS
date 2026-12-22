-- Migration 135: crm_email_send_log becomes the LOG OF EMAILS SENT BY SALESFORCE / THE iPAD.
--
-- The CMS no longer sends the approved emails: it publishes the approved
-- template to Salesforce, and Salesforce / the iPad send the email with their
-- own mail settings. Each of them then reports back (POST /api/integrations/crm/email-log)
-- which template was used and what happened, and this table records it.
--
--  * lifecycle_id may be NULL: a report for a template version the CMS cannot
--    match (deleted, other org) is still recorded, with its cms_document_id.
--  * recipient_email holds a MASKED address (j***@hospital.org) — the CMS does
--    not need the doctor's address, only the usage of the template.
--  * Existing rows keep working; nothing is deleted.

ALTER TABLE crm_email_send_log
  ALTER COLUMN lifecycle_id DROP NOT NULL;

ALTER TABLE crm_email_send_log
  ADD COLUMN IF NOT EXISTS cms_document_id text,
  ADD COLUMN IF NOT EXISTS template_version integer,
  ADD COLUMN IF NOT EXISTS channel text,
  ADD COLUMN IF NOT EXISTS rep_name text,
  ADD COLUMN IF NOT EXISTS sent_at text,
  ADD COLUMN IF NOT EXISTS updated_at text;

UPDATE crm_email_send_log
   SET cms_document_id = (SELECT l.cms_document_id FROM crm_email_template_lifecycle l WHERE l.id = crm_email_send_log.lifecycle_id)
 WHERE cms_document_id IS NULL AND lifecycle_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_crm_esl_tenant_doc
  ON crm_email_send_log (tenant_id, cms_document_id, initiated_at DESC);

-- Connection history gains a 'log' event kind (a reported email), next to 'ping' and the legacy 'send'.
ALTER TABLE crm_email_connection_events
  DROP CONSTRAINT IF EXISTS crm_email_connection_events_kind_check;
ALTER TABLE crm_email_connection_events
  ADD CONSTRAINT crm_email_connection_events_kind_check
    CHECK (kind IN ('ping', 'send', 'log'));
