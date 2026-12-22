-- ---------------------------------------------------------------------------
-- 055 — Predictive SLA forecasting (Innovation Feature 3)
--
-- A statistical model, NOT an LLM call: for each in-flight document it
-- estimates the remaining stage durations from comparable historical documents
-- and projects a completion date. See services/analytics/sla-predictor.ts.
--
-- Predictions are STORED rather than computed on read because the model scans
-- the whole transition history for every remaining stage — far too expensive to
-- run on a document list render. A nightly batch refreshes every in-flight
-- document; the per-document endpoint can still force a fresh run.
--
-- Deliberately append-only-ish: a new row per computation rather than an
-- upsert, so "what did we predict a week ago, and were we right?" stays
-- answerable. Readers take the newest row per document; the nightly job prunes
-- superseded rows so the table cannot grow without bound.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS sla_predictions (
  id                        integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id                 integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  document_id               integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  current_stage_id          integer REFERENCES stages(id),

  predicted_completion_date date,
  -- Working days, fractional (a stage average of 2.5 days is meaningful).
  predicted_days_remaining  real,
  sla_deadline              date,
  -- on_track | at_risk | likely_miss | will_miss
  risk_level                text NOT NULL,
  -- [{ code, severity, detail }] — why the model says what it says.
  risk_factors              jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- 0.3 / 0.6 / 0.85 by historical sample size.
  confidence                real,
  computed_at               timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_sla_pred_doc ON sla_predictions(document_id, computed_at DESC);
CREATE INDEX IF NOT EXISTS idx_sla_pred_tenant ON sla_predictions(tenant_id, computed_at DESC);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'sla_predictions_risk_level_check'
  ) THEN
    ALTER TABLE sla_predictions
      ADD CONSTRAINT sla_predictions_risk_level_check
      CHECK (risk_level IN ('on_track', 'at_risk', 'likely_miss', 'will_miss', 'unknown'));
  END IF;
END $$;
