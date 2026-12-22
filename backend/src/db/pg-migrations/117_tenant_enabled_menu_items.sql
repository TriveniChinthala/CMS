-- ---------------------------------------------------------------------------
-- 117 — Menu items released per tenant (CMS-264)
--
-- Every menu item prod had when this was introduced keeps showing for every
-- tenant. Menu items added since then are listed in
-- frontend/src/lib/tenantMenu.ts and show only once a super-admin switches them
-- on for the tenant (Platform Admin → Edit Tenant → Menu items). This column
-- holds the paths switched on; empty, the default, means prod's menu exactly.
--
-- Same pattern as promote_pi_claims_nav (030) and adoption_report_enabled (035).
-- ---------------------------------------------------------------------------

ALTER TABLE tenants ADD COLUMN IF NOT EXISTS enabled_menu_items jsonb NOT NULL DEFAULT '[]'::jsonb;
