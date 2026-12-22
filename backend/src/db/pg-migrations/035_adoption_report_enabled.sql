-- CMS-234: per-tenant control over whether tenant-admins can see the
-- Adoption & Usage Report. Off by default -- a super-admin must explicitly
-- turn it on per tenant (frontend/src/pages/platform/TenantFormModal.tsx).
-- Same pattern as promote_pi_claims_nav (030_tenant_nav_feature_flag.sql):
-- one narrowly-named boolean column on tenants, not a generic flag table.
ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS adoption_report_enabled boolean NOT NULL DEFAULT false;
