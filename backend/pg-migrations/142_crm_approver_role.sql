-- Migration 142: the CRM Approver role.
--
-- A tenant admin gives it to the people who review, approve and publish Approved
-- Email templates and distribute documents to the CRM, without making them tenant
-- admins. What the role can open follows the platform admin's switches on the
-- Salesforce connection (distribution, email template), like it does for a tenant admin.
--
-- is_system = 1 so the Roles page cannot delete it. `roles` has no UNIQUE
-- (tenant_id, slug), so NOT EXISTS keeps this idempotent; ensureCrmApproverRole()
-- repeats it at boot for tenants created later.
INSERT INTO roles (tenant_id, name, slug, description, is_system)
SELECT t.id, 'CRM Approver', 'crm-approver',
       'Reviews, approves and publishes Approved Email templates and distributes documents to the CRM. Sees only the CRM functions the platform admin has switched on.',
       1
FROM tenants t
WHERE NOT EXISTS (
  SELECT 1 FROM roles r WHERE r.tenant_id = t.id AND r.slug = 'crm-approver'
);
