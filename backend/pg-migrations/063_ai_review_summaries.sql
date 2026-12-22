-- ---------------------------------------------------------------------------
-- 063 — AI reviewer summary + complexity rating (AI Feature 5).
--
-- One row per document (UNIQUE(document_id)): the briefing a reviewer sees when
-- they open it. Regenerated rather than versioned — a stale briefing is worse
-- than no briefing, and the audit trail of what a reviewer actually saw is the
-- transitions/audit log, not this cache.
--
-- complexity_score is DETERMINISTIC (services/ai/review-summary.ts computes it
-- from claim counts, country count, content type, review round, pre-check
-- errors and product age). It is stored beside the model's own qualitative
-- assessment rather than replacing it: the number is what the My Tasks queue
-- sorts and badges by, and a triage number that changes between runs for the
-- same document would be useless.
--
-- TEXT[] rather than jsonb for the three list columns, matching the feature
-- spec; they are flat string lists with no structure to preserve.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ai_review_summaries (
  id                       integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id                integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  document_id              integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  summary_text             text NOT NULL,
  key_claims               text[] NOT NULL DEFAULT '{}',
  key_safety_points        text[] NOT NULL DEFAULT '{}',
  compliance_concerns      text[] NOT NULL DEFAULT '{}',
  reviewer_focus_areas     text[] NOT NULL DEFAULT '{}',
  complexity_rating        text NOT NULL CHECK (complexity_rating IN ('low', 'medium', 'high')),
  complexity_score         integer NOT NULL,
  complexity_factors       jsonb NOT NULL DEFAULT '[]'::jsonb,
  estimated_review_minutes integer,
  previous_review_context  text,
  model_used               text,
  tokens_used              integer,
  -- true when there was no API key: the deterministic half is still real.
  ai_unavailable           boolean NOT NULL DEFAULT false,
  -- documents.updated_at as at generation time, for the staleness check.
  document_updated_at      text,
  generated_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id)
);

CREATE INDEX IF NOT EXISTS idx_ai_review_summaries_tenant
  ON ai_review_summaries(tenant_id, complexity_score DESC);
