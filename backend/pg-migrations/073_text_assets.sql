-- ---------------------------------------------------------------------------
-- 073 — Reusable Text Assets (Roadmap #27)
--
-- "Pre-approved text snippets (headlines, copy blocks). Library with
--  lifecycle. Usage tracking."
--
-- A second approvable library alongside claims, for the copy that is NOT a
-- claim: headlines, standing copy blocks, calls to action, boilerplate. These
-- go through review once and are then reusable, which is the same economics
-- the Claims Library already provides for factual assertions.
--
-- Deliberately a separate table from `claims` rather than a claim_type, and
-- the distinction is substantive rather than taxonomic: a claim is a factual
-- assertion about a medicine and therefore needs substantiation — the whole
-- claims apparatus (claim_pi_sections, claim_pairings, Fair Balance,
-- claim_references) exists to bind an assertion to its evidence. A headline
-- has no PI section to point at and no safety claim to pair with. Forcing one
-- into `claims` would mean either making all of that machinery optional —
-- weakening it for the rows that genuinely need it — or demanding
-- substantiation for a piece of copy that makes no claim at all.
-- ---------------------------------------------------------------------------


-- ---------------------------------------------------------------------------
-- The library
-- ---------------------------------------------------------------------------
-- The lifecycle column set mirrors `claims` exactly — same status vocabulary,
-- same approved_*/withdrawn_* columns — so a reviewer sees the same states
-- under the same names in both libraries, and so routes/admin/text-assets.ts
-- can mirror routes/admin/claims.ts's route shape rather than inventing a
-- second convention for the same act.
CREATE TABLE IF NOT EXISTS text_assets (
  id               integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name             text    NOT NULL,
  -- headline | copy_block | cta | boilerplate. Kept as a CHECK rather than a
  -- reference table: unlike brands or indications this is a fixed, small
  -- vocabulary the application already knows, and a lookup table would add a
  -- join and an admin screen to maintain four values.
  asset_type       text    NOT NULL,
  content          text    NOT NULL,

  approval_status  text    NOT NULL DEFAULT 'draft',
  approved_at      timestamptz,
  approved_by      integer REFERENCES users(id) ON DELETE SET NULL,
  withdrawn_at     timestamptz,
  withdrawn_by     integer REFERENCES users(id) ON DELETE SET NULL,
  withdrawn_reason text,

  -- Optional scoping, both nullable, both meaning "not scoped" rather than
  -- "missing": plenty of boilerplate is genuinely brand-agnostic.
  brand_id         integer REFERENCES brands(id),
  molecule_id      integer REFERENCES molecules(id),

  created_by       integer NOT NULL REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT NOW(),
  updated_at       timestamptz NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, name)
);

CREATE INDEX IF NOT EXISTS idx_text_assets_tenant_status
  ON text_assets(tenant_id, approval_status, asset_type);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'text_assets_status_check') THEN
    ALTER TABLE text_assets ADD CONSTRAINT text_assets_status_check
      CHECK (approval_status IN ('draft', 'under_review', 'approved', 'withdrawn'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'text_assets_type_check') THEN
    ALTER TABLE text_assets ADD CONSTRAINT text_assets_type_check
      CHECK (asset_type IN ('headline', 'copy_block', 'cta', 'boilerplate'));
  END IF;
END $$;


-- ---------------------------------------------------------------------------
-- Usage tracking
-- ---------------------------------------------------------------------------
-- APPEND-ONLY EVENT LOG. One row per actual insertion of a text asset into a
-- document. Explicitly NOT a usage_count column on text_assets.
--
-- A counter drifts the moment anything goes wrong — a failed transaction, a
-- document deleted, a snippet removed from a layout — and once it has drifted
-- there is no way to find out what the true number was. A row per use can
-- always be recounted, and can answer questions a counter cannot: which
-- documents, by whom, when, and into which zone.
--
-- DELIBERATE DIVERGENCE from asset_usage (044_dam_core.sql), which is the
-- nearest existing analogue and is idempotent — one live row per (asset,
-- document), reactivated rather than duplicated. That is right for a DAM
-- asset, where the question is "is this image currently in this document".
-- It is wrong here. The same headline can legitimately appear more than once
-- in one document (two variants of a layout, a repeated CTA), and the business
-- question this table exists to answer is "how much of our output is assembled
-- from pre-approved copy", which is a count of USES, not of documents. Callers
-- wanting the narrower number take COUNT(DISTINCT document_id); the reverse —
-- recovering a use count from a deduplicated table — is impossible.
--
-- No ON DELETE CASCADE from text_assets: a withdrawn or superseded snippet
-- must not take the record of where it was used with it. Deleting a text asset
-- outright is therefore blocked while usages exist, the same 409 the PI
-- document DELETE handler already returns for pi_document_in_use.
CREATE TABLE IF NOT EXISTS text_asset_usages (
  id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  text_asset_id integer NOT NULL REFERENCES text_assets(id),
  document_id   integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  -- Which design zone / field it went into ("headline", "body_text", ...).
  -- Free text, mirroring asset_usage.usage_type.
  usage_context text,
  used_by       integer NOT NULL REFERENCES users(id),
  used_at       timestamptz NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_text_asset_usages_asset
  ON text_asset_usages(text_asset_id, used_at DESC);
CREATE INDEX IF NOT EXISTS idx_text_asset_usages_document
  ON text_asset_usages(document_id);
CREATE INDEX IF NOT EXISTS idx_text_asset_usages_tenant
  ON text_asset_usages(tenant_id, used_at DESC);
