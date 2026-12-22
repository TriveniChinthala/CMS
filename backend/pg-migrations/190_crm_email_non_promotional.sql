-- Migration 190: non-promotional Approved Email and the per-template Consent Check (sprint 6: G3).
--
-- Approved Email used to be promotional only. Medical information replies, service and transactional emails can now
-- be reviewed (their own content type and workflow: Medical and Regulatory required, Legal optional) and published.
--
--   crm_email_template_lifecycle.consent_check   'required' (always, for promotional) or 'not_required' (a
--                                                non-promotional template may skip the opt-in; an explicit opt-out
--                                                still blocks, decided 3 Dec 2026). Reviewed and bound.
--   crm_email_required_content.content_scope     which templates a required item applies to: promotional (existing
--                                                rows), non_promotional, or both.
-- Idempotent.

ALTER TABLE crm_email_template_lifecycle
  ADD COLUMN IF NOT EXISTS consent_check text NOT NULL DEFAULT 'required' CHECK (consent_check IN ('required', 'not_required'));

ALTER TABLE crm_email_required_content
  ADD COLUMN IF NOT EXISTS content_scope text NOT NULL DEFAULT 'promotional' CHECK (content_scope IN ('promotional', 'non_promotional', 'both'));

DROP INDEX IF EXISTS uidx_crm_email_required_content;
CREATE UNIQUE INDEX IF NOT EXISTS uidx_crm_email_required_content
  ON crm_email_required_content (tenant_id, COALESCE(product_id, 0), kind, content_scope);
