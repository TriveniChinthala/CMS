-- Migration 155: the product a document is about.
--
-- documents.product_id is the product row (migration 153) the document holds:
--   - picked on the document form when its content type has a "Product Picker" field (field_type 'product_picker',
--     added per content type by an administrator; no existing content type gets it);
--   - otherwise derived when the document is saved from its primary SKU, if that SKU is linked to a product (a SKU
--     belongs to one product row), so the Approved Email can use it. It is not shown on such a form.
--
-- Existing documents keep NULL and keep working; a product can be set on them by editing where editing is allowed.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS product_id integer REFERENCES products(id);
CREATE INDEX IF NOT EXISTS idx_documents_product ON documents (tenant_id, product_id) WHERE product_id IS NOT NULL;
