-- ---------------------------------------------------------------------------
-- 121 — Why a document is on a legal hold (tracker M6)
--
-- Adding a document to a hold also adds its translations, derivatives and
-- shared-module siblings (services/dam/legal-hold.ts cascadeHoldToRelated),
-- but nothing recorded which rows got there by cascade. Removing the named
-- document therefore left its cascaded relatives frozen: add and remove were
-- asymmetric.
--
--   legal_hold_items.added_directly — true when someone named the item (the
--     admin screen, the bulk wizard); false when only the cascade put it there.
--     Existing rows have unknown origin and default to TRUE, i.e. they are
--     treated as directly held and are never released automatically.
--
--   legal_hold_item_cascades — one row per (hold, document, document whose
--     cascade reached it). A document can be reached from several held
--     documents; it is released with the last of them, and only if nobody
--     also named it directly.
--
-- Additive and idempotent: no existing row changes meaning.
-- ---------------------------------------------------------------------------

ALTER TABLE legal_hold_items
  ADD COLUMN IF NOT EXISTS added_directly boolean NOT NULL DEFAULT true;

CREATE TABLE IF NOT EXISTS legal_hold_item_cascades (
  id                        integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id                 integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  legal_hold_id             integer NOT NULL REFERENCES legal_holds(id) ON DELETE CASCADE,
  document_id               integer NOT NULL,
  cascaded_from_document_id integer NOT NULL,
  created_at                timestamptz NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_legal_hold_item_cascades
  ON legal_hold_item_cascades (legal_hold_id, document_id, cascaded_from_document_id);

CREATE INDEX IF NOT EXISTS idx_legal_hold_item_cascades_source
  ON legal_hold_item_cascades (legal_hold_id, cascaded_from_document_id);
