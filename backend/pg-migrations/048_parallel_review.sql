-- ---------------------------------------------------------------------------
-- 048 — Real parallel multi-reviewer approval
--
-- `stages.parallel_approvers_required` has existed since the baseline but was
-- never read by any business logic: every stage behaved as single-actor
-- sequential. This migration adds the state a genuine parallel gate needs.
--
-- DESIGN NOTES (deliberate departures from the original feature sketch):
--
--  1. `round` column + UNIQUE(document_id, stage_id, reviewer_role_id, round).
--     The sketch deleted a stage's assignment rows on rejection ("they'll be
--     recreated on re-entry"). Deleting who-decided-what is a compliance
--     regression in a system whose audit model is append-only and hash-chained.
--     Instead every re-entry into the stage opens a NEW round; prior rounds
--     stay queryable forever. "Current" assignments = the max-round rows.
--
--  2. `decision_transition_id`. Consolidation has to replay the EXACT workflow
--     transition the deciding reviewer chose (a specific send-back edge, say),
--     so the choice is stored per decision rather than guessed later.
--
--  3. `document_transitions.parallel_assignment_id`. A reviewer's individual
--     sub-decision is written into the hash-chained document_transitions trail
--     (from_stage_id = to_stage_id — it is a decision, not a stage move). That
--     marker column lets every "when did this document enter its current
--     stage?" query skip sub-decision rows, which would otherwise keep
--     resetting the SLA clock. Every such query is updated in the same commit.
--
--  4. Mandatory-reviewer designation rides on stage_permissions as a new
--     `action = 'parallel_reviewer'` grant, NOT on action='transition'.
--     action='transition' means "this role may act at this stage" (canTransition
--     path C) and is granted broadly; treating it as "this role MUST sign off"
--     would conscript unrelated admin/coordinator roles into a Medical+Legal
--     gate. The new action reuses the existing sparse Role × Stage × Action
--     matrix (admin UI, bulk endpoint, clone, undo/redo snapshots) unchanged.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS parallel_review_assignments (
  id                     integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id              integer NOT NULL REFERENCES tenants(id),
  document_id            integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  stage_id               integer NOT NULL REFERENCES stages(id),
  reviewer_role_id       integer NOT NULL REFERENCES roles(id),
  -- NULL = any active holder of reviewer_role_id may take this slot.
  reviewer_user_id       integer REFERENCES users(id),
  round                  integer NOT NULL DEFAULT 1,
  status                 text    NOT NULL DEFAULT 'pending',
  decision_at            timestamptz,
  decision_by            integer REFERENCES users(id),
  decision_comment       text,
  decision_transition_id integer REFERENCES transitions(id),
  esignature_id          integer REFERENCES esignatures(id),
  sla_due_at             timestamptz,
  is_mandatory           boolean NOT NULL DEFAULT true,
  created_at             timestamptz NOT NULL DEFAULT NOW(),
  UNIQUE (document_id, stage_id, reviewer_role_id, round)
);

CREATE INDEX IF NOT EXISTS idx_parallel_doc_stage
  ON parallel_review_assignments(document_id, stage_id);
CREATE INDEX IF NOT EXISTS idx_parallel_doc_stage_round
  ON parallel_review_assignments(document_id, stage_id, round);

-- Marker for "this document_transitions row is one reviewer's sub-decision at
-- a parallel stage, not a stage move". NOT added to audit.ts CHAIN_SPECS
-- payloadCols on purpose: that would change every existing row_hash and break
-- the tamper-evidence chain. The decision's substance (comment, e-signature,
-- stage, actor) is already inside the hashed payload.
ALTER TABLE document_transitions
  ADD COLUMN IF NOT EXISTS parallel_assignment_id integer;

CREATE INDEX IF NOT EXISTS idx_doc_transitions_parallel
  ON document_transitions(document_id, parallel_assignment_id);
