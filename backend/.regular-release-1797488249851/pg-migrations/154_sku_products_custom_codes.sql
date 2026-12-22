-- Migration 154: a SKU linked to a product, and Custom SKU codes made from a SKU code template.
--
-- SKU code templates (Reference Data > SKU Code Templates): a tenant writes, once, how the code of a Custom SKU is built,
-- e.g. {BRAND:3}-{PRODUCT_CODE}-{SKU} (placeholders: services/skuCodeTemplates.ts). `counter` is the highest {SEQ}
-- number the template has handed out for any product; the numbering itself is per template AND product (skus.sku_seq).
-- A template that SKUs were made from can only be deactivated.
--
-- skus gets:
--   product_id         the product row (migration 153) the SKU belongs to; optional, and it must be of the SKU's brand;
--   code_mode          'system' (default: the code is built from brand + strength + pack size + dosage form, as always)
--                      or 'custom' (the code was generated once from a template, a product row and its variant label);
--   sku_template_id    the template a Custom SKU's code was made from;
--   template_snapshot  the template text at that moment, so editing the template never changes an existing code;
--   sku_seq            the {SEQ} number a Custom SKU's code took.
--
-- Existing SKUs stay system SKUs with no product: no backfill, nothing rewritten.
CREATE TABLE IF NOT EXISTS sku_code_templates (
  id               integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name             text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
  template_string  text NOT NULL CHECK (char_length(btrim(template_string)) BETWEEN 1 AND 100),
  counter          integer NOT NULL DEFAULT 0,
  is_active        integer NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at       text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
);
CREATE UNIQUE INDEX IF NOT EXISTS uidx_sku_code_templates_name ON sku_code_templates (tenant_id, lower(name));

ALTER TABLE skus ADD COLUMN IF NOT EXISTS product_id integer REFERENCES products(id);
ALTER TABLE skus ADD COLUMN IF NOT EXISTS code_mode text NOT NULL DEFAULT 'system';
ALTER TABLE skus ADD COLUMN IF NOT EXISTS sku_template_id integer REFERENCES sku_code_templates(id);
ALTER TABLE skus ADD COLUMN IF NOT EXISTS template_snapshot text;
ALTER TABLE skus ADD COLUMN IF NOT EXISTS sku_seq integer;

ALTER TABLE skus DROP CONSTRAINT IF EXISTS skus_code_mode_check;
ALTER TABLE skus ADD CONSTRAINT skus_code_mode_check CHECK (code_mode IN ('system', 'custom'));
-- A Custom SKU always carries what its code was made from. NOT VALID: the rule binds every row written from now on, but
-- is not checked against rows that already exist. A database that ran the earlier SKU design (Custom SKUs without a
-- product) holds such rows, and a plain ADD CONSTRAINT would abort the whole migration on them.
ALTER TABLE skus DROP CONSTRAINT IF EXISTS skus_custom_origin_check;
ALTER TABLE skus ADD CONSTRAINT skus_custom_origin_check
  CHECK (code_mode = 'system' OR (product_id IS NOT NULL AND sku_template_id IS NOT NULL AND template_snapshot IS NOT NULL))
  NOT VALID;

CREATE INDEX IF NOT EXISTS idx_skus_product ON skus (tenant_id, product_id) WHERE product_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_skus_template_product ON skus (tenant_id, sku_template_id, product_id) WHERE sku_template_id IS NOT NULL;
-- No two Custom SKUs of a tenant share a code, whatever its case. (A custom code must also differ from every system code:
-- that is checked when the SKU is created, under the tenant's SKU lock, because older system codes are not indexed.)
CREATE UNIQUE INDEX IF NOT EXISTS uidx_skus_custom_code ON skus (tenant_id, lower(code)) WHERE code_mode = 'custom';
