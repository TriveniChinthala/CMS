-- Migration 191: content withdrawals to the CRM (N1) and the tracked flag on the send log (N2). Sprint 6, 3 Dec 2026.
--
-- Documents distributed to Salesforce (crm_distribution_log) become Approved_Content__c there, which Approved Emails
-- attach and link. Salesforce refuses withdrawn or expired content at send (P1-6), but the CMS never told it: only
-- email template statuses had an outbox (184). This outbox carries the document's own status to the content receiver
-- (/cms/v1/content, approvalStatus Withdrawn / Expired), with the same retries, alerts and reconciliation.
-- Idempotent.

CREATE TABLE IF NOT EXISTS crm_content_status_outbox (
  id               integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        integer NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  document_id      integer NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  document_number  text    NOT NULL,
  crm_status       text    NOT NULL CHECK (crm_status IN ('Withdrawn', 'Expired')),
  reason           text,
  state            text    NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'delivered', 'failed')),
  attempts         integer NOT NULL DEFAULT 0,
  next_attempt_at  text    NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  last_attempt_at  text,
  last_error       text,
  delivered_at     text,
  alerted_at       text,
  created_at       text    NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE (document_id, crm_status)
);
CREATE INDEX IF NOT EXISTS idx_crm_content_status_outbox_due ON crm_content_status_outbox (state, next_attempt_at);

-- N2 (sprint 6): whether the doctor allowed open and click tracking when the CRM sent it. NULL = not reported
-- (older CRM builds); 0 = sent untracked, so no opens or clicks will ever be reported for it.
ALTER TABLE crm_email_send_log ADD COLUMN IF NOT EXISTS tracked integer CHECK (tracked IN (0, 1));
