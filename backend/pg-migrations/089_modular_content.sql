-- ---------------------------------------------------------------------------
-- 089 — Modular Content, full (Roadmap #97)
--
-- "Module assembly, independent module approval, cross-document module reuse."
--
-- READ THIS BEFORE ADDING A `modules` TABLE. Two of those three phrases are
-- ALREADY SHIPPED, in 073_text_assets.sql, and this migration deliberately does
-- not rebuild either of them:
--
--   * INDEPENDENT MODULE APPROVAL is text_assets' own lifecycle —
--     draft -> under_review -> approved -> withdrawn, with approved_by /
--     withdrawn_by / withdrawn_reason, re-authentication on the deciding
--     transitions, and approved rows immutable. A module approved once and then
--     reused is exactly the economics that table was built for.
--
--   * CROSS-DOCUMENT REUSE is text_asset_usages, an append-only event log with
--     one row per actual insertion into a document, which already answers
--     "which documents, by whom, when" and already refuses to record a use of
--     anything that is not approved.
--
-- A parallel `modules` / `module_approvals` / `module_usages` trio would have
-- duplicated all of that, and — worse — would have split the one number the
-- business asks for ("how much of our output is assembled from pre-approved
-- content?") across two tables that can disagree. A module IS a richer text
-- asset, so this migration widens text_assets rather than competing with it.
--
-- WHAT IS GENUINELY NEW is ASSEMBLY: a document COMPOSED OF an ordered list of
-- modules, rather than free text with snippets pasted into it. text_asset_usages
-- cannot carry that. It is deliberately append-only and deliberately not
-- deduplicated — its own header says so — because it exists to count uses over
-- time. An assembly is the opposite: current, ordered, and editable. Recording
-- "module 4 is third in this document, module 9 is fourth" in a log that never
-- updates would mean the composition could only ever be inferred from the most
-- recent subset of rows, which is not a data model, it is a guess.
--
-- So: document_modules is the composition, text_asset_usages stays the history,
-- and every assembly writes BOTH — the join row that says what the document is
-- made of, and the usage row that says a use happened. See
-- services/modularContent.ts.
-- ---------------------------------------------------------------------------


-- ---------------------------------------------------------------------------
-- 1. Richer module types on the existing library
-- ---------------------------------------------------------------------------
-- 073 constrained asset_type to four kinds of plain copy: headline, copy_block,
-- cta, boilerplate. That was right for a snippet library. A module library needs
-- two more, and both are things plain text genuinely cannot represent:
--
--   * 'image'       — a picture is not a sentence. An email or a leave-piece
--                     assembled from approved modules needs an approved IMAGE
--                     block, with its source, its alt text and its width, and
--                     those are attributes, not prose.
--
--   * 'claim_block' — a module that carries an approved CLAIM. The claim itself
--                     lives in `claims` with its substantiation apparatus
--                     (claim_pi_sections, claim_pairings, claim_references) and
--                     that is not duplicated here: the module NAMES the claim
--                     and snapshots the text that was approved as a module.
--                     Both approvals then apply, which is the correct answer for
--                     a regulated system — a claim being substantiated does not
--                     mean this particular rendering of it cleared review.
--
-- The four original values are untouched, so every existing row and every
-- existing query keeps working.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'text_assets_type_check') THEN
    ALTER TABLE text_assets DROP CONSTRAINT text_assets_type_check;
  END IF;
  ALTER TABLE text_assets ADD CONSTRAINT text_assets_type_check
    CHECK (asset_type IN ('headline', 'copy_block', 'cta', 'boilerplate',
                          'image', 'claim_block'));
END $$;

-- The structured part of a richer module. NULL / '{}' for the four plain-text
-- types, which is what every existing row has.
--
-- jsonb rather than a set of typed columns because the shape differs per type: an
-- `image_src`, `image_alt`, `image_width`, `claim_id`, `cta_href` set would be
-- five columns that are NULL on every row of most types, and a further module
-- type would add more. The service validates the payload per asset_type
-- (services/textAssets.ts, which owns this column), which is where a shape that
-- varies by a sibling column has to be checked anyway.
--
-- 'cta' also uses it, for an OPTIONAL `href`: a call to action that cannot be
-- clicked is not a call to action, and where a prescriber is being sent is a
-- compliance question rather than a rendering detail — so the URL belongs on the
-- module, approved through the module's own lifecycle, not supplied per use. It
-- is optional because the same CTA module is legitimately reused in an email
-- (where it links) and a print leave-piece (where `content` alone is the
-- instruction).
--
-- `content` keeps its meaning and stays NOT NULL for every type: it is what a
-- human reads and what a reviewer approved. For an image module that is the alt
-- text / caption; for a claim block it is the claim text AS APPROVED IN THIS
-- MODULE. Snapshotting rather than joining to claims.claim_text on render is
-- deliberate: what was approved must not change underneath a document that
-- already carries it.
ALTER TABLE text_assets
  ADD COLUMN IF NOT EXISTS module_payload jsonb NOT NULL DEFAULT '{}'::jsonb;


-- ---------------------------------------------------------------------------
-- 2. Assembly — what a document is MADE OF
-- ---------------------------------------------------------------------------
-- One row per module position in one document. Ordered by order_index.
--
-- NO UNIQUE (document_id, order_index). Reordering a list under a unique
-- constraint means either a temporary-value dance or a deferred constraint, and
-- both are complexity bought for nothing: the service rewrites the whole list in
-- one transaction, so a half-renumbered state is never observable. The index
-- below is what the ordering actually costs.
--
-- NO UNIQUE (document_id, text_asset_id) either, and that is a real decision
-- rather than an omission: the same module CAN legitimately appear twice in one
-- document — a CTA at the top and again at the foot of an email is the obvious
-- case — and 073's usage log made exactly the same call for exactly the same
-- reason.
--
-- usage_id points at the text_asset_usages row this assembly wrote. It is the
-- join between the composition and the history: without it, removing a module
-- from a document and re-adding it would leave two usage events with no way to
-- tell which one the current position corresponds to. ON DELETE SET NULL rather
-- than CASCADE, in the same spirit as 073's refusal to cascade from text_assets:
-- the record that a use HAPPENED must outlive the composition it happened in.
--
-- ON DELETE CASCADE from documents (a deleted document has no composition), and
-- deliberately NOT from text_assets — deleting a text asset is already refused
-- while usages exist (services/textAssets.ts), so an assembled module cannot
-- vanish from under a document.
CREATE TABLE IF NOT EXISTS document_modules (
  id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  document_id   integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  text_asset_id integer NOT NULL REFERENCES text_assets(id),
  order_index   integer NOT NULL,
  usage_id      integer REFERENCES text_asset_usages(id) ON DELETE SET NULL,
  added_by      integer NOT NULL REFERENCES users(id),
  added_at      timestamptz NOT NULL DEFAULT NOW()
);

-- The read every render does: this document's modules, in order.
CREATE INDEX IF NOT EXISTS idx_document_modules_document
  ON document_modules (tenant_id, document_id, order_index);

-- "Which documents is this module assembled into?" — the question that makes a
-- withdrawal actionable, and the one text_asset_usages answers for HISTORY but
-- not for the CURRENT composition.
CREATE INDEX IF NOT EXISTS idx_document_modules_asset
  ON document_modules (tenant_id, text_asset_id);
