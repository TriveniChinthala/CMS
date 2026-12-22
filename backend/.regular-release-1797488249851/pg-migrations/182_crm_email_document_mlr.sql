-- Migration 182: Approved Email templates are reviewed by the DOCUMENT MLR engine.
--
-- Until now a submitted email template ran on its own review runtime (migrations 171-179: CRM Email workflows,
-- instances, tasks, e-signatures, annotations and states). From this migration a submission becomes a DOCUMENT
-- VERSION instead: the tenant's existing MLR workflow for the chosen content type reviews it with every control
-- documents already have (stages and roles, e-signature, annotations, approval code, expiry, legal hold, audit
-- chain). The frozen email (migration 169) is the version's asset, `email.html`; the template lifecycle row
-- follows the document (services/crmEmailDocument.ts, called from performTransitionTx).
--
--   crm_email_template_lifecycle.document_id          the review document (one per template; a resubmission after a
--                                                      return is a new version of the same document)
--   crm_email_template_lifecycle.document_version_id  the document version this submission is
--   crm_email_template_lifecycle.review_asset_id      the asset holding the frozen email the reviewers judge
--   crm_email_template_lifecycle.review_asset_sha256  SHA-256 of that asset's bytes; checked again at approval
--   tenant_crm_oauth_settings.crm_email_object_type_id
--                                                      the content type email templates are reviewed as; NULL = the
--                                                      type mapped to the "Email" document type, else Promotional
--
-- The tables of the separate runtime are left in place, unused, so this migration is additive and reversible; a
-- later migration drops them once no environment holds data there. Idempotent.

ALTER TABLE crm_email_template_lifecycle
  ADD COLUMN IF NOT EXISTS document_id integer REFERENCES documents (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS document_version_id integer REFERENCES document_versions (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS review_asset_id integer REFERENCES assets (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS review_asset_sha256 text;

CREATE INDEX IF NOT EXISTS idx_crm_etl_document ON crm_email_template_lifecycle (document_id);

ALTER TABLE tenant_crm_oauth_settings
  ADD COLUMN IF NOT EXISTS crm_email_object_type_id integer REFERENCES object_types (id) ON DELETE SET NULL;
