-- ---------------------------------------------------------------------------
-- 082 — Custom Report Builder (Roadmap #69)
--
-- "User-built reports: field selection, filters, grouping, sort. CSV/PDF
--  export. Save and share."
--
-- A saved report is a STORED QUERY DEFINITION, not stored results. The rows are
-- recomputed on every run, which is the only correct choice for a surface whose
-- output has to respect the RUNNING user's document visibility: a materialised
-- result set would be a snapshot taken with the AUTHOR's permissions, and
-- sharing it would hand every recipient whatever the author could see.
--
--
-- WHY `entity` IS A SMALL CLOSED SET, NOT A TABLE NAME
-- ---------------------------------------------------
-- `entity` is 'documents' or 'claims'. It is deliberately NOT "the table to
-- select from": services/reportBuilder.ts maps it through a hard-coded registry
-- to a FROM clause, a join list and a field allowlist that the module owns. A
-- row in this table can therefore never name a table the report builder was not
-- written for, which matters because the two entities have completely different
-- access rules — documents go through buildVisibilityPredicate, claims through
-- the brand DAC scope — and the runner has to pick the right one from this
-- column. A free-form table name would have no right answer.
--
-- The CHECK constraint is the second line of that defence. The first is the
-- registry lookup in the service, which fails closed on anything it does not
-- recognise; the constraint means a row that would fail the lookup cannot be
-- written in the first place.
--
--
-- fields / filters / sort ARE jsonb, AND ARE NOT TRUSTED
-- -----------------------------------------------------
-- They hold, respectively: an array of field KEYS, an array of
-- {field, op, value} objects, and an array of {field, direction} objects. Every
-- `field` in all three is validated against the per-entity allowlist on the way
-- IN (so a malformed report cannot be saved) and AGAIN on the way OUT, at run
-- time (so a row written by an older build, restored from a backup, or edited
-- directly in the database still cannot reach the SQL builder). Values are
-- always parameterised and never interpolated.
--
-- Validating twice is not belt-and-braces here: the tables this feature reads
-- are the whole content library, and the difference between the two checks is
-- the difference between trusting the API surface and trusting the database
-- contents.
--
--
-- is_shared
-- ---------
-- false (the default) = private to `created_by`. true = every user in the
-- tenant can SEE and RUN it; only the author (or a tenant admin) can edit or
-- delete it. Sharing a report shares the QUESTION, not the answer — each
-- recipient runs it under their own visibility, so two people running the same
-- shared report legitimately get different rows. That is the property that
-- makes sharing safe at all, and it is why "shared" does not imply "editable":
-- a report someone else can silently re-point at different fields is a report
-- you cannot trust the output of.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS saved_reports (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        text NOT NULL,
  created_by  integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  entity      text NOT NULL CHECK (entity IN ('documents', 'claims')),
  -- Array of field keys, in the order the columns should appear.
  fields      jsonb NOT NULL DEFAULT '[]',
  -- Array of { field, op, value }.
  filters     jsonb NOT NULL DEFAULT '[]',
  -- A single field key, or NULL for an ungrouped (row-level) report.
  group_by    text,
  -- Array of { field, direction }.
  sort        jsonb NOT NULL DEFAULT '[]',
  is_shared   boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT NOW()
);

-- The list query is "everything in this tenant that I own, plus everything in
-- this tenant that is shared" — both halves filter on tenant_id first.
CREATE INDEX IF NOT EXISTS idx_saved_reports_tenant
  ON saved_reports (tenant_id, created_by);

CREATE INDEX IF NOT EXISTS idx_saved_reports_shared
  ON saved_reports (tenant_id) WHERE is_shared;

-- One name per author per tenant. Two reports called "Q3 approvals" in one
-- person's list is a usability trap on a surface whose whole purpose is picking
-- the right saved question; different authors may reuse a name freely, since
-- the list shows who owns each one.
CREATE UNIQUE INDEX IF NOT EXISTS idx_saved_reports_unique_name
  ON saved_reports (tenant_id, created_by, name);
