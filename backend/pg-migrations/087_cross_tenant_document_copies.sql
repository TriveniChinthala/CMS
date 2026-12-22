-- ---------------------------------------------------------------------------
-- 087 — Cross-tenant document copy (Roadmap #100)
--
-- "Copy documents between tenants with metadata mapping."
--
-- This is the ONE operation in this codebase that deliberately crosses the
-- tenant boundary, so the table that records it is deliberately NOT
-- tenant-scoped and is deliberately NOT registered in TENANT_SCOPED_TABLES in
-- db/pg/tenantDb.ts.
--
--
-- WHY NOT content_reuse_metrics
-- -----------------------------
-- 057_content_reuse.sql's content_reuse_metrics is where the same-tenant Copy
-- with Reason feature (#21, services/documentCopy.ts) records source -> copy,
-- and reusing it here was the first thing considered. It cannot work: that
-- table carries a single tenant_id, and a cross-tenant copy has TWO. Writing
-- the pair under either tenant's id would make the row a lie for one of them,
-- and would put a foreign document id inside a tenant-scoped table where every
-- reader assumes ids resolve locally — exactly the class of bug the wrapper
-- exists to prevent. It would also corrupt the one number that table exists to
-- produce ("what share of OUR output is derived"), by counting material that
-- was authored in another company's library.
--
-- So this is a platform-level log, alongside tenants / super_admins, written
-- and read through the raw Db by the super-admin route only.
--
--
-- WHY THE MAPPING IS STORED
-- -------------------------
-- mapping_json is not debug output. The whole premise of this feature is that
-- foreign keys do NOT survive a tenant hop — the target tenant has its own
-- brands, molecules, object types and content taxonomy rows — so the caller
-- must state, explicitly, which target entity each source entity becomes.
-- Storing that statement is what makes the copy auditable after the fact: a
-- year later the only way to answer "why is this document filed under that
-- brand" is the mapping the operator supplied at the time. Recomputing it is
-- impossible, because both tenants' reference data will have moved on.
--
-- It is also the reason there is no name-matching fallback anywhere in
-- services/crossTenantCopy.ts. Two tenants having a brand called "Alpha" is not
-- evidence that they are the same product, and silently guessing would file
-- one company's approved material against another company's trade name.
--
--
-- NO FOREIGN KEY ON THE DOCUMENT IDS
-- ----------------------------------
-- source_document_id / target_document_id are plain integers with no REFERENCES
-- clause, unlike every other document reference in this schema. A real FK would
-- need to point at `documents`, and this row's two ids live in two different
-- tenants' slices of that table; an ON DELETE CASCADE from either side would
-- delete the platform's record of a cross-boundary operation because somebody
-- tidied up a draft. The tenant FKs below DO cascade — if a whole tenant is
-- deleted there is no operation left to describe.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS cross_tenant_document_copies (
  id                  integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_tenant_id    integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  source_document_id  integer NOT NULL,
  target_tenant_id    integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  target_document_id  integer NOT NULL,
  -- The document number as it reads in each tenant, denormalised on purpose:
  -- the log must stay readable after either document is deleted, and without
  -- FKs there is nothing to join to.
  source_document_number text,
  target_document_number text,
  -- The explicit mapping the operator supplied, exactly as validated. See the
  -- header: this is the audit record, not a cache.
  mapping_json        jsonb NOT NULL DEFAULT '{}',
  -- Field slugs present on the source that the TARGET object type does not
  -- define, and which were therefore not carried over. Recorded rather than
  -- silently dropped so the operator can see what did not make the trip.
  dropped_fields      jsonb NOT NULL DEFAULT '[]',
  -- super_admins(id). Not a FK for the same reason the document ids are not:
  -- removing an administrator must not erase what they did.
  performed_by        integer NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT NOW()
);

-- The platform history screen: "what has been copied, most recent first".
CREATE INDEX IF NOT EXISTS idx_cross_tenant_copies_created
  ON cross_tenant_document_copies (created_at DESC, id DESC);

-- "Where did this document come from" / "what was copied out of this tenant".
CREATE INDEX IF NOT EXISTS idx_cross_tenant_copies_source
  ON cross_tenant_document_copies (source_tenant_id, source_document_id);
CREATE INDEX IF NOT EXISTS idx_cross_tenant_copies_target
  ON cross_tenant_document_copies (target_tenant_id, target_document_id);
