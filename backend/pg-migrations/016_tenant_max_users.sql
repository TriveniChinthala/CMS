-- CMS-101: super-admin-configurable cap on how many users a tenant may have.
-- NULL means unlimited (the default -- preserves current behaviour for every
-- existing tenant until a super-admin explicitly sets a cap).
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS max_users integer;
