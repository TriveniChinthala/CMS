-- ---------------------------------------------------------------------------
-- 093 — document_claims.linked_via: HOW a claim came to be on a document
--
-- Closes a real hole rather than adding a feature. Migration 089 gave this
-- system `claim_block` modules — a module that CARRIES an approved claim — and
-- services/modularContent.ts assembles them into documents. But assembly wrote
-- only `document_modules`. It never wrote `document_claims`.
--
-- services/fairBalance.ts reads `document_claims` and nothing else. So did the
-- claim-scan matcher. Which meant a document assembled ENTIRELY from
-- `claim_block` modules carried efficacy claims that Fair Balance could not
-- see, and sailed through the validator that exists to stop exactly that
-- document. PhRMA Code §6 / 21 CFR 202.1(e) enforcement was bypassable by
-- choosing the newer authoring surface. That is the most serious thing modular
-- content could have done, and it is what this column exists to fix.
--
--
-- WHY A COLUMN AND NOT A SECOND TABLE
-- -----------------------------------
-- The fix requires assembly to maintain `document_claims` rows. Maintaining
-- them means being able to REMOVE them when a module leaves the composition —
-- and that is only safe if the system can tell a row it created from a row a
-- human created. Without that distinction, reconciling the composition would
-- delete a claim a brand manager linked by hand in the claims tab, because it
-- happened not to be carried by any module. A `document_claims_module_links`
-- side table could record the same fact, but every consumer of
-- `document_claims` would then need a join to know whether a row is theirs to
-- touch, and the ones that forgot would be the dangerous ones.
--
-- Two values today:
--   'manual' — a person linked this claim (routes/documents.ts's claims tab,
--              the suggestion accepter, the brief generator, fixtures). The
--              reconciler NEVER touches one of these.
--   'module' — services/modularContent.ts created it because a `claim_block`
--              module in the current composition names this claim. The
--              reconciler owns these rows completely.
--
--
-- WHY 'manual' WINS WHEN BOTH ARE TRUE
-- ------------------------------------
-- The unique constraint document_claims_document_id_claim_id_key means one
-- claim gets one row per document, so a claim that is BOTH hand-linked and
-- module-carried has a single row, and it stays 'manual'. Removing the module
-- then leaves the row alone, which is correct: the human's link is an
-- independent act that the module never had authority to revoke. The reverse
-- rule — letting assembly downgrade a manual row to 'module' so it could later
-- delete it — would mean a librarian reordering an email could silently
-- unlink a claim a reviewer put there on purpose.
--
--
-- BACKFILL
-- --------
-- NOT NULL DEFAULT 'manual' backfills every existing row in this one
-- statement, which is the same reasoning migration 086 spells out for
-- users.ui_language. That is also the CORRECT value for them: every row that
-- predates this migration was written by a human-driven path, because assembly
-- was not writing here at all. No row in the table today is module-derived, so
-- there is nothing to classify and no retroactive UPDATE to get wrong.
-- ---------------------------------------------------------------------------

ALTER TABLE document_claims
  ADD COLUMN IF NOT EXISTS linked_via text NOT NULL DEFAULT 'manual';

-- Guarded separately: ADD COLUMN IF NOT EXISTS is a no-op on a re-run, but
-- Postgres has no IF NOT EXISTS for ADD CONSTRAINT. Same shape as 086's.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'document_claims_linked_via_check'
  ) THEN
    ALTER TABLE document_claims
      ADD CONSTRAINT document_claims_linked_via_check
      CHECK (linked_via IN ('manual', 'module'));
  END IF;
END $$;

-- The reconciler's own read: "the module-linked rows for this document".
-- It runs on every assembly, which is every add, remove and reorder.
CREATE INDEX IF NOT EXISTS idx_document_claims_linked_via
  ON document_claims (tenant_id, document_id, linked_via);
