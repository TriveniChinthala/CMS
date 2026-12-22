-- Tenant-admin configurable metadata panel on the Asset Page View.
-- NULL = default built-in field set/order.
ALTER TABLE tenant_settings ADD COLUMN apv_metadata_config TEXT;
