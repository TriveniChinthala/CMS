-- ---------------------------------------------------------------------------
-- 065 — Document binders / folders (Roadmap #15)
--
-- A binder is a NAMED, NESTABLE container that documents can be filed into.
--
-- MANY-TO-MANY, deliberately. The obvious-looking alternative — a
-- `binder_id` column on `documents` — was rejected: a promotional deck
-- legitimately belongs in "Q3 Launch", in "Glycomet — all markets" and in
-- "2026 audit pack" at the same time, and a single parent column forces a
-- choice that does not exist in the business. It would also mean touching the
-- `documents` table itself, which is read by ~every query in this codebase and
-- carries the tsvector trigger, the visibility predicate and the SLA/priority
-- columns. A join table adds a feature without putting any of that at risk.
--
-- NESTING is a self-reference on parent_binder_id. Cycle prevention (a binder
-- can never become its own ancestor) is NOT expressible as a Postgres
-- constraint on a single row, so it is enforced in services/documentBinder.ts
-- by walking the ancestor chain before any move — see moveBinder there, and
-- tests/documentBinders.test.ts which exercises self-parent, direct swap and a
-- deep-chain cycle.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS document_binders (
  id               integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name             text    NOT NULL,
  -- ON DELETE CASCADE exists so tenant teardown (and the test suite's
  -- TRUNCATE ... CASCADE) can complete. It is NOT the product rule for
  -- deleting a binder: deleteBinder() REFUSES to delete a binder that still
  -- has sub-binders or member documents. See the comment on that function for
  -- why refusing beats cascading in an MLR library.
  parent_binder_id integer REFERENCES document_binders(id) ON DELETE CASCADE,
  created_by       integer NOT NULL REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT NOW()
);

-- Tree navigation always asks "the children of X within this tenant", and the
-- root listing asks for parent_binder_id IS NULL, which this index also serves.
CREATE INDEX IF NOT EXISTS idx_document_binders_parent
  ON document_binders(tenant_id, parent_binder_id);

-- Two sibling binders with the same name are indistinguishable in a tree, so
-- names are unique among siblings rather than tenant-wide: "Approved" may
-- legitimately exist under both "2025" and "2026".
--
-- Two indexes rather than one because NULL is not equal to NULL in a unique
-- index, so a single index over (tenant_id, parent_binder_id, name) would not
-- constrain root-level binders at all.
CREATE UNIQUE INDEX IF NOT EXISTS idx_document_binders_unique_child_name
  ON document_binders(tenant_id, parent_binder_id, name)
  WHERE parent_binder_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_document_binders_unique_root_name
  ON document_binders(tenant_id, name)
  WHERE parent_binder_id IS NULL;

-- ---------------------------------------------------------------------------
-- Membership join table.
--
-- Carries its own tenant_id (unlike reviewer_team_members / asset_collection_items,
-- which are scoped only through their parent row) so it can be registered in
-- TENANT_SCOPED_TABLES and get the same automatic tenant predicate every other
-- tenant table gets. A membership row names a DOCUMENT — the most
-- tenant-sensitive object in this schema — so it is worth the extra column to
-- have the wrapper fail closed on it rather than relying on every future query
-- remembering to join through document_binders.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS document_binder_members (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  binder_id   integer NOT NULL REFERENCES document_binders(id) ON DELETE CASCADE,
  document_id integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  added_by    integer NOT NULL REFERENCES users(id),
  added_at    timestamptz NOT NULL DEFAULT NOW(),
  -- Filing the same document into the same binder twice is a no-op, not a
  -- second row: the UNIQUE index makes that true at the storage layer, and
  -- addDocumentToBinder relies on it rather than a read-then-write race.
  UNIQUE (binder_id, document_id)
);

-- "What is in this binder" (tree navigation) …
CREATE INDEX IF NOT EXISTS idx_document_binder_members_binder
  ON document_binder_members(tenant_id, binder_id);

-- … and "which binders is this document filed in" (the document detail panel).
CREATE INDEX IF NOT EXISTS idx_document_binder_members_document
  ON document_binder_members(tenant_id, document_id);
