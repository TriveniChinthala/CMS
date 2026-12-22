-- CMS-233: one row per tenant, upserted nightly (or on manual refresh) with
-- pre-computed adoption/usage metrics. The insights page reads ONLY this
-- table, never the live audit/user tables directly, so viewing the report
-- never adds query load proportional to how often admins look at it.
CREATE TABLE IF NOT EXISTS tenant_adoption_snapshots (
  id                    integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id             integer NOT NULL UNIQUE REFERENCES tenants(id) ON DELETE CASCADE,
  computed_at           timestamptz NOT NULL DEFAULT now(),
  total_users           integer NOT NULL,
  active_users_30d      integer NOT NULL,
  new_users_30d         integer NOT NULL,
  dau                   integer NOT NULL,
  wau                   integer NOT NULL,
  mau                   integer NOT NULL,
  login_trend_json      jsonb NOT NULL,
  feature_usage_json    jsonb NOT NULL,
  support_tickets_json  jsonb NOT NULL,
  error_summary_json    jsonb NOT NULL,
  -- Platform-wide (not tenant-specific) CloudWatch numbers, duplicated into
  -- every tenant's row for the same run. NULL when CloudWatch wasn't
  -- configured or the call failed — system_metrics_error explains why, so
  -- the UI can show "not available" instead of a blank/misleading number.
  system_metrics_json   jsonb,
  system_metrics_error  text
);

CREATE INDEX IF NOT EXISTS idx_tenant_adoption_snapshots_tenant
  ON tenant_adoption_snapshots (tenant_id);
