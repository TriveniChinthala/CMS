-- Step 16: tenant white-labeling + Sciagen co-branding.
-- `tenants.primary_color` and `tenants.logo_url` already exist from 001_initial.
-- Add the four new branding columns + slug index.
ALTER TABLE tenants ADD COLUMN logo_path TEXT;
ALTER TABLE tenants ADD COLUMN logo_display_name TEXT;
ALTER TABLE tenants ADD COLUMN secondary_color TEXT;
ALTER TABLE tenants ADD COLUMN tagline TEXT;

CREATE INDEX IF NOT EXISTS idx_tenants_slug ON tenants(slug);
