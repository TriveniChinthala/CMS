-- Migration 143: the `crm_email.approve` feature permission ("CRM Email Approver").
--
-- Replaces the CRM Approver role of migration 142. A tenant admin grants the permission to any
-- existing role (Admin -> Roles -> Feature permissions). A holder sees the submitted CRM email
-- templates with their preview, CRM metadata and history, can correct the CRM details while a
-- template is pending, and can approve or reject it. Authoring, publishing, withdrawing and
-- Distribution stay with tenant admins.
--
-- Tenant admins already pass through the admin bypass; the grant makes that visible on the Roles
-- page. src/index.ts repeats it at startup for tenants created later.
INSERT INTO role_permissions (tenant_id, role_id, permission_key)
SELECT r.tenant_id, r.id, 'crm_email.approve'
  FROM roles r
 WHERE r.slug = 'tenant-admin'
ON CONFLICT (tenant_id, role_id, permission_key) DO NOTHING;

-- Retire the role from migration 142 unless somebody was already given it.
DELETE FROM roles r
 WHERE r.slug = 'crm-approver'
   AND NOT EXISTS (SELECT 1 FROM user_roles ur WHERE ur.role_id = r.id);
