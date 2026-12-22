-- Migration 144: the approver a tenant admin chose for a CRM email template.
--
-- When set, only that user (who must hold the CRM Email Approver permission or be a tenant admin)
-- can approve or reject the submission; everyone else sees who it is assigned to. When null, any
-- eligible reviewer can, as before. Changing it is a tenant-admin action while the template is pending.
ALTER TABLE crm_email_template_lifecycle
  ADD COLUMN IF NOT EXISTS assigned_approver_id integer REFERENCES users(id) ON DELETE SET NULL;
