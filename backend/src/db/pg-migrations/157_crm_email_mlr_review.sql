-- Migration 157: MLR review for Approved Email templates (CRM).
--
-- Route (fixed): creator -> Medical -> Legal -> Regulatory -> final approver -> publish. Each
-- reviewer is optional; only the ticked ones take part, always in that order.
--
--   crm_email_template_reviewers  one row per ticked reviewer type per review round
--   crm_email_review_events       append-only history of the review (never updated)
--   crm_email_template_lifecycle  review_round, current_review_step and two new statuses:
--                                 in_mlr_review and returned_to_creator (every old value still works)
--
-- Templates that never use MLR review keep review_round = 0 and no rows here. Idempotent.

ALTER TABLE crm_email_template_lifecycle
  ADD COLUMN IF NOT EXISTS review_round        integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS current_review_step text;

ALTER TABLE crm_email_template_lifecycle DROP CONSTRAINT IF EXISTS crm_email_template_lifecycle_crm_status_check;
ALTER TABLE crm_email_template_lifecycle
  ADD CONSTRAINT crm_email_template_lifecycle_crm_status_check
  CHECK (crm_status IN (
    'pending_approval', 'approved', 'rejected', 'published', 'publish_failed',
    'withdrawn', 'expired', 'superseded', 'in_mlr_review', 'returned_to_creator'
  ));

ALTER TABLE crm_email_template_lifecycle DROP CONSTRAINT IF EXISTS crm_etl_current_review_step_check;
ALTER TABLE crm_email_template_lifecycle
  ADD CONSTRAINT crm_etl_current_review_step_check
  CHECK (current_review_step IS NULL OR current_review_step IN ('medical', 'legal', 'regulatory'));

-- A template under review (or returned to its creator) is still the one live submission of its key
-- and keeps its CRM document id: the two partial unique indexes now count the new statuses too.
DROP INDEX IF EXISTS uidx_crm_etl_one_active;
CREATE UNIQUE INDEX uidx_crm_etl_one_active
  ON crm_email_template_lifecycle (tenant_id, email_template_key)
  WHERE crm_status IN ('pending_approval', 'published', 'in_mlr_review', 'returned_to_creator');

DROP INDEX IF EXISTS uidx_crm_etl_active_cms_document_id;
CREATE UNIQUE INDEX uidx_crm_etl_active_cms_document_id
  ON crm_email_template_lifecycle (tenant_id, cms_document_id)
  WHERE cms_document_id IS NOT NULL
    AND crm_status IN ('pending_approval', 'published', 'in_mlr_review', 'returned_to_creator');

CREATE TABLE IF NOT EXISTS crm_email_template_reviewers (
  id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  lifecycle_id  integer NOT NULL REFERENCES crm_email_template_lifecycle(id) ON DELETE CASCADE,
  review_type   text    NOT NULL CHECK (review_type IN ('medical', 'legal', 'regulatory')),
  -- 1 medical, 2 legal, 3 regulatory: the route always runs in this order.
  step_order    integer NOT NULL CHECK (step_order BETWEEN 1 AND 3),
  -- Null once the user is removed: the step then counts as "no longer eligible" until it is reassigned.
  user_id       integer REFERENCES users(id) ON DELETE SET NULL,
  status        text    NOT NULL DEFAULT 'waiting'
                  CHECK (status IN ('waiting', 'pending', 'approved', 'sent_back', 'skipped')),
  decided_at    text,
  comment       text,
  review_round  integer NOT NULL CHECK (review_round >= 1),
  -- Hash of the template content and CRM details the reviewer decided on.
  content_hash  text,
  created_at    text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  updated_at    text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  CONSTRAINT crm_etr_step_matches_type CHECK (
    (review_type = 'medical' AND step_order = 1) OR
    (review_type = 'legal' AND step_order = 2) OR
    (review_type = 'regulatory' AND step_order = 3)
  ),
  CONSTRAINT uidx_crm_etr_round_type UNIQUE (lifecycle_id, review_round, review_type)
);
CREATE INDEX IF NOT EXISTS idx_crm_etr_user_status ON crm_email_template_reviewers (tenant_id, user_id, status);
CREATE INDEX IF NOT EXISTS idx_crm_etr_lifecycle ON crm_email_template_reviewers (lifecycle_id, review_round);

-- Append-only history. actor_id has no foreign key on purpose: the row must never be touched when a
-- user is removed. Updates are refused by the trigger below; the code never deletes either.
CREATE TABLE IF NOT EXISTS crm_email_review_events (
  id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  lifecycle_id  integer NOT NULL REFERENCES crm_email_template_lifecycle(id) ON DELETE CASCADE,
  review_round  integer NOT NULL,
  actor_id      integer,
  -- submitted | resubmitted | step_pending | approved | sent_back | reset | reassigned | became_ineligible
  -- | all_reviewed | final_approved | final_rejected | final_sent_back | withdrawn
  action        text    NOT NULL,
  from_step     text,
  -- A reviewer type, 'approver' or 'creator'.
  to_step       text,
  comment       text,
  created_at    text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
);
CREATE INDEX IF NOT EXISTS idx_crm_ere_lifecycle ON crm_email_review_events (lifecycle_id, id);

CREATE OR REPLACE FUNCTION crm_email_review_events_no_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'crm_email_review_events is append-only (updates rejected)';
END;
$$;

DROP TRIGGER IF EXISTS trg_crm_email_review_events_no_update ON crm_email_review_events;
CREATE TRIGGER trg_crm_email_review_events_no_update
BEFORE UPDATE ON crm_email_review_events
FOR EACH ROW EXECUTE FUNCTION crm_email_review_events_no_update();
