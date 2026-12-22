-- Link molecules to the configured Therapy Areas reference data.
ALTER TABLE molecules ADD COLUMN therapy_area_id INTEGER REFERENCES therapy_areas(id);

CREATE INDEX IF NOT EXISTS idx_molecules_therapy_area
  ON molecules (therapy_area_id);
