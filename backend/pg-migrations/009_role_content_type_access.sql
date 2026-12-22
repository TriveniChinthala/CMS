-- Per-role content-type access.
--   'promotional'     = may only reach promotional documents
--   'non_promotional' = may only reach non-promotional documents
--   'both' (default)  = unrestricted by this rule (today's behaviour)
--
-- Enforced by getContentTypeScopeForUser() in services/document.ts. Defaulting
-- to 'both' means applying this migration changes nothing until a Tenant Admin
-- configures a role.
ALTER TABLE roles ADD COLUMN IF NOT EXISTS content_type_access text NOT NULL DEFAULT 'both';

ALTER TABLE roles DROP CONSTRAINT IF EXISTS roles_content_type_access_check;
ALTER TABLE roles ADD CONSTRAINT roles_content_type_access_check
  CHECK (content_type_access IN ('promotional', 'non_promotional', 'both'));
