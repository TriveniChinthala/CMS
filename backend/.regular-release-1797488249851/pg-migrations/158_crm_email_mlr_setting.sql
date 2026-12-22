-- Migration 158: the tenant setting "MLR review for email templates".
--
--   off       (default) the current flow: create, pick the approver, approve, publish
--   optional  the creator may tick Medical, Legal and Regulatory reviewers (none = the current flow)
--   required  all three reviewers are required on every submission
--
-- Set by the platform admin next to the other CRM function switches (Platform Admin > Salesforce).
ALTER TABLE tenant_crm_oauth_settings
  ADD COLUMN IF NOT EXISTS mlr_review_mode text NOT NULL DEFAULT 'off';

ALTER TABLE tenant_crm_oauth_settings DROP CONSTRAINT IF EXISTS tenant_crm_oauth_mlr_review_mode_check;
ALTER TABLE tenant_crm_oauth_settings
  ADD CONSTRAINT tenant_crm_oauth_mlr_review_mode_check
  CHECK (mlr_review_mode IN ('off', 'optional', 'required'));
