-- Migration 166: the SKU variant label belongs to the SKU.
--
-- The variant label (AB, ABB, B, BB ...) was a column of the product row (migration 153) and the {SKU} placeholder of a
-- SKU code template took it from the product chosen on the SKU form. With the product master a per-tenant switch
-- (migration 164) a SKU is made from its brand alone, so the label is typed on the SKU form and stored on the SKU:
-- {SKU} in a template is this value. products.sku_variant stays for the product master.
--
-- A SKU already linked to a product takes that product's label, so its code can be read as it was made. The copy runs
-- only when the products table has that column (a database built by an older products design may not), so the migration
-- is safe on any database.
ALTER TABLE skus ADD COLUMN IF NOT EXISTS sku_variant text
  CHECK (sku_variant IS NULL OR char_length(btrim(sku_variant)) BETWEEN 1 AND 20);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = current_schema() AND table_name = 'products' AND column_name = 'sku_variant') THEN
    UPDATE skus s SET sku_variant = left(btrim(p.sku_variant), 20)
      FROM products p
     WHERE p.id = s.product_id AND s.sku_variant IS NULL AND p.sku_variant IS NOT NULL AND btrim(p.sku_variant) <> '';
  END IF;
END
$$;
