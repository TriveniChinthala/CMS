-- Associate each brand with its molecule. Nullable for existing brand records;
-- create/update validation requires the value going forward.
ALTER TABLE brands ADD COLUMN molecule_id INTEGER REFERENCES molecules(id);

CREATE INDEX IF NOT EXISTS idx_brands_molecule
  ON brands (molecule_id);
