-- ---------------------------------------------------------------------------
-- 080 — Material ID configuration (Roadmap #71)
--
-- "Configurable Material ID separate from document number and approval code.
--  Auto-generation rules."
--
-- THREE IDENTIFIERS, NOT ONE RENAMED TWICE
-- ----------------------------------------
-- This system already mints two identifiers for a document, and the Material
-- ID is explicitly a THIRD. Spelling out the difference because conflating any
-- two of them is the obvious mistake here:
--
--   1. documents.document_number — the INTERNAL record locator. Minted at
--      creation by services/document.ts's nextDocumentNumber() from a fixed,
--      non-configurable shape: object_types.id_prefix + '-' + year + '-' +
--      a 4-digit counter off object_types.sequence_counter. Every document
--      has one, always, from the moment it exists. It is how this application
--      refers to the record.
--
--   2. approval_codes.code — the APPROVAL artefact. Issued by
--      services/approvalCode.ts only when a document reaches a stage with
--      stages.issues_approval_code = 1, from a tenant-configured
--      approval_code_templates.template_string. A document that is never
--      approved never gets one, and a re-approval supersedes the previous
--      code rather than reusing it. It is the evidence that MLR signed off.
--
--   3. documents.material_id — THIS. The identifier that goes ON THE PIECE and
--      is quoted outside this system: on the artwork, in the agency's job bag,
--      in the CRM record the sales rep sees, on the printer's purchase order.
--      Its format is the tenant's own house convention and has nothing to do
--      with either of the other two — it typically encodes brand, country and
--      year in a shape the commercial organisation already uses, and it is
--      needed while the piece is still in DRAFT (the agency has to put it on
--      the artwork long before anyone approves anything), which on its own
--      rules out reusing the approval code.
--
-- Nullable, with no default and no backfill: a tenant that does not configure
-- a template has no Material IDs, and every existing document in every tenant
-- keeps a NULL here on deploy. Nothing reads it unless it is set.
--
--
-- WHY THIS TABLE IS A COPY OF approval_code_templates
-- ---------------------------------------------------
-- Same five load-bearing columns, same UNIQUE key, same is_default semantics.
-- That is deliberate, not laziness: this is the identical CONFIGURATION
-- problem — "a tenant-defined format string, scoped to an object type, with an
-- auto-incrementing sequence" — applied to a different field. Mirroring the
-- shape means services/materialId.ts can reuse approvalCode.ts's
-- interpretTemplate() UNCHANGED (there is exactly one template interpreter in
-- this codebase, and adding a second would guarantee the two drifted), and
-- means the admin route, the admin screen and the tenant's mental model are
-- the ones they already have for approval codes.
--
-- It is a separate TABLE rather than a `kind` column on approval_code_templates
-- because the two are consumed at different times by different code with
-- different lifecycle rules — approval_code_templates.triggering_stage_id and
-- the whole approval_codes issuance/supersession machinery are meaningless for
-- a Material ID, and a shared table would have carried them anyway and left
-- every consumer filtering on a discriminator.
--
--
-- WHY NO UNIQUE CONSTRAINT ON material_id
-- ---------------------------------------
-- approval_codes carries UNIQUE(tenant_id, code), and generateAndPersistCode
-- needs a per-scope max-sequence scan plus a 10,000-attempt retry loop to
-- satisfy it. That machinery is not reproduced here, and neither is the
-- constraint that forces it.
--
-- The uniqueness mechanism is the atomic counter: the {SEQ} token is REQUIRED
-- by the admin route (routes/admin/material-id-templates.ts rejects a template
-- without one), and sequence_counter is incremented by the same single
-- UPDATE ... RETURNING that nextDocumentNumber uses, so two concurrent
-- creations cannot read the same number. A UNIQUE constraint on top of that
-- would buy nothing in the normal case and would, in the abnormal case, turn a
-- tenant's configuration mistake into a failure of document CREATION — the
-- worst possible place to surface it, and one that would block an author who
-- cannot fix the cause. The validation belongs where the admin can act on it.
--
-- A plain index is added instead, because looking a document up BY its
-- Material ID (from the CRM, from the agency, from a printer's query) is the
-- whole reason the column exists.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS material_id_templates (
  id               integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        integer NOT NULL REFERENCES tenants(id),
  object_type_id   integer NOT NULL REFERENCES object_types(id) ON DELETE CASCADE,
  name             text NOT NULL,
  template_string  text NOT NULL,
  is_default       integer NOT NULL DEFAULT 0,
  sequence_counter integer NOT NULL DEFAULT 0,
  created_at       text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE (tenant_id, object_type_id, name)
);

CREATE INDEX IF NOT EXISTS idx_material_id_templates_object_type
  ON material_id_templates (tenant_id, object_type_id);

-- At most ONE default per object type. approval_code_templates enforces this
-- procedurally (services/approvalCode.ts's setDefaultTemplate clears the other
-- rows in a transaction) and has no constraint backing it; this table gets the
-- partial unique index as well, so the invariant the generator RELIES ON — "a
-- lookup for this object type's default returns at most one row" — is held by
-- the database rather than only by the code path that happens to write it.
CREATE UNIQUE INDEX IF NOT EXISTS idx_material_id_templates_one_default
  ON material_id_templates (tenant_id, object_type_id)
  WHERE is_default = 1;

ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS material_id text;

CREATE INDEX IF NOT EXISTS idx_documents_material_id
  ON documents (tenant_id, material_id)
  WHERE material_id IS NOT NULL;
