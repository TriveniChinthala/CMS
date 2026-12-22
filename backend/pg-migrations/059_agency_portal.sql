-- ---------------------------------------------------------------------------
-- 059 — Agency Collaboration Portal (Innovation Feature 7)
--
-- Introduces a genuinely NEW trust boundary: an external, non-employee user who
-- must be structurally incapable of seeing anything beyond what is explicitly
-- assigned to their agency. Getting this wrong leaks one client's unreleased
-- promotional material to a different agency, or lets a contractor into
-- internal MLR review data.
--
-- -------------------------------------------------------------------------
-- WHY NOT users.designer_type = 'external'?
-- -------------------------------------------------------------------------
-- That column already exists and already means "external designer". It is
-- deliberately NOT reused here, because it solves a different problem:
--
--   * designer_type='external' refines the INTERNAL `designer` role. Such a
--     user is still an internal-app user: they log into the normal UI, see My
--     Tasks, and reach documents through stage ownership, authorship, asset
--     uploads or prior transitions (services/designer.ts,
--     externalDesignerCanAccess). Their access is DERIVED from workflow
--     participation — it grows implicitly as they act on documents.
--
--   * An agency user must have NO implicit access path at all. Their access is
--     EXPLICIT and revocable: exactly the documents with a live row in
--     agency_assignments for their agency, and nothing else, ever. There is no
--     "they uploaded an asset once so they can still see it" branch.
--
-- Bolting agency access onto designer_type would mean every existing
-- externalDesignerCanAccess branch silently became an agency access path too.
-- They coexist instead: a user is an agency user iff they hold the
-- `agency_external` role AND have an agency_users row. designer_type is
-- untouched and continues to mean what it always meant.
--
-- -------------------------------------------------------------------------
-- The agency_external role
-- -------------------------------------------------------------------------
-- Seeded here so every tenant has it, and deliberately given NO
-- stage_permissions and NO stages.owner_role_id anywhere. canTransition() in
-- services/document.ts authorises on (A) transition.required_role_id, (B)
-- fromStage.owner_role_id, or (C) a stage_permissions grant — so a role that
-- appears in none of those three can never satisfy it, by construction rather
-- than by a check someone has to remember to write. That invariant is asserted
-- in tests/agencyPortal.test.ts.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS agency_accounts (
  id                    integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id             integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name                  text    NOT NULL,
  agency_code           text    NOT NULL,
  primary_contact_name  text,
  primary_contact_email text,
  is_active             boolean NOT NULL DEFAULT true,
  -- Brand ids this agency may ever be assigned work for. A second, coarser
  -- gate on top of per-document assignment: assigning a document outside these
  -- brands is refused, so a mis-click cannot hand over the wrong portfolio.
  brands_authorized     jsonb   NOT NULL DEFAULT '[]'::jsonb,
  created_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, agency_code)
);

CREATE TABLE IF NOT EXISTS agency_users (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agency_id   integer NOT NULL REFERENCES agency_accounts(id) ON DELETE CASCADE,
  user_id     integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- contributor | lead
  agency_role text    NOT NULL DEFAULT 'contributor',
  created_at  timestamptz NOT NULL DEFAULT now(),
  -- UNIQUE on user_id, not (agency_id, user_id): one person belongs to exactly
  -- ONE agency. Allowing a user to sit in two agencies would make "which
  -- agency is this request acting as?" ambiguous, and ambiguity in a
  -- cross-tenant-style boundary is how leaks happen.
  UNIQUE (user_id)
);

CREATE INDEX IF NOT EXISTS idx_agency_users_agency ON agency_users(agency_id);

CREATE TABLE IF NOT EXISTS agency_assignments (
  id                integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id         integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agency_id         integer NOT NULL REFERENCES agency_accounts(id) ON DELETE CASCADE,
  document_id       integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  brief_summary     text,
  assigned_at       timestamptz NOT NULL DEFAULT now(),
  assigned_by       integer NOT NULL REFERENCES users(id),
  due_date          date,
  -- assigned | in_progress | submitted | revision_requested | approved | cancelled
  status            text NOT NULL DEFAULT 'assigned',
  submission_count  integer NOT NULL DEFAULT 0,
  last_submitted_at timestamptz,
  feedback_summary  text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  -- One live assignment per (agency, document). Re-assigning the same document
  -- to the same agency updates the existing row rather than creating a second
  -- access grant that a revocation might miss.
  UNIQUE (agency_id, document_id)
);

CREATE INDEX IF NOT EXISTS idx_agency_assignments_agency ON agency_assignments(agency_id, status);
CREATE INDEX IF NOT EXISTS idx_agency_assignments_doc ON agency_assignments(document_id);

CREATE TABLE IF NOT EXISTS agency_performance (
  id                       integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id                integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agency_id                integer NOT NULL REFERENCES agency_accounts(id) ON DELETE CASCADE,
  period_start             date NOT NULL,
  period_end               date NOT NULL,
  assignments_total        integer NOT NULL DEFAULT 0,
  assignments_completed    integer NOT NULL DEFAULT 0,
  on_time_rate             real,
  avg_revision_rounds      real,
  first_pass_approval_rate real,
  avg_turnaround_days      real,
  computed_at              timestamptz NOT NULL DEFAULT now(),
  UNIQUE (agency_id, period_start, period_end)
);

CREATE INDEX IF NOT EXISTS idx_agency_performance_tenant
  ON agency_performance(tenant_id, period_start DESC);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agency_users_role_check') THEN
    ALTER TABLE agency_users ADD CONSTRAINT agency_users_role_check
      CHECK (agency_role IN ('contributor', 'lead'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agency_assignments_status_check') THEN
    ALTER TABLE agency_assignments ADD CONSTRAINT agency_assignments_status_check
      CHECK (status IN ('assigned', 'in_progress', 'submitted', 'revision_requested',
                        'approved', 'cancelled'));
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- The agency_external role.
--
-- is_system = 1 so the tenant-admin Roles page cannot casually delete it, and
-- so an administrator is discouraged from hand-editing a role whose whole
-- security value rests on it holding NO workflow grants.
--
-- No stage_permissions rows and no stages.owner_role_id are created for it
-- here, and none must ever be — see the header note on canTransition().
-- ---------------------------------------------------------------------------
-- `roles` has no UNIQUE (tenant_id, slug) constraint, so ON CONFLICT has no
-- target to key on and would not dedupe. NOT EXISTS makes this idempotent
-- whether it runs once or is replayed by ensureAgencyRole() at boot.
INSERT INTO roles (tenant_id, name, slug, description, is_system)
SELECT t.id, 'Agency (External)', 'agency_external',
       'External agency collaborator. Can only reach documents explicitly assigned to their agency, through the agency portal. Must never be granted stage permissions or stage ownership.',
       1
FROM tenants t
WHERE NOT EXISTS (
  SELECT 1 FROM roles r WHERE r.tenant_id = t.id AND r.slug = 'agency_external'
);
