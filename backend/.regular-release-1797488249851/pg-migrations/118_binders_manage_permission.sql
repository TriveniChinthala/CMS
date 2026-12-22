-- ---------------------------------------------------------------------------
-- 118 — `binders.manage` feature permission (binder role checks)
--
-- Managing a binder (rename, move, delete, visibility, lock, archive/restore,
-- filing rules, auto-file, planned slots, ordering, removing other people's
-- documents) is allowed only to the owner of the binder tree, a tenant admin,
-- or a role granted `binders.manage` (services/binderPermissions.ts). Seeing a
-- binder is no longer enough.
--
-- Tenant admins already pass through the admin bypass; the grant below makes
-- that visible in Admin → Roles → Feature permissions, where admins grant
-- `binders.manage` to whichever other roles of theirs curate binders. No other
-- role is seeded: which roles may curate is a per-tenant decision.
--
-- src/index.ts repeats this grant at startup for tenants created later.
-- ---------------------------------------------------------------------------

INSERT INTO role_permissions (tenant_id, role_id, permission_key)
SELECT r.tenant_id, r.id, 'binders.manage'
  FROM roles r
 WHERE r.slug = 'tenant-admin'
ON CONFLICT (tenant_id, role_id, permission_key) DO NOTHING;
