-- CMS-233 follow-up: raw login success/failure counts (last 30 days), stored
-- alongside the rest of the adoption snapshot so "login failure rate" can be
-- computed without re-scanning system_audit_log on every dashboard load.
ALTER TABLE tenant_adoption_snapshots
  ADD COLUMN IF NOT EXISTS login_success_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS login_failure_count integer NOT NULL DEFAULT 0;
