-- Migration 131: the distributed document an email template's CRM details
-- (brand, SKU, MLR reference, language) were taken from.
ALTER TABLE crm_email_template_lifecycle
  ADD COLUMN IF NOT EXISTS source_document_id integer REFERENCES documents(id) ON DELETE SET NULL;
