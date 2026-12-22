-- Migration 161: bring a database built by an OLDER products / SKU-template design to the shape the code expects
-- (services/products.ts, services/skuCodeTemplates.ts, services/skuCustomCodes.ts).
--
-- Every step checks first, so the migration is safe on any database:
--   * a fresh database (migrations 153 and 154 already made the right shape) changes nothing;
--   * a database from the older design is renamed / re-typed only where it really differs.
-- It never assumes a column exists. (The first version renamed max_sample_order_qty unconditionally and aborted on a
-- database that never had that column.)
DO $$
BEGIN
  -- sku_code_templates: the code reads and writes `counter`; the older design called it `sequence_counter`.
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'sku_code_templates' AND column_name = 'sequence_counter')
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'sku_code_templates' AND column_name = 'counter') THEN
    ALTER TABLE sku_code_templates RENAME COLUMN sequence_counter TO counter;
  END IF;

  -- products: sample quantities are max_sample_qty / min_sample_qty; the older design had *_order_qty.
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'products' AND column_name = 'max_sample_order_qty')
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'products' AND column_name = 'max_sample_qty') THEN
    ALTER TABLE products RENAME COLUMN max_sample_order_qty TO max_sample_qty;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'products' AND column_name = 'min_sample_order_qty')
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'products' AND column_name = 'min_sample_qty') THEN
    ALTER TABLE products RENAME COLUMN min_sample_order_qty TO min_sample_qty;
  END IF;

  -- products: the quantities are nullable integers, the code reads them with int().
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'products' AND column_name = 'max_sample_qty') THEN
    ALTER TABLE products ADD COLUMN max_sample_qty integer CHECK (max_sample_qty IS NULL OR max_sample_qty >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'products' AND column_name = 'min_sample_qty') THEN
    ALTER TABLE products ADD COLUMN min_sample_qty integer CHECK (min_sample_qty IS NULL OR min_sample_qty >= 0);
  END IF;

  -- products: updated_at is read and written by the code.
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'products' AND column_name = 'updated_at') THEN
    ALTER TABLE products ADD COLUMN updated_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS');
  END IF;

  -- products: dates are ISO text (YYYY-MM-DD). Only a column that is a real date type is converted.
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'products' AND column_name = 'start_date' AND data_type = 'date') THEN
    ALTER TABLE products ALTER COLUMN start_date TYPE text USING to_char(start_date, 'YYYY-MM-DD');
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'products' AND column_name = 'end_date' AND data_type = 'date') THEN
    ALTER TABLE products ALTER COLUMN end_date TYPE text USING to_char(end_date, 'YYYY-MM-DD');
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'products' AND column_name = 'launch_date' AND data_type = 'date') THEN
    ALTER TABLE products ALTER COLUMN launch_date TYPE text USING to_char(launch_date, 'YYYY-MM-DD');
  END IF;

  -- products: therapy area and molecule are required. A row without one cannot be given a made-up id (it would break the
  -- foreign key), so the constraint is applied only when no row lacks the value; otherwise it is left as it was.
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'products' AND column_name = 'therapy_area_id' AND is_nullable = 'YES')
     AND NOT EXISTS (SELECT 1 FROM products WHERE therapy_area_id IS NULL) THEN
    ALTER TABLE products ALTER COLUMN therapy_area_id SET NOT NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'products' AND column_name = 'molecule_id' AND is_nullable = 'YES')
     AND NOT EXISTS (SELECT 1 FROM products WHERE molecule_id IS NULL) THEN
    ALTER TABLE products ALTER COLUMN molecule_id SET NOT NULL;
  END IF;
END
$$;
