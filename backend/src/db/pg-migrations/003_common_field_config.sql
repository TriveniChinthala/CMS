-- Common configurable field list: one tenant-admin-managed master list that
-- drives both the Documents list columns and the Asset Page View metadata
-- panel. NULL = default (all built-in fields in default order).
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS common_field_config text;
