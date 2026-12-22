-- Migration 127: CRM Email Template lifecycle table.
--
-- Tracks the approval-and-publication lifecycle for email templates that have
-- been submitted to the Salesforce CRM / iPad approved-email workflow.
--
-- The content (subject, body, tokens) continues to live in email_templates.
-- This table records: which snapshot was submitted, its approval state, its
-- CRM publication state, and idempotency / audit metadata.
--
-- Lifecycle states:
--   draft              – initial; not yet submitted (conceptual only; no row)
--   pending_approval   – submitted; awaiting reviewer sign-off
--   approved           – reviewer approved the snapshot
--   rejected           – reviewer rejected; a new draft must be created
--   published          – approved snapshot pushed to Salesforce successfully
--   publish_failed     – push attempted but Salesforce returned an error
--   withdrawn          – deliberately withdrawn from Salesforce by admin
--   expired            – approval validity period has elapsed
--   superseded         – a newer approved version was published; this one archived

CREATE TABLE IF NOT EXISTS crm_email_template_lifecycle (
  id                   integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id            integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,

  -- The email_templates row this lifecycle entry is for.
  email_template_key   text    NOT NULL,   -- email_templates.event_type (= is_custom key)

  -- Immutable snapshot of the template content at the time of submission.
  -- Storing it here ensures approved content is never changed by a later edit.
  version              integer NOT NULL DEFAULT 1,
  subject_snapshot     text    NOT NULL,
  body_html_snapshot   text    NOT NULL,
  headline_snapshot    text,
  preheader_snapshot   text,
  placeholder_tokens   text,              -- JSON array of token names in the snapshot

  -- Approval state
  crm_status           text NOT NULL DEFAULT 'pending_approval'
                          CHECK (crm_status IN (
                            'pending_approval', 'approved', 'rejected',
                            'published', 'publish_failed', 'withdrawn',
                            'expired', 'superseded'
                          )),

  -- Submission metadata
  submitted_by         integer REFERENCES users(id) ON DELETE SET NULL,
  submitted_at         text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),

  -- Approval metadata
  approved_by          integer REFERENCES users(id) ON DELETE SET NULL,
  approved_at          text,
  approval_notes       text,
  valid_from           text,
  valid_until          text,             -- null = indefinite until withdrawn/expired

  -- Rejection metadata
  rejected_by          integer REFERENCES users(id) ON DELETE SET NULL,
  rejected_at          text,
  rejection_reason     text,

  -- CRM publication metadata
  crm_template_id      text,            -- ID returned by Salesforce after publish
  crm_published_at     text,
  crm_last_sync_at     text,
  crm_publish_error    text,
  crm_publish_attempts integer NOT NULL DEFAULT 0,

  -- Withdrawal / expiry metadata
  withdrawn_by         integer REFERENCES users(id) ON DELETE SET NULL,
  withdrawn_at         text,
  withdrawal_reason    text,

  -- Idempotency: prevents duplicate CRM pushes in retry scenarios.
  publish_idempotency_key text UNIQUE,

  updated_at           text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE INDEX IF NOT EXISTS idx_crm_etl_tenant_key
  ON crm_email_template_lifecycle (tenant_id, email_template_key);

CREATE INDEX IF NOT EXISTS idx_crm_etl_tenant_status
  ON crm_email_template_lifecycle (tenant_id, crm_status);

CREATE INDEX IF NOT EXISTS idx_crm_etl_submitted_at
  ON crm_email_template_lifecycle (tenant_id, submitted_at DESC, id DESC);

-- -----------------------------------------------------------------------
-- Send log: records every iPad/CRM-initiated send request routed through
-- the CMS email service. Separate from crm_distribution_log (which tracks
-- document-level CRM pushes), this one is template-send specific.
-- -----------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS crm_email_send_log (
  id                    integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id             integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  lifecycle_id          integer NOT NULL REFERENCES crm_email_template_lifecycle(id) ON DELETE CASCADE,

  -- Idempotency key supplied by the caller (iPad / CRM integration).
  request_id            text NOT NULL,
  UNIQUE (tenant_id, request_id),

  -- Recipient details (never stored in plaintext in snapshot).
  recipient_email       text NOT NULL,
  recipient_name        text,

  -- Placeholder values supplied by the caller (JSON object).
  placeholder_values    text,

  -- CRM correlation
  crm_record_ref        text,

  -- Outcome
  status                text NOT NULL CHECK (status IN ('sent', 'failed', 'skipped')),
  error                 text,
  message_id            text,           -- SMTP message-id if available

  initiated_by_ip       text,
  initiated_at          text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE INDEX IF NOT EXISTS idx_crm_esl_tenant_lifecycle
  ON crm_email_send_log (tenant_id, lifecycle_id, initiated_at DESC);

CREATE INDEX IF NOT EXISTS idx_crm_esl_request_id
  ON crm_email_send_log (tenant_id, request_id);
