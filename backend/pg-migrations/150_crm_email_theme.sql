-- Migration 150: the brand theme of a CRM email template.
--
-- The id of the theme (see services/crmEmailThemes.ts) the designer chose for the email: ALLERGOVIT, ACAROID,
-- NOVO-HELISEN, DIAGNOSTICS or Allergopharma. It decides how the email looks when it is sent (header, claim bar,
-- colours, footer). Absent = the plain email, as before.
ALTER TABLE crm_email_template_lifecycle ADD COLUMN IF NOT EXISTS theme_id text;
