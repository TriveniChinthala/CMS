-- Migration 156: the product of an Approved Email template.
--
-- The template record keeps the product row (migration 153) of the document it was made for, and copies of its name and
-- code as they were at submission (snapshots, like brand and mlr_reference). The server derives them from the source
-- document: its product row, else the product of its primary SKU; when the document's SKUs name several product rows
-- (variants), the author picks one of them. A client-sent name or code is never stored.
--
-- They go to Salesforce as productName and productCode (required for templates submitted from now on). productSkuCode is
-- unchanged: the code of the SKU the document holds. The hashed template file and its contentHash do not include them.
--
-- Existing templates keep NULL here and keep working (publish and Re-send show "product not set").
ALTER TABLE crm_email_template_lifecycle ADD COLUMN IF NOT EXISTS product_id integer REFERENCES products(id);
ALTER TABLE crm_email_template_lifecycle ADD COLUMN IF NOT EXISTS product_name text;
ALTER TABLE crm_email_template_lifecycle ADD COLUMN IF NOT EXISTS product_code text;
CREATE INDEX IF NOT EXISTS idx_crm_email_template_product ON crm_email_template_lifecycle (tenant_id, product_id) WHERE product_id IS NOT NULL;
