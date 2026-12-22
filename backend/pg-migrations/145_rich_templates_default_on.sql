-- Migration 145: rich email templates (rep fields and attached documents) are on by default.
--
-- Migration 141 made them opt-in until the iPad app and Salesforce supported them. They do now, so
-- the switch starts on and every tenant that was left at the old default is switched on. The platform
-- admin can still turn it off per tenant on the Salesforce connection page.
ALTER TABLE tenant_crm_oauth_settings ALTER COLUMN rich_templates_enabled SET DEFAULT 1;
UPDATE tenant_crm_oauth_settings SET rich_templates_enabled = 1 WHERE rich_templates_enabled = 0;
