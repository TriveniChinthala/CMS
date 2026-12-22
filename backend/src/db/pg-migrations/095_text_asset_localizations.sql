-- ---------------------------------------------------------------------------
-- 095 — Module localization
--
-- The same shape as claim_localizations (071_advanced_claims_library.sql),
-- deliberately and almost column for column, because it is the same problem:
-- approved content that has to exist in another language for another market,
-- WITHOUT the source's approval leaking across the border.
--
-- That last clause is the load-bearing one and it is why this is a table rather
-- than a `localized_text` column. A module approved in the UK is not thereby
-- approved in Brazil — a different regulator, a different label, a different
-- set of permitted claims. So a localization carries its OWN lifecycle
-- (draft -> under_review -> approved -> withdrawn), its own approver and its
-- own withdrawal reason, evaluated against its own status and never against
-- the source module's. Migration 071 says the same thing about claims; two
-- libraries that disagreed about this would be a training defect on top of a
-- regulatory one.
--
--
-- WHY IT MIRRORS claim_localizations RATHER THAN INVENTING A THIRD SHAPE
-- ---------------------------------------------------------------------
-- This system already has two localization-ish tables — claim_localizations
-- and document_translations — and they differ in shape for good reasons (a
-- document translation carries translator assignment, a regulatory diff and a
-- claims mapping; a claim localization carries none of that). A module is a
-- claim-shaped object, not a document-shaped one: a short piece of approved
-- copy with a lifecycle, no assignee and no per-market diff apparatus. So this
-- copies claim_localizations, and copying it exactly means the service layer,
-- the transitions map and the UI can all be read across from the claims side
-- by anyone who already knows that code.
--
-- Renamed only where the noun genuinely changes:
--   claim_id       -> source_asset_id   (the module this localizes)
--   localized_text -> localized_content (matches text_assets.content)
-- plus two columns claims have no equivalent of:
--   localized_name    — a module has a NAME the library lists it under, and a
--                       Brazilian reviewer browsing the library should not have
--                       to read English to find the Portuguese module.
--   localized_payload — the structured half of a richer module (089). An image
--                       module's src legitimately differs per market (localized
--                       artwork), and a cta's href almost always does (a
--                       country site). Without this, localization would cover
--                       the words and silently leave a prescriber being sent to
--                       the wrong market's page, which is a compliance question
--                       rather than a rendering one — the same reasoning 089
--                       gives for putting href on the module in the first place.
--
--
-- source_version_at_localization + requires_update
-- ------------------------------------------------
-- The drift pair, straight from 071. When migration 094 mints a new version of
-- the source module, every localization of the OLD version is FLAGGED
-- (requires_update = true, update_reason = '...') and nothing is rewritten.
-- That is the same philosophy services/modularContent.ts's header states for
-- withdrawal: flag, never silently change approved content. A localization is
-- separately approved copy, and an automatic re-translation would be an
-- unreviewed claim in a market nobody looked at.
--
-- UNIQUE (source_asset_id, target_language_code, target_country_code) —
-- language AND country, exactly as 071 has it. pt-BR and pt-PT are different
-- markets with different labels; one Portuguese localization for both would be
-- wrong in at least one of them.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS text_asset_localizations (
  id                             integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id                      integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  source_asset_id                integer NOT NULL REFERENCES text_assets(id) ON DELETE CASCADE,
  target_language_code           text NOT NULL,
  target_language_label          text NOT NULL,
  target_country_code            text NOT NULL,
  localized_name                 text NOT NULL,
  localized_content              text NOT NULL,
  localized_payload              jsonb NOT NULL DEFAULT '{}'::jsonb,
  approval_status                text NOT NULL DEFAULT 'draft',
  approved_at                    timestamptz,
  approved_by                    integer REFERENCES users(id) ON DELETE SET NULL,
  withdrawn_at                   timestamptz,
  withdrawn_by                   integer REFERENCES users(id) ON DELETE SET NULL,
  withdrawn_reason               text,
  source_version_at_localization integer NOT NULL DEFAULT 1,
  requires_update                boolean NOT NULL DEFAULT false,
  update_reason                  text,
  created_by                     integer NOT NULL REFERENCES users(id),
  created_at                     timestamptz NOT NULL DEFAULT NOW(),
  updated_at                     timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT text_asset_localizations_status_check
    CHECK (approval_status IN ('draft', 'under_review', 'approved', 'withdrawn')),
  CONSTRAINT text_asset_localizations_source_lang_country_key
    UNIQUE (source_asset_id, target_language_code, target_country_code)
);

-- "Every localization of this module" — the detail view's own read.
CREATE INDEX IF NOT EXISTS idx_text_asset_localizations_source
  ON text_asset_localizations (source_asset_id);

-- "Approved modules for this market" — the picker's read, once it knows the
-- document's target country.
CREATE INDEX IF NOT EXISTS idx_text_asset_localizations_tenant_status
  ON text_asset_localizations (tenant_id, approval_status, target_country_code);


-- ---------------------------------------------------------------------------
-- The SOURCE module's own language and market
-- ---------------------------------------------------------------------------
-- A localization is defined relative to a source, so the source has to say what
-- it already is. Without these, "localize this into pt-BR" cannot be checked
-- against "this module is already pt-BR", and the library cannot tell a market
-- module from a global one.
--
-- language_code NOT NULL DEFAULT 'en' backfills every existing row in one
-- statement, and 'en' is the correct value for them: every module in the
-- library today was authored in English. Same reasoning migration 086 gives for
-- users.ui_language, and no read path ever has to handle a NULL.
--
-- country_code is NULLABLE, and the difference is deliberate. NULL means GLOBAL
-- — not scoped to any one market, usable everywhere — which is the right
-- default for the modules that exist now and the same convention
-- text_assets.brand_id already uses for "not scoped" (services/textAssets.ts's
-- listTextAssets treats a NULL brand as in scope for every brand). A default of
-- some particular country would have quietly asserted a market restriction that
-- nobody reviewed.
ALTER TABLE text_assets
  ADD COLUMN IF NOT EXISTS language_code text NOT NULL DEFAULT 'en';

ALTER TABLE text_assets
  ADD COLUMN IF NOT EXISTS country_code text;

-- The picker's country-aware read, and assembly validation's country
-- consistency check, both filter on this.
CREATE INDEX IF NOT EXISTS idx_text_assets_country
  ON text_assets (tenant_id, country_code, approval_status);
