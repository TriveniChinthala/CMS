-- ---------------------------------------------------------------------------
-- 061 — AI Pre-Review runs and findings (AI Features 2 and 3).
--
-- One run table and one finding table serve BOTH pre-review agents:
--   run_type='spelling_grammar'  — Feature 2 (spelling, grammar, terminology)
--   run_type='phrase_safety'     — Feature 3 (promotional language, safety
--                                  completeness, AI-estimated fair balance)
-- They share a schema because a reviewer looks at one list of findings on one
-- panel; splitting the storage would mean re-merging it on every read.
--
-- terminology_rule_id is NULLABLE on purpose. A finding can come from:
--   * a terminology_rules row              -> id set, "teach the AI" already done
--   * a brand_voice_guidelines term        -> NULL, no rule row exists for it
--   * the model (spelling / grammar / tone) -> NULL, no rule at all
-- The "create a rule from this finding" endpoint is what turns the last two
-- into the first.
--
-- FAIR BALANCE, IMPORTANT: Feature 3 stores an AI-ESTIMATED fair balance score
-- in ai_precheck_runs.results. It is advisory reviewer guidance and nothing
-- more. The REAL, enforced fair-balance gate is services/fairBalance.ts, which
-- checks that every linked efficacy claim's paired safety claims are also
-- linked and THROWS (rolling back the transition) when they are not. Nothing in
-- this migration or in services/ai/* weakens, replaces or bypasses that check,
-- and every surface that shows the estimate labels it as an estimate.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ai_precheck_runs (
  id                 integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id          integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  document_id        integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  run_type           text NOT NULL CHECK (run_type IN ('spelling_grammar', 'phrase_safety')),
  status             text NOT NULL DEFAULT 'running'
                     CHECK (status IN ('running', 'completed', 'failed', 'ai_unavailable')),
  input_text         text,
  input_token_count  integer,
  output_token_count integer,
  model_used         text,
  duration_ms        integer,
  results            jsonb NOT NULL DEFAULT '{}'::jsonb,
  summary            jsonb NOT NULL DEFAULT '{}'::jsonb,
  triggered_by       text NOT NULL DEFAULT 'manual'
                     CHECK (triggered_by IN ('manual', 'stage_entry', 'api')),
  run_by             integer REFERENCES users(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_precheck_runs_doc ON ai_precheck_runs(document_id, id DESC);

CREATE TABLE IF NOT EXISTS ai_precheck_findings (
  id                  integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id           integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  run_id              integer NOT NULL REFERENCES ai_precheck_runs(id) ON DELETE CASCADE,
  document_id         integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  -- spelling | grammar | punctuation | capitalization           (Feature 2, LLM)
  -- prohibited_term | missing_preferred_term                    (Feature 2, deterministic)
  -- promotional_language | risk_minimization | off_label |
  -- unsubstantiated_superiority | emotional_manipulation |
  -- urgency | testimonial_as_evidence                           (Feature 3, LLM)
  -- missing_safety_element | indication_accuracy                (Feature 3, LLM)
  finding_type        text NOT NULL,
  severity            text NOT NULL CHECK (severity IN ('error', 'warning', 'info')),
  original_text       text NOT NULL,
  suggested_text      text,
  explanation         text,
  location            text,
  context_snippet     text,
  terminology_rule_id integer REFERENCES terminology_rules(id) ON DELETE SET NULL,
  status              text NOT NULL DEFAULT 'open'
                      CHECK (status IN ('open', 'accepted', 'rejected', 'fixed')),
  resolved_by         integer REFERENCES users(id) ON DELETE SET NULL,
  resolved_at         timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_findings_doc ON ai_precheck_findings(document_id);
CREATE INDEX IF NOT EXISTS idx_findings_run ON ai_precheck_findings(run_id);

-- Per-tenant opt-in for the automatic pre-check when a document enters a review
-- stage. Default OFF: an automatic run costs real model tokens on every single
-- transition, and that is a decision each tenant's compliance team makes, not a
-- default we impose. Lives on tenant_settings beside the other per-tenant
-- toggles rather than in a new table.
ALTER TABLE tenant_settings
  ADD COLUMN IF NOT EXISTS ai_precheck_auto_trigger integer NOT NULL DEFAULT 0
  CHECK (ai_precheck_auto_trigger IN (0, 1));
