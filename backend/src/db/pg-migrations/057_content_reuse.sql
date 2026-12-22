-- ---------------------------------------------------------------------------
-- 057 — Smart Content Reuse (Innovation Feature 5)
--
-- Two tables with deliberately different jobs:
--
--   content_reuse_suggestions — the recomputable recommendation. Rows are
--     regenerated whenever the document's brand / content type / country
--     changes, EXCEPT where a human has already acted on them (accepted or
--     dismissed), which is why `status` lives here rather than the suggestion
--     being derived on every read.
--
--   content_reuse_metrics — the durable record that reuse actually HAPPENED.
--     This is the number the business cares about ("what share of our output
--     is localised from existing approved content rather than authored from
--     scratch?"), so it must survive suggestion regeneration, brand renames
--     and rule changes. It is append-only in practice.
--
-- Both reference documents(id); a deleted document takes its suggestions with
-- it, but ON DELETE CASCADE is deliberately NOT applied to the metrics' source
-- document — losing the provenance of a derived document would silently
-- understate the reuse rate.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS content_reuse_suggestions (
  id                    integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id             integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  document_id           integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  suggested_document_id integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  -- 0..1; the strongest matching relationship wins (see content-reuse-engine.ts).
  relevance_score       real    NOT NULL,
  -- [{ factor, score, detail }] — why this document was suggested.
  match_factors         jsonb   NOT NULL DEFAULT '[]'::jsonb,
  -- suggested | accepted | dismissed
  status                text    NOT NULL DEFAULT 'suggested',
  accepted_at           timestamptz,
  dismissed_at          timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  -- One live suggestion per (document, candidate) pair: regeneration updates
  -- the score in place rather than stacking duplicates.
  UNIQUE (document_id, suggested_document_id)
);

CREATE INDEX IF NOT EXISTS idx_reuse_suggestions_doc
  ON content_reuse_suggestions(document_id, status, relevance_score DESC);

CREATE TABLE IF NOT EXISTS content_reuse_metrics (
  id                  integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id           integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  source_document_id  integer NOT NULL REFERENCES documents(id),
  derived_document_id integer NOT NULL REFERENCES documents(id),
  -- localization | repurposing | molecule_reuse | therapy_reuse | claim_reuse
  reuse_type          text NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_document_id, derived_document_id)
);

CREATE INDEX IF NOT EXISTS idx_reuse_metrics_tenant ON content_reuse_metrics(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_reuse_metrics_derived ON content_reuse_metrics(derived_document_id);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'content_reuse_suggestions_status_check') THEN
    ALTER TABLE content_reuse_suggestions ADD CONSTRAINT content_reuse_suggestions_status_check
      CHECK (status IN ('suggested', 'accepted', 'dismissed'));
  END IF;
END $$;
