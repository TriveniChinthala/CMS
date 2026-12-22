-- Migration 172: the CRM Email workflow RUNTIME (docs/approved-email-builder-and-mlr-plan.md, Phase 6).
--
-- Migration 171 let admins DEFINE a workflow with applies_to = 'crm_email'. These tables make an activated
-- definition actually drive the review of a submitted email template, superseding the fixed
-- Medical -> Legal -> Regulatory route (tenant_crm_oauth_settings.mlr_review_mode) for that tenant.
--
-- Design, mirroring the plan:
--   * crm_workflow_instances  — one per submission. It stores a SNAPSHOT of the workflow graph as it was at
--     submit (route_json), so later edits in the Designer change only new submissions, and the frozen
--     render hash the reviewers sign. The partial unique index allows one open instance per lifecycle row.
--   * crm_workflow_tasks      — one per decision taken at a stage. A stage with parallel_approvers_required
--     N advances after N distinct role holders approved.
--   * crm_workflow_transitions — append-only history, hash-chained (event_hash covers the previous row's
--     hash), like crm_email_review_events but with tamper evidence.

CREATE TABLE IF NOT EXISTS crm_workflow_instances (
  id                 integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id          integer NOT NULL REFERENCES tenants (id),
  lifecycle_id       integer NOT NULL REFERENCES crm_email_template_lifecycle (id) ON DELETE CASCADE,
  -- The definition it was made from (for display; the runtime reads only route_json).
  definition_id      integer NOT NULL REFERENCES lifecycles (id),
  definition_version integer NOT NULL,
  -- The ordered route at submit: [{ stageId, slug, name, color, ownerRoleId, ownerRoleName, approvalsRequired, requireComment, kind }]
  route_json         text NOT NULL,
  current_stage_slug text,
  -- open | approved | rejected | sent_back | withdrawn
  status             text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'approved', 'rejected', 'sent_back', 'withdrawn')),
  -- The render_hash of the frozen email this review judges; every action re-checks it.
  content_hash       text NOT NULL,
  created_by         integer NOT NULL REFERENCES users (id),
  created_at         text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  closed_at          text,
  updated_at         text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE UNIQUE INDEX IF NOT EXISTS uidx_crm_wf_instance_open
  ON crm_workflow_instances (lifecycle_id) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS idx_crm_wf_instance_tenant ON crm_workflow_instances (tenant_id, status);

CREATE TABLE IF NOT EXISTS crm_workflow_tasks (
  id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    integer NOT NULL REFERENCES tenants (id),
  instance_id  integer NOT NULL REFERENCES crm_workflow_instances (id) ON DELETE CASCADE,
  stage_slug   text NOT NULL,
  -- approve | send_back | reject
  action       text NOT NULL CHECK (action IN ('approve', 'send_back', 'reject')),
  actor_id     integer NOT NULL REFERENCES users (id),
  comment      text,
  content_hash text NOT NULL,
  created_at   text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  -- One user decides a given stage once per pass; a send-back clears the slate via pass_no.
  pass_no      integer NOT NULL DEFAULT 1,
  UNIQUE (instance_id, stage_slug, pass_no, actor_id)
);

CREATE INDEX IF NOT EXISTS idx_crm_wf_tasks_instance ON crm_workflow_tasks (instance_id, stage_slug);

CREATE TABLE IF NOT EXISTS crm_workflow_transitions (
  id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    integer NOT NULL REFERENCES tenants (id),
  instance_id  integer NOT NULL REFERENCES crm_workflow_instances (id) ON DELETE CASCADE,
  actor_id     integer REFERENCES users (id),
  -- started | approved | advanced | sent_back | rejected | withdrawn | finished
  action       text NOT NULL,
  from_stage   text,
  to_stage     text,
  comment      text,
  content_hash text,
  prev_hash    text,
  event_hash   text NOT NULL,
  created_at   text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
);

CREATE INDEX IF NOT EXISTS idx_crm_wf_transitions_instance ON crm_workflow_transitions (instance_id, id);

-- The lifecycle's current_review_step now also holds a WORKFLOW stage slug (the instance is the
-- authority; this column is for lists and badges). The fixed route keeps writing its three names.
ALTER TABLE crm_email_template_lifecycle DROP CONSTRAINT IF EXISTS crm_etl_current_review_step_check;
