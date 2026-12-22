-- ---------------------------------------------------------------------------
-- 054 — Content velocity snapshots (Innovation Feature 2)
--
-- Velocity metrics are computed live from document_transitions for any
-- requested window (see services/analytics/velocity-engine.ts). This table
-- exists for the one thing a live computation cannot give you: a stable
-- historical series.
--
-- Documents get restarted, superseded and amended; stages get renamed and
-- reordered. Recomputing "March 2026" from today's data a year later does not
-- reproduce the number that was on the dashboard in April 2026. A monthly
-- snapshot freezes each period as it was measured, so the 12-month trend line
-- is an actual trend rather than a rolling re-interpretation of history.
--
-- Written by a node-cron job on the 1st of each month for the month just
-- ended (services/scheduler.ts), matching the in-process scheduler pattern
-- this codebase already uses for adoption snapshots and backups.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS velocity_snapshots (
  id                        integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id                 integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  -- First day of the period the row summarises (2026-03-01 for March 2026).
  snapshot_date             date    NOT NULL,
  period_type               text    NOT NULL DEFAULT 'monthly',

  total_documents_created   integer NOT NULL DEFAULT 0,
  total_documents_approved  integer NOT NULL DEFAULT 0,
  total_documents_rejected  integer NOT NULL DEFAULT 0,
  total_documents_withdrawn integer NOT NULL DEFAULT 0,

  -- Cycle time in WORKING days (weekends + the document's country holidays
  -- excluded), using the same calendar machinery as document expiry.
  avg_cycle_days            real,
  median_cycle_days         real,
  p90_cycle_days            real,

  stage_metrics             jsonb NOT NULL DEFAULT '[]'::jsonb,
  by_brand                  jsonb NOT NULL DEFAULT '{}'::jsonb,
  by_therapy                jsonb NOT NULL DEFAULT '{}'::jsonb,
  by_country                jsonb NOT NULL DEFAULT '{}'::jsonb,
  by_content_type           jsonb NOT NULL DEFAULT '{}'::jsonb,
  by_reviewer               jsonb NOT NULL DEFAULT '{}'::jsonb,

  bottleneck_stage          text,
  bottleneck_avg_days       real,

  created_at                timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, snapshot_date, period_type)
);

CREATE INDEX IF NOT EXISTS idx_velocity_snapshots_tenant_date
  ON velocity_snapshots(tenant_id, period_type, snapshot_date DESC);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'velocity_snapshots_period_type_check'
  ) THEN
    ALTER TABLE velocity_snapshots
      ADD CONSTRAINT velocity_snapshots_period_type_check
      CHECK (period_type IN ('monthly', 'quarterly', 'custom'));
  END IF;
END $$;
