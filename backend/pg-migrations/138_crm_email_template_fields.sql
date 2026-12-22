-- Migration 138: Veeva-style fields on a CRM email template.
--
-- fields_json holds the field definitions (text inputs and picklists) the rep
-- fills in on the iPad / Salesforce. They are part of the approved snapshot:
-- compliance approves the wording AND the allowed options, and the rep can
-- change nothing else. Null / empty = a plain template (file schemaVersion 1).
ALTER TABLE crm_email_template_lifecycle
  ADD COLUMN IF NOT EXISTS fields_json text;
