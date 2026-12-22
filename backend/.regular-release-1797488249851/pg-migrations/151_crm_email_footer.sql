-- Migration 151: the footer text of a branded CRM email template.
--
-- Up to four lines of plain text the designer set to replace the standard originator address in the footer of the
-- themed email (see services/crmEmailThemes.ts). Absent = the standard address.
ALTER TABLE crm_email_template_lifecycle ADD COLUMN IF NOT EXISTS footer_text text;
