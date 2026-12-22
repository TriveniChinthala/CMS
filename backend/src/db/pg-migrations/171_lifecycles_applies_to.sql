-- Migration 171: workflows gain a kind — "Applies to: Document content type, or CRM Email"
-- (docs/approved-email-builder-and-mlr-plan.md, Phase 6 — the customisable MLR workflow for Approved Email).
--
-- Document workflows attach to an object type (content type), which an email template does not have. Instead of
-- bending the document engine, the workflow DEFINITION tables are shared and get a kind: a 'document' workflow
-- requires its object type exactly as before, and a 'crm_email' workflow has none. The admin screens (create
-- dialog, Designer, stages, transitions, permissions) are reused for both kinds; the RUNTIME stays separate —
-- documents keep their engine untouched, and CRM email reviews will run on their own instance tables (next
-- migration). "One active workflow" is scoped per kind: per object type for documents (unchanged), one per
-- tenant for CRM Email.
--
-- Every existing row is a document workflow, so the pairing check is valid immediately.

ALTER TABLE lifecycles ALTER COLUMN object_type_id DROP NOT NULL;
ALTER TABLE lifecycles ADD COLUMN IF NOT EXISTS applies_to text NOT NULL DEFAULT 'document';
ALTER TABLE lifecycles DROP CONSTRAINT IF EXISTS lifecycles_applies_to_check;
ALTER TABLE lifecycles ADD CONSTRAINT lifecycles_applies_to_check
  CHECK (applies_to IN ('document', 'crm_email'));
ALTER TABLE lifecycles DROP CONSTRAINT IF EXISTS lifecycles_kind_object_pairing;
ALTER TABLE lifecycles ADD CONSTRAINT lifecycles_kind_object_pairing
  CHECK ((applies_to = 'document' AND object_type_id IS NOT NULL) OR (applies_to = 'crm_email' AND object_type_id IS NULL));

-- Documents dedupe slug+version within their object type; CRM Email workflows, having none, dedupe per tenant.
CREATE UNIQUE INDEX IF NOT EXISTS uidx_lifecycles_crm_slug_version
  ON lifecycles (tenant_id, slug, version) WHERE applies_to = 'crm_email';
