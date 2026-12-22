-- Migration 148: keep what Salesforce answered to a template publish, and any warning in it.
--
-- Salesforce answers 2xx with a message even when it could not do all of it (for example "2 CMS content id(s)
-- not found": the template was stored but some of its documents do not exist in Salesforce, so reps cannot attach
-- them). The answer is kept with the template, and a warning is derived from it so it is not missed.
ALTER TABLE crm_email_template_lifecycle ADD COLUMN IF NOT EXISTS crm_publish_response text;
ALTER TABLE crm_email_template_lifecycle ADD COLUMN IF NOT EXISTS crm_publish_warning text;
