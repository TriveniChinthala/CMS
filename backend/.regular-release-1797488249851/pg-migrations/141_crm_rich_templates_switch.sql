-- Migration 141: rich templates (rep-fillable fields and attached documents) are opt-in per tenant.
--
-- Such a template publishes a schemaVersion 2 file. Salesforce and the iPad app must
-- understand it first: today an unknown {{token}} makes the send fail. The platform
-- admin switches this on once the iPad build and the Salesforce code support it.
-- Off by default; plain templates are never affected.
ALTER TABLE tenant_crm_oauth_settings
  ADD COLUMN IF NOT EXISTS rich_templates_enabled integer NOT NULL DEFAULT 0;
