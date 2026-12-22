-- Migration 180: pasted HTML for email designs (plan Phase 5).
--
-- The platform admin switches it on per tenant, next to the other Approved Email functions (off by
-- default: a security review comes first). A role then needs crm_email.import_html to paste HTML or
-- edit the code of a Custom HTML block; tenant admins hold it (granted at start-up).
ALTER TABLE tenant_crm_oauth_settings ADD COLUMN IF NOT EXISTS html_import_enabled smallint NOT NULL DEFAULT 0;
