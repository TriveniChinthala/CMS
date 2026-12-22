-- Migration 184: Approved Email reaches the CRM reliably, and its linked documents are pinned (sprint 2: P0-3, P0-4).
--
-- P0-4: a status the CRM must hear (Withdrawn / Expired) goes through an outbox. It is delivered with retries and
-- back-off by the scheduler, an admin is alerted when it is overdue, and a reconciliation pass enqueues any template
-- the CMS no longer offers but the CRM may still send. A failed push is never "logged and forgotten" again.
--
--   crm_email_status_outbox                one row per (template version, status the CRM must hear)
--
-- P0-3: the document versions a template was approved with, so a later version of a linked document never rides
-- along on the old approval.
--
--   crm_email_template_lifecycle.approved_document_versions   JSON { "<document number>": <document_versions.id> }
--   crm_email_template_lifecycle.linked_document_recall       why the CMS expired it (a linked document was recalled)
-- Idempotent.

CREATE TABLE IF NOT EXISTS crm_email_status_outbox (
  id               integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        integer NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  lifecycle_id     integer NOT NULL REFERENCES crm_email_template_lifecycle (id) ON DELETE CASCADE,
  crm_status       text    NOT NULL CHECK (crm_status IN ('Withdrawn', 'Expired')),
  reason           text,
  -- pending until the CRM accepted it; failed = gave up after the retry window (an admin was alerted).
  state            text    NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'delivered', 'failed')),
  attempts         integer NOT NULL DEFAULT 0,
  next_attempt_at  text    NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  last_attempt_at  text,
  last_error       text,
  delivered_at     text,
  alerted_at       text,
  created_at       text    NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE (lifecycle_id, crm_status)
);
CREATE INDEX IF NOT EXISTS idx_crm_email_status_outbox_due ON crm_email_status_outbox (state, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_crm_email_status_outbox_tenant ON crm_email_status_outbox (tenant_id, created_at);

ALTER TABLE crm_email_template_lifecycle
  ADD COLUMN IF NOT EXISTS approved_document_versions text,
  ADD COLUMN IF NOT EXISTS linked_document_recall text;
