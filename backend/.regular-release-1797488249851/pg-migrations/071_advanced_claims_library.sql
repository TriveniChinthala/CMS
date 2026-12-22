-- ---------------------------------------------------------------------------
-- 071 — Advanced Claims Library (Roadmap #25)
--
-- The roadmap line reads "Claim lifecycle (draft->approved->withdrawn). Match
-- text variations (9 per claim). Country/language-specific versions.
-- Indication-specific." Only the last three are new work.
--
-- The LIFECYCLE IS ALREADY BUILT and is deliberately untouched here:
-- claims.approval_status / approved_at / approved_by / withdrawn_at /
-- withdrawn_by / withdrawn_reason / version / superseded_by_claim_id all exist
-- in 001_baseline.sql, and routes/admin/claims.ts already implements
-- create -> submit -> approve/reject -> withdraw with re-authentication,
-- snapshotted approver identity (claim_approvals) and the needs_re_review
-- cascade onto every linked document. Rebuilding any of that here would be a
-- regression, not an addition.
--
-- What this migration adds is the three genuine gaps.
-- ---------------------------------------------------------------------------


-- ---------------------------------------------------------------------------
-- 1. Text variations
-- ---------------------------------------------------------------------------
-- A single approved claim is used verbatim in some places and paraphrased in
-- others ("reduces the risk of X by 40%" / "cut X risk by 40%" / "40% lower X
-- risk"). Those paraphrases are not separate claims — they carry the same
-- substantiation, the same PI linkage and the same approval — so modelling
-- them as sibling `claims` rows would fragment the library, duplicate every
-- claim_pi_sections row and make "is this claim approved?" ambiguous.
--
-- They are text belonging to ONE claim, which is what this table says.
--
-- The 9-per-claim ceiling from the roadmap is enforced in application code
-- (services/claimLibrary.ts) rather than as a DB constraint, deliberately:
--   * the rule is a product policy, not a data-integrity invariant, and it is
--     the kind of number that gets revised;
--   * enforcing it in SQL needs either a trigger or a deferred constraint over
--     a COUNT, neither of which can produce the specific, actionable error the
--     API contract wants ("a claim may have at most 9 text variations, this
--     one would be the 10th");
--   * every write path already goes through the one service function.
-- The trade-off accepted: a direct SQL insert could exceed 9. Nothing in the
-- app does that, and the seed runner does not touch this table.
--
-- No UNIQUE on (claim_id, variant_text): two variations differing only in
-- whitespace or casing are a data-entry problem for a human reviewer to spot,
-- not something to fail a whole save over. order_index IS unique per claim so
-- the display order is deterministic rather than falling back to insertion id.
CREATE TABLE IF NOT EXISTS claim_text_variations (
  id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  claim_id     integer NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  variant_text text    NOT NULL,
  order_index  integer NOT NULL DEFAULT 0,
  created_at   timestamptz NOT NULL DEFAULT NOW(),
  UNIQUE (claim_id, order_index)
);

CREATE INDEX IF NOT EXISTS idx_claim_text_variations_claim
  ON claim_text_variations(claim_id, order_index);


-- ---------------------------------------------------------------------------
-- 2. Country / language-specific versions
-- ---------------------------------------------------------------------------
-- Modelled directly on the already-shipped document_translations
-- (043_document_translations.sql), which solves the same problem one level up.
--
-- The load-bearing property, and the reason this is a table rather than a
-- `claims.country_code` column: a localized claim has its OWN, INDEPENDENT
-- approval lifecycle. The same claim can be approved in the US and still
-- sitting in draft in Brazil, because the two health authorities are not the
-- same authority and a translation is a new regulatory assertion in the target
-- market, not a copy of an existing one. So approval_status here is never
-- derived from, defaulted to, or synchronised with the source claim's status —
-- it starts at 'draft' like any other new claim and moves under its own
-- steam. services/claimLibrary.ts enforces that; see the tests.
--
-- The lifecycle column set mirrors `claims` exactly (same status vocabulary,
-- same approved_*/withdrawn_* columns) so a reviewer reading a localization
-- sees the same states, in the same names, as they do on the source claim.
--
-- DELIBERATE DEVIATION from document_translations' shape, documented rather
-- than silently copied: its uniqueness is (source_document_id,
-- target_language_code), i.e. one translation per language. Here the key
-- includes the country. A claim's wording is constrained by the LABEL in force
-- in a given market, and one language spans markets with different labels —
-- pt-BR and pt-PT, es-MX and es-ES, en-US and en-GB are genuinely different
-- approvals of genuinely different text. Keying on language alone would make
-- those collide. target_country_code follows documents.target_country's real
-- convention (2-letter ISO), the same call 043 made.
--
-- source_version_at_localization records which version of the source claim the
-- localization was written against, so that when the source is superseded
-- (claims.superseded_by_claim_id) a stale localization is identifiable. It
-- mirrors document_translations.source_version_at_translation, including its
-- requires_update companion flag.
CREATE TABLE IF NOT EXISTS claim_localizations (
  id                            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id                     integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  claim_id                      integer NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  target_language_code          text    NOT NULL,
  target_language_label         text    NOT NULL,
  target_country_code           text    NOT NULL,
  localized_text                text    NOT NULL,

  -- Independent lifecycle — same vocabulary as claims.approval_status.
  approval_status               text    NOT NULL DEFAULT 'draft',
  approved_at                   timestamptz,
  approved_by                   integer REFERENCES users(id) ON DELETE SET NULL,
  withdrawn_at                  timestamptz,
  withdrawn_by                  integer REFERENCES users(id) ON DELETE SET NULL,
  withdrawn_reason              text,

  source_version_at_localization integer NOT NULL DEFAULT 1,
  requires_update               boolean NOT NULL DEFAULT false,
  update_reason                 text,

  created_by                    integer NOT NULL REFERENCES users(id),
  created_at                    timestamptz NOT NULL DEFAULT NOW(),
  updated_at                    timestamptz NOT NULL DEFAULT NOW(),
  UNIQUE (claim_id, target_language_code, target_country_code)
);

CREATE INDEX IF NOT EXISTS idx_claim_localizations_claim
  ON claim_localizations(claim_id);
CREATE INDEX IF NOT EXISTS idx_claim_localizations_tenant_status
  ON claim_localizations(tenant_id, approval_status);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'claim_localizations_status_check') THEN
    ALTER TABLE claim_localizations ADD CONSTRAINT claim_localizations_status_check
      CHECK (approval_status IN ('draft', 'under_review', 'approved', 'withdrawn'));
  END IF;
END $$;


-- ---------------------------------------------------------------------------
-- 3. Indication linkage
-- ---------------------------------------------------------------------------
-- `indications` already exists (001_baseline.sql) and is molecule-scoped:
-- UNIQUE (tenant_id, molecule_id, code). A claim is very often specific to one
-- approved indication — the same molecule's efficacy claim in one indication is
-- off-label in another — and until now there was no way to say so.
--
-- Nullable on purpose. Most existing claims have no indication recorded, and a
-- claim that is genuinely indication-agnostic (mechanism-of-action, safety,
-- economic) should not be forced to name one. NULL means "not
-- indication-specific", which is a real and common answer, not a data gap.
--
-- The consistency rule — the indication must belong to the SAME molecule as
-- the claim — is enforced in application code
-- (services/claimLibrary.ts assertIndicationMatchesMolecule), mirroring how
-- services/document.ts validates its own Brand -> Molecule -> Therapy Area
-- chain through validateDocumentRelationalData rather than with FK gymnastics.
-- A composite FK could express it in SQL, but claims.molecule_id is itself
-- nullable, so the composite would have to be conditional, and the resulting
-- error would be an opaque constraint-violation string where the existing
-- pattern produces a sentence a user can act on.
ALTER TABLE claims
  ADD COLUMN IF NOT EXISTS indication_id integer REFERENCES indications(id);

-- Partial: the overwhelming majority of rows are NULL and have no business
-- enlarging this index. Same reasoning as 068's idx_documents_pi_document.
CREATE INDEX IF NOT EXISTS idx_claims_indication
  ON claims(tenant_id, indication_id)
  WHERE indication_id IS NOT NULL;
