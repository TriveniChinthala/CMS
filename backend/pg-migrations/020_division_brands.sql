-- Many-to-many link: which brands belong to which division.
CREATE TABLE IF NOT EXISTS division_brands (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id integer NOT NULL REFERENCES tenants(id),
  division_id integer NOT NULL REFERENCES divisions(id) ON DELETE CASCADE,
  brand_id integer NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  created_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE (tenant_id, division_id, brand_id)
);

CREATE INDEX IF NOT EXISTS idx_division_brands_division
  ON division_brands (division_id, tenant_id);

CREATE INDEX IF NOT EXISTS idx_division_brands_brand
  ON division_brands (brand_id, tenant_id);
