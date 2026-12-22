-- Step 28: Super Admin Tenant Management.
-- Spec requires tenants.display_name + tenants.updated_at.
-- Both nullable so pre-existing rows stay valid; updated_at is stamped
-- by the platform tenant-update endpoint going forward.
ALTER TABLE tenants ADD COLUMN display_name TEXT;
ALTER TABLE tenants ADD COLUMN updated_at TEXT;

-- Backfill display_name from name and updated_at from created_at so the
-- super-admin UI never renders a blank display name or an empty "updated" cell.
UPDATE tenants SET display_name = name WHERE display_name IS NULL;
UPDATE tenants SET updated_at = created_at WHERE updated_at IS NULL;
