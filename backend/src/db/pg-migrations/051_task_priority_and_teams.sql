-- ---------------------------------------------------------------------------
-- 051 — Task priority, reviewer teams, task reassignment
--
-- Priority lives on the DOCUMENT (a rush launch piece is urgent everywhere it
-- goes), while the multipliers that turn priority into a deadline live on the
-- STAGE (a 3-day medical review and a 10-day regulatory review compress by
-- different amounts). Both are plain columns with sane defaults, so every
-- existing document keeps exactly the SLA it has today: 'medium' × 1.0.
-- ---------------------------------------------------------------------------

ALTER TABLE documents ADD COLUMN IF NOT EXISTS priority text NOT NULL DEFAULT 'medium';

-- Kept as a CHECK rather than an enum type to match how content_type and
-- default_landing are already constrained in this schema.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'documents_priority_check'
  ) THEN
    ALTER TABLE documents
      ADD CONSTRAINT documents_priority_check
      CHECK (priority IN ('urgent', 'high', 'medium', 'low'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_documents_priority ON documents(tenant_id, priority);

ALTER TABLE stages ADD COLUMN IF NOT EXISTS sla_urgent_multiplier real NOT NULL DEFAULT 0.5;
ALTER TABLE stages ADD COLUMN IF NOT EXISTS sla_high_multiplier   real NOT NULL DEFAULT 0.75;

-- ---------------------------------------------------------------------------
-- Reviewer teams
--
-- reviewer_team_members deliberately carries NO tenant_id and is absent from
-- TENANT_SCOPED_TABLES: it is scoped through its parent reviewer_teams row,
-- the same pattern asset_collection_items already uses.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS reviewer_teams (
  id              integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       integer NOT NULL REFERENCES tenants(id),
  name            text    NOT NULL,
  manager_user_id integer NOT NULL REFERENCES users(id),
  description     text,
  is_active       boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS reviewer_team_members (
  id        integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  team_id   integer NOT NULL REFERENCES reviewer_teams(id) ON DELETE CASCADE,
  user_id   integer NOT NULL REFERENCES users(id),
  joined_at timestamptz NOT NULL DEFAULT NOW(),
  UNIQUE (team_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_reviewer_teams_manager ON reviewer_teams(tenant_id, manager_user_id);
CREATE INDEX IF NOT EXISTS idx_reviewer_team_members_user ON reviewer_team_members(user_id);

-- ---------------------------------------------------------------------------
-- Task reassignment log.
--
-- Reassignment updates documents.assigned_user_id DIRECTLY and does NOT go
-- through performTransition: assigned_user_id is a routing hint, not an
-- authorization gate (canTransition never reads it — see services/document.ts),
-- so moving it is not a workflow event and must not appear as one in the
-- lifecycle trail. This table is its own record.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS task_reassignments (
  id             integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      integer NOT NULL REFERENCES tenants(id),
  document_id    integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  stage_id       integer REFERENCES stages(id),
  from_user_id   integer REFERENCES users(id),
  to_user_id     integer NOT NULL REFERENCES users(id),
  reassigned_by  integer NOT NULL REFERENCES users(id),
  reason         text,
  reassigned_at  timestamptz NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_task_reassignments_doc ON task_reassignments(document_id);
