-- Migration 194: which email fragments each Approved Email carried (sprint 8: G1 part 2).
--
-- Salesforce reports, per send, the fragments the rep added to the template's slot and the exact file hash of each
-- (what it verified before sending). One row per fragment per email, in the order they appeared, so the email log can
-- show them and every fragment gets its own usage and engagement (sends, opens, clicks), like a template.
-- fragment_lifecycle_id is the fragment version the hash matches (NULL when the CMS cannot match it: kept, never lost).
-- Idempotent.

CREATE TABLE IF NOT EXISTS crm_email_send_log_fragments (
  id                    integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id             integer NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  log_id                integer NOT NULL REFERENCES crm_email_send_log (id) ON DELETE CASCADE,
  position              integer NOT NULL CHECK (position >= 1 AND position <= 5),
  cms_document_id       text    NOT NULL,
  content_hash          text,
  fragment_lifecycle_id integer REFERENCES crm_email_template_lifecycle (id) ON DELETE SET NULL,
  UNIQUE (log_id, position)
);
CREATE INDEX IF NOT EXISTS idx_crm_email_send_log_fragments_lifecycle ON crm_email_send_log_fragments (tenant_id, fragment_lifecycle_id);
