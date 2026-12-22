-- ---------------------------------------------------------------------------
-- 084 — Metric benchmarks (Roadmap #70, the benchmarking third)
--
-- "Reviewer workload, content reuse rate, period comparison, benchmarking."
--
-- Benchmarking is the only one of the four that needs storage. Reviewer
-- workload and period comparison are computed from document_transitions and
-- documents, which are already there; content reuse rate shipped with the
-- Smart Content Reuse feature. What is missing is the TARGET to compare a
-- metric against — "our SOP says MLR cycle time should be under 12 working
-- days" is a decision a tenant makes, not a number any query can derive.
--
--
-- ONE ROW PER (TENANT, METRIC), NOT A SETTINGS BLOB
-- ------------------------------------------------
-- The obvious cheaper option was a JSON column on tenant_settings. A table is
-- better here for one specific reason: a target is going to be edited, argued
-- about and audited. A row has an id the audit log can name as its target_id
-- (see services/audit.ts), and `updated_by` / `updated_at` on the row itself
-- answers "who moved the goalposts, and when" — which is the first question
-- anyone asks of a benchmark that has suddenly started being met.
--
--
-- metric_key IS VALIDATED IN CODE, NOT BY A CHECK CONSTRAINT
-- ----------------------------------------------------------
-- The set of benchmarkable metrics is a hard-coded registry in
-- services/analytics/standard-metrics.ts: each entry names how the metric is
-- computed (all of them off computeVelocityMetrics) and which DIRECTION is
-- good. A CHECK constraint listing the keys would have to be migrated every
-- time a metric is added, and would still not capture the direction — so the
-- registry would remain the real source of truth with a second, partial copy of
-- it in the schema. One source, in code, and an unknown key is rejected by the
-- API before it is written.
--
-- A stored row whose key has since left the registry is surfaced as
-- `unknown_metric` rather than dropped: silently discarding a tenant's
-- configured target because a build renamed a metric is worse than showing
-- them a row to clean up.
--
--
-- comparison
-- ----------
-- 'lower_is_better' (cycle time, rejections) or 'higher_is_better' (throughput).
-- It is stored rather than read from the registry so that the meaning of a
-- SAVED target cannot change under the tenant: if a metric's direction were
-- ever corrected in code, existing rows keep reporting what the person who set
-- them meant, and the mismatch is visible instead of silently inverting every
-- "on target" verdict in the tenant's history.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS metric_benchmarks (
  id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  metric_key   text NOT NULL,
  target_value numeric NOT NULL,
  comparison   text NOT NULL DEFAULT 'lower_is_better'
                 CHECK (comparison IN ('lower_is_better', 'higher_is_better')),
  updated_by   integer REFERENCES users(id) ON DELETE SET NULL,
  updated_at   timestamptz NOT NULL DEFAULT NOW(),
  -- A metric cannot have two targets in one tenant; the comparison endpoint
  -- must never have to pick between them.
  UNIQUE (tenant_id, metric_key)
);

CREATE INDEX IF NOT EXISTS idx_metric_benchmarks_tenant
  ON metric_benchmarks (tenant_id);
