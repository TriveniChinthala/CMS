-- ---------------------------------------------------------------------------
-- 072 — Automated Claims Linking (Roadmap #26)
--
-- "Scan document text, match against approved claims. Suggestion UI.
--  Auto-accept on exact match."
--
-- WHAT ALREADY EXISTED, because it materially shapes this migration:
-- POST /api/documents/:id/auto-claim-scan (routes/documents.ts) already
-- extracted a document's PDF text and matched it against every APPROVED claim
-- in brand scope, returning per-(claim, asset, page) suggestions with anchor
-- geometry. The deterministic matcher behind it (services/claimScan.ts) is
-- reused verbatim; this migration adds nothing to the matching itself.
--
-- What that endpoint could NOT do, and what this table is for:
--
--   1. It was STATELESS. Every call recomputed everything, so a suggestion a
--      reviewer had already looked at and rejected came back identical on the
--      next scan, forever. In a review context that is not a cosmetic
--      annoyance — it trains people to skim past the list.
--
--   2. It could never AUTO-ACCEPT, by explicit design ("never auto-apply" in
--      its header). Auto-accepting needs a durable record of WHY a link was
--      created without a human deciding: which asset, which page, what
--      confidence, and against which exact text. document_claims has nowhere
--      to put any of that, and widening it would put scan provenance on every
--      hand-made link too.
--
-- Modelled on content_reuse_suggestions (057), which solves the same
-- recompute-but-remember problem for Smart Content Reuse, down to the status
-- vocabulary and the UNIQUE key. Deliberately the same shape: the accept /
-- dismiss interaction is the one reviewers already know.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS document_claim_suggestions (
  id              integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  document_id     integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  claim_id        integer NOT NULL REFERENCES claims(id) ON DELETE CASCADE,

  -- Evidence for the suggestion: where the best match was found.
  --
  -- The suggestion is "link this CLAIM to this DOCUMENT", not "link it on page
  -- 3" — document_claims has no page column and a claim legitimately appears
  -- several times in one piece. So the UNIQUE key below is (document, claim)
  -- and these columns hold the STRONGEST match found anywhere in the document,
  -- which is the evidence a reviewer needs to judge the suggestion. The
  -- existing auto-claim-scan endpoint still returns the full per-page list for
  -- anchor placement; that is a different job and is not stored here.
  asset_id        integer REFERENCES assets(id) ON DELETE SET NULL,
  page            integer,
  confidence      real    NOT NULL,
  matched_snippet text,

  -- Which text actually matched. NULL means the claim's own claim_text; a
  -- value means one of its claim_text_variations rows (migration 071) matched
  -- more strongly than the base wording. Worth storing because "we linked this
  -- because the document paraphrases it this way" is a materially different
  -- statement from "the document quotes it verbatim", and a reviewer auditing
  -- an auto-accepted link needs to be able to tell them apart.
  matched_variation_id integer REFERENCES claim_text_variations(id) ON DELETE SET NULL,

  -- suggested | accepted | dismissed — same vocabulary as
  -- content_reuse_suggestions.status.
  status          text    NOT NULL DEFAULT 'suggested',

  -- TRUE when the system created the document_claims link itself because the
  -- match was at or above the auto-accept threshold, with no human action.
  -- Separate from status='accepted' on purpose: both end with a link, but only
  -- one of them had a person behind it, and in a regulated system that
  -- distinction has to survive in the record rather than being inferred from a
  -- timestamp. See AUTO_ACCEPT_MIN_CONFIDENCE in services/claimSuggestions.ts
  -- for how the threshold was chosen.
  auto_accepted   boolean NOT NULL DEFAULT false,

  accepted_at     timestamptz,
  accepted_by     integer REFERENCES users(id) ON DELETE SET NULL,
  dismissed_at    timestamptz,
  dismissed_by    integer REFERENCES users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT NOW(),

  -- One live suggestion per (document, claim). A rescan updates the evidence
  -- in place rather than stacking duplicates — and, critically, must NOT
  -- resurrect a row a human already dismissed. That rule lives in
  -- services/claimSuggestions.ts's upsert, which only refreshes rows still in
  -- 'suggested'.
  UNIQUE (document_id, claim_id)
);

CREATE INDEX IF NOT EXISTS idx_document_claim_suggestions_doc
  ON document_claim_suggestions(document_id, status, confidence DESC);
CREATE INDEX IF NOT EXISTS idx_document_claim_suggestions_tenant
  ON document_claim_suggestions(tenant_id);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'document_claim_suggestions_status_check') THEN
    ALTER TABLE document_claim_suggestions ADD CONSTRAINT document_claim_suggestions_status_check
      CHECK (status IN ('suggested', 'accepted', 'dismissed'));
  END IF;
END $$;
