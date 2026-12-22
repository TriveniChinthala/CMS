-- Migration 129: Dynamic function-based CRM endpoints (Document Distribution, Email Templates, Custom).
-- Extends tenant_crm_oauth_settings with email_api_url and endpoints_json.

ALTER TABLE tenant_crm_oauth_settings
  ADD COLUMN IF NOT EXISTS email_api_url text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS endpoints_json text NOT NULL DEFAULT '{}';
