-- Migration 192: staged Approved Email templates and test sends (sprint 6: G2, Veeva Vault "Staged" state).
--
-- A template can be staged in the CRM while it is in MLR review or once approved, so testers try it end to end
-- (CMS → Salesforce → iPad → mailbox) before any doctor can receive it. The staged copy lives in Salesforce under its
-- own id (<CRM id>~TEST), so a live published version is never touched. Staging is never approval: Publish still
-- needs the approval binding. Leaving review, publishing or withdrawing un-stages it (outbox status "Unstaged").
-- Staged templates can only be sent by users with the Approved_Email_Tester permission, to the tenant's test list.
-- Idempotent.

ALTER TABLE crm_email_template_lifecycle ADD COLUMN IF NOT EXISTS crm_staged_at text;
ALTER TABLE crm_email_template_lifecycle ADD COLUMN IF NOT EXISTS crm_staged_by integer REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE crm_email_template_lifecycle ADD COLUMN IF NOT EXISTS crm_staged_hash text;
ALTER TABLE crm_email_template_lifecycle ADD COLUMN IF NOT EXISTS crm_unstaged_at text;

-- Test recipients: exact addresses or a whole domain ("@example.com"). Sales reps are never on it by default.
CREATE TABLE IF NOT EXISTS crm_email_test_addresses (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   integer NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  address     text    NOT NULL CHECK (address = lower(address) AND address LIKE '%@%'),
  created_by  integer REFERENCES users (id) ON DELETE SET NULL,
  created_at  text    NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE (tenant_id, address)
);

ALTER TABLE crm_email_status_outbox DROP CONSTRAINT IF EXISTS crm_email_status_outbox_crm_status_check;
ALTER TABLE crm_email_status_outbox ADD CONSTRAINT crm_email_status_outbox_crm_status_check
  CHECK (crm_status IN ('Withdrawn', 'Expired', 'Unstaged'));

-- Test sends are logged apart and never counted in engagement.
ALTER TABLE crm_email_send_log ADD COLUMN IF NOT EXISTS is_test integer NOT NULL DEFAULT 0 CHECK (is_test IN (0, 1));
