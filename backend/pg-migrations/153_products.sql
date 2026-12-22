-- Migration 153: Products (Reference Data > Products).
--
-- One row per PRODUCT CODE, like the Salesforce product master sheet: a brand, its therapy area and molecule, the
-- product name, the product code, a product type, a SKU variant label (AB, ABB, B, BB ...), a description, a status,
-- dates and sample quantities. The name repeats across rows (ACAROID DF has the codes VI00374 AB, VI00375 ABB,
-- VI00376 B and VI00377 BB); the code identifies the row within its brand.
--
-- All rows of the same brand and name share one therapy area and one molecule. That rule spans rows, so it is enforced
-- by the API and the import (services/products.ts), not by a constraint.
--
-- The SKU variant label is only a short label. It is not a SKU record and not a SKU code: SKUs stay a separate table.
--
-- Nothing existing is changed: brands, molecules, therapy areas, SKUs and documents keep working as they are.
CREATE TABLE IF NOT EXISTS products (
  id               integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  brand_id         integer NOT NULL REFERENCES brands(id),
  therapy_area_id  integer NOT NULL REFERENCES therapy_areas(id),
  molecule_id      integer NOT NULL REFERENCES molecules(id),
  name             text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  -- Stored trimmed and upper case: letters, digits and - _ . only.
  code             text NOT NULL CHECK (char_length(code) BETWEEN 1 AND 40 AND code ~ '^[A-Z0-9._-]+$'),
  product_type     text CHECK (product_type IS NULL OR char_length(btrim(product_type)) BETWEEN 1 AND 120),
  sku_variant      text CHECK (sku_variant IS NULL OR char_length(btrim(sku_variant)) BETWEEN 1 AND 20),
  description      text,
  status           text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  -- ISO dates (YYYY-MM-DD), like documents.start_date.
  start_date       text CHECK (start_date IS NULL OR start_date ~ '^\d{4}-\d{2}-\d{2}$'),
  end_date         text CHECK (end_date IS NULL OR end_date ~ '^\d{4}-\d{2}-\d{2}$'),
  launch_date      text CHECK (launch_date IS NULL OR launch_date ~ '^\d{4}-\d{2}-\d{2}$'),
  max_sample_qty   integer CHECK (max_sample_qty IS NULL OR max_sample_qty >= 0),
  min_sample_qty   integer CHECK (min_sample_qty IS NULL OR min_sample_qty >= 0),
  created_at       text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at       text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE (tenant_id, brand_id, code)
);

-- One variant label per product name within a brand (ACAROID DF has one AB row).
CREATE UNIQUE INDEX IF NOT EXISTS uidx_products_brand_name_variant
  ON products (tenant_id, brand_id, lower(name), lower(sku_variant))
  WHERE sku_variant IS NOT NULL AND sku_variant <> '';

CREATE INDEX IF NOT EXISTS idx_products_brand_status ON products (tenant_id, brand_id, status);
CREATE INDEX IF NOT EXISTS idx_products_brand_name ON products (tenant_id, brand_id, lower(name));
