-- Migration 175: e-signatures for the CRM Email workflow — the document flow's ceremony, applied
-- to email reviews. A stage with "Requires E-signature" (or whose forward transition demands one)
-- accepts a decision only with a signed meaning: the signer re-enters their password (the shared
-- rate-limited verifier), picks a configured meaning, and the record lands here — hash-chained,
-- bound to the instance's content hash (the frozen email the signer judged), like the document
-- esignatures table, which cannot hold these rows because it requires a document.

CREATE TABLE IF NOT EXISTS crm_workflow_esignatures (
  id                    integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id             integer NOT NULL REFERENCES tenants (id),
  instance_id           integer NOT NULL REFERENCES crm_workflow_instances (id) ON DELETE CASCADE,
  lifecycle_id          integer NOT NULL REFERENCES crm_email_template_lifecycle (id) ON DELETE CASCADE,
  stage_slug            text NOT NULL,
  action                text NOT NULL CHECK (action IN ('approve', 'send_back', 'reject')),
  signer_user_id        integer NOT NULL REFERENCES users (id),
  signer_name_snapshot  text NOT NULL,
  signer_email_snapshot text NOT NULL,
  meaning               text NOT NULL,
  statement_text        text NOT NULL,
  -- The instance's content hash: what the signer had in front of them.
  binding_hash          text NOT NULL,
  intent                text NOT NULL CHECK (intent IN ('approve', 'reject', 'acknowledge')),
  ip_address            text,
  user_agent            text,
  signed_at             text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  created_at            text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  prev_hash             text,
  row_hash              text
);

CREATE INDEX IF NOT EXISTS idx_crm_wf_esig_instance ON crm_workflow_esignatures (instance_id, id);
