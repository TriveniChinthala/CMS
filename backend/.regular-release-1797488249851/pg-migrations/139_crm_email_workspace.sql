-- Migration 139: separate CRM email templates from the general email templates,
-- and let the platform admin switch each CRM function on or off per tenant.
--
--  * email_templates.is_crm: the template belongs to the CRM Email workspace
--    (never sent by the CMS, never listed with the system / custom templates).
--    Templates already submitted to the CRM are moved there.
--  * email_templates.crm_draft_json: the CRM details and rep-fillable fields of a
--    template that has not been submitted yet.
--  * tenant_crm_oauth_settings.distribution_enabled / email_template_enabled:
--    per-function switches. Existing connections keep working (both on).

ALTER TABLE email_templates
  ADD COLUMN IF NOT EXISTS is_crm integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS crm_draft_json text;

UPDATE email_templates et
   SET is_crm = 1
 WHERE et.is_custom = 1
   AND EXISTS (
     SELECT 1 FROM crm_email_template_lifecycle l
      WHERE l.tenant_id = et.tenant_id AND l.email_template_key = et.event_type
   );

ALTER TABLE tenant_crm_oauth_settings
  ADD COLUMN IF NOT EXISTS distribution_enabled integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS email_template_enabled integer NOT NULL DEFAULT 1;
