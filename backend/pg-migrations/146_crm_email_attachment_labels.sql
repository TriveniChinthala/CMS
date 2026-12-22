-- Migration 146: the label of each document in a CRM email template.
--
-- A JSON object { "<CMS document number>": "<label>" } the designer sets for the documents of the email
-- (the main one and the attachable ones). The label is what the doctor reads as the link text, and what the
-- template file lists, instead of the document's own title or a raw address. Absent = the document title.
ALTER TABLE crm_email_template_lifecycle ADD COLUMN IF NOT EXISTS attachment_labels text;
