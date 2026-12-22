-- Migration 165: a Custom SKU needs no product.
--
-- The code of a Custom SKU is made from the brand, a running number and the year ({BRAND:3}-{SEQ:4}, services/
-- skuCodeTemplates.ts). The product placeholders of the earlier design ({PRODUCT}, {PRODUCT_CODE}, {SKU}) are gone, so a
-- Custom SKU no longer has to carry a product: the rule from migration 154 (a custom SKU always has a product, a template
-- and a snapshot) keeps only the template and the snapshot. SKUs already made keep their codes and their product link.
--
-- {SEQ} now counts per template and brand (it counted per template and product).
ALTER TABLE skus DROP CONSTRAINT IF EXISTS skus_custom_origin_check;
ALTER TABLE skus ADD CONSTRAINT skus_custom_origin_check
  CHECK (code_mode = 'system' OR (sku_template_id IS NOT NULL AND template_snapshot IS NOT NULL))
  NOT VALID;
CREATE INDEX IF NOT EXISTS idx_skus_template_brand ON skus (tenant_id, sku_template_id, brand_id) WHERE sku_template_id IS NOT NULL;
