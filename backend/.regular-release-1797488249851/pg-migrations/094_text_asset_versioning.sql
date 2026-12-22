-- ---------------------------------------------------------------------------
-- 094 — Module versioning
--
-- A module is approved copy that many documents are assembled from. The
-- question this answers is the one that follows immediately: what happens when
-- the copy needs to change?
--
-- Editing in place is already refused — services/textAssets.ts's
-- updateTextAsset returns a conflict for anything past 'under_review', because
-- "editing approved copy in place would silently change what was approved
-- everywhere it has already been used". That refusal is correct and stays. But
-- it left authors with only one move: withdraw the module and create a new one
-- under a new name, which severs every thread between the two. The library
-- then shows "Alpha Efficacy Headline" and "Alpha Efficacy Headline v2" as
-- unrelated rows, and nothing can answer "what did this used to say?".
--
-- A VERSION IS A NEW ROW, NOT A MUTATION
-- --------------------------------------
-- Each version is its own text_assets row with its own id, its own lifecycle
-- and its own approvals. That is what makes the whole thing safe: a
-- document_modules row points at a SPECIFIC version id, so minting version 2
-- changes nothing about any document already assembled from version 1. An
-- assembled document does not silently change — which is the same principle
-- 089 established for withdrawal (flag, never rewrite) applied to revision.
--
-- Moving a document onto a new version is therefore a deliberate, separate act
-- (`pushToAssemblies`), performed by a person who has seen how many documents
-- it affects.
--
--
-- root_asset_id: NULL MEANS "I AM THE ROOT", AND THIS DIVERGES FROM `assets`
-- -------------------------------------------------------------------------
-- Read this before assuming the two match, because they do not, and the
-- difference is deliberate.
--
-- `assets.root_asset_id` (001_baseline.sql) is SELF-REFERENTIAL for v1:
-- routes/assets.ts sets root_asset_id = own id in an UPDATE immediately after
-- the INSERT, specifically because its latest-per-family list query groups by
-- root_asset_id and a NULL would drop the row out of it.
--
-- text_assets takes the other convention — a root row has root_asset_id NULL —
-- for two reasons that do not apply to `assets`:
--
--   1. NO BACKFILL AND NO FIXUP. Every text_assets row that exists today is a
--      version 1, and under this convention they already are one, correctly,
--      with no UPDATE over the table and no change whatsoever to
--      createTextAsset. The self-referential convention would require both —
--      and the post-INSERT fixup is a window in which a row exists that is
--      invisible to the family query, which is exactly the bug routes/
--      assets.ts's comment is warning about rather than endorsing.
--
--   2. THERE IS NO LATEST-PER-FAMILY LIST HERE. The module library lists every
--      version as its own row (they have distinct lifecycles and distinct
--      assemblies), so nothing groups by root_asset_id in the way that forced
--      the `assets` decision.
--
-- The resolution expression is identical either way — `root_asset_id ?? id` —
-- and routes/assets.ts line 809 already writes exactly that, so a reader who
-- knows one table's convention is not misled when reading the other's code.
-- Version history therefore selects `WHERE id = <root> OR root_asset_id =
-- <root>`, which is correct under this convention and would also be correct
-- under the other.
--
--
-- superseded_by_id
-- ----------------
-- The forward pointer, set on the OLD row when a new version is minted. It is
-- what lets assembly validation warn "this document carries version 1 of a
-- module that now has a version 2" without walking the whole family on every
-- check. NULL means "this is the current tip of its line".
--
-- Both columns are plain nullable FKs to text_assets(id) with no ON DELETE:
-- deleting a used text asset is already refused outright, and a version that
-- has been superseded has by definition been used or reviewed.
-- ---------------------------------------------------------------------------

ALTER TABLE text_assets
  ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;

-- NULL = this row is the root (version 1) of its family. See the header.
ALTER TABLE text_assets
  ADD COLUMN IF NOT EXISTS root_asset_id integer REFERENCES text_assets(id);

-- Set on the OLD row when a newer version is minted. NULL = current tip.
ALTER TABLE text_assets
  ADD COLUMN IF NOT EXISTS superseded_by_id integer REFERENCES text_assets(id);

-- Why THIS version exists, in the author's words. Free text and nullable: it is
-- a note to the next reviewer, not a controlled field.
ALTER TABLE text_assets
  ADD COLUMN IF NOT EXISTS version_notes text;

-- A version number below 1 is not a version. Guarded separately because
-- Postgres has no IF NOT EXISTS for ADD CONSTRAINT (same shape as 086's).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'text_assets_version_check'
  ) THEN
    ALTER TABLE text_assets
      ADD CONSTRAINT text_assets_version_check CHECK (version >= 1);
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- The name constraint has to widen, or versioning cannot exist at all
-- ---------------------------------------------------------------------------
-- 073 made (tenant_id, name) unique, which was right when a name identified a
-- module. Under versioning a name identifies a FAMILY: "Alpha Efficacy
-- Headline" v1 and v2 are the same module at two points in time and must share
-- the name, or the library is back to showing "... v2" as an unrelated row,
-- which is the exact problem this migration exists to remove.
--
-- (tenant_id, name, version) keeps everything the original constraint was
-- protecting — two DIFFERENT modules still cannot share a name, because a
-- second family would collide at version 1 — while letting one family hold as
-- many versions as it needs. The service-side clash checks in
-- services/textAssets.ts are narrowed to match: a rename now looks for a
-- different FAMILY holding the name, not merely a different row.
--
-- Drop-then-add inside DO $$, the same shape 089 used to widen
-- text_assets_type_check, because Postgres has no IF NOT EXISTS for either half.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'text_assets_tenant_id_name_key'
  ) THEN
    ALTER TABLE text_assets DROP CONSTRAINT text_assets_tenant_id_name_key;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'text_assets_tenant_name_version_key'
  ) THEN
    ALTER TABLE text_assets
      ADD CONSTRAINT text_assets_tenant_name_version_key
      UNIQUE (tenant_id, name, version);
  END IF;
END $$;

-- The version-history read: every row in one family, in order.
CREATE INDEX IF NOT EXISTS idx_text_assets_root
  ON text_assets (tenant_id, root_asset_id, version);

-- Assembly validation's "is this module superseded?" check, which runs over
-- every module of a document on every validate.
CREATE INDEX IF NOT EXISTS idx_text_assets_superseded
  ON text_assets (tenant_id, superseded_by_id);
