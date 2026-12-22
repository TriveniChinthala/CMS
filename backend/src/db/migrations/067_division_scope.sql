-- Division-based content visibility (configurable per tenant).
-- When enforce_division_scope = 1, non-admin users only see documents in
-- their own division(s) plus the shared "Common" division (NULL division_id
-- is treated as Common). Default 0 = behavior unchanged.
ALTER TABLE tenant_settings ADD COLUMN enforce_division_scope INTEGER NOT NULL DEFAULT 0;
