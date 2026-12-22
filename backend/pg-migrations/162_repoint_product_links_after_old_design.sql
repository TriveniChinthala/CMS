-- Migration 162: clean up what the EARLIER Product / SKU design left on a database that already ran it.
--
-- That design (migrations 153-160, removed from the repo) kept products in `crm_email_products` and tied three things to it.
-- The current migrations use `ADD COLUMN IF NOT EXISTS`, so on such a database they skipped columns that already existed and
-- left them as they were. Without this migration, the current code fails there:
--   * skus.product_id and crm_email_template_lifecycle.product_id still reference crm_email_products(id), but the code
--     writes ids of `products`: every Custom SKU or template saved with a product would break the foreign key;
--   * skus_custom_has_origin still requires the old `sku_value` column on every Custom SKU, which the code no longer
--     writes: every new Custom SKU would be refused.
--
-- Every step checks first: on a database that never ran the old design this migration changes nothing.
DO $$
DECLARE
  fk record;
BEGIN
  -- 1. The old rule on Custom SKUs (skus_custom_origin_check, from migration 154, replaces it).
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'skus'::regclass AND conname = 'skus_custom_has_origin') THEN
    ALTER TABLE skus DROP CONSTRAINT skus_custom_has_origin;
  END IF;

  -- 2. Point the product links at `products`. A link made under the old design holds a crm_email_products id. It is
  --    carried over to the product with the same brand and code (both tables are unique on tenant + brand + code), and
  --    dropped where no such product exists (a product id of another table must never be read as a `products` id).
  IF to_regclass('crm_email_products') IS NOT NULL THEN
    FOR fk IN
      SELECT c.conrelid::regclass::text AS tbl, c.conname
        FROM pg_constraint c
       WHERE c.contype = 'f'
         AND c.confrelid = 'crm_email_products'::regclass
         AND c.conrelid IN ('skus'::regclass, 'crm_email_template_lifecycle'::regclass)
    LOOP
      EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', fk.tbl, fk.conname);

      -- The rule on Custom SKUs is re-applied below; it must not block rewriting an old Custom SKU's product link.
      IF fk.tbl = 'skus' THEN
        ALTER TABLE skus DROP CONSTRAINT IF EXISTS skus_custom_origin_check;
        UPDATE skus s SET product_id = (
          SELECT p.id FROM crm_email_products o JOIN products p
            ON p.tenant_id = o.tenant_id AND p.brand_id = o.brand_id AND p.code = o.code
           WHERE o.id = s.product_id)
         WHERE s.product_id IS NOT NULL;
        ALTER TABLE skus ADD CONSTRAINT skus_product_id_fkey FOREIGN KEY (product_id) REFERENCES products(id);
        ALTER TABLE skus ADD CONSTRAINT skus_custom_origin_check
          CHECK (code_mode = 'system' OR (product_id IS NOT NULL AND sku_template_id IS NOT NULL AND template_snapshot IS NOT NULL))
          NOT VALID;
      ELSE
        -- A template keeps its product_name / product_code (what the CRM payload carries); only the link is rewritten.
        UPDATE crm_email_template_lifecycle l SET product_id = (
          SELECT p.id FROM crm_email_products o JOIN products p
            ON p.tenant_id = o.tenant_id AND p.brand_id = o.brand_id AND p.code = o.code
           WHERE o.id = l.product_id)
         WHERE l.product_id IS NOT NULL;
        ALTER TABLE crm_email_template_lifecycle
          ADD CONSTRAINT crm_email_template_lifecycle_product_id_fkey FOREIGN KEY (product_id) REFERENCES products(id);
      END IF;
    END LOOP;
  END IF;
END
$$;
