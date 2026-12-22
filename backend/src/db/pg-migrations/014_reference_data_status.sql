-- Allow document pickers to consistently exclude inactive hierarchy records.
ALTER TABLE therapy_areas ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active';
ALTER TABLE molecules ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active';

CREATE INDEX IF NOT EXISTS idx_therapy_areas_tenant_status ON therapy_areas (tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_molecules_tenant_status ON molecules (tenant_id, status);
