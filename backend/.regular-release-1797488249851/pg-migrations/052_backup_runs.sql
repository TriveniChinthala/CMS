-- ---------------------------------------------------------------------------
-- 052 — Backup run history
--
-- An audit trail for the nightly pg_dump job (scripts/backup-db.ts). Logging
-- to stdout alone is not queryable after the fact — "when did the last backup
-- actually succeed, and how big was it?" is exactly the question an operator
-- asks during an incident, so it gets a table.
--
-- Deliberately PLATFORM-level, not tenant-scoped: a pg_dump covers the whole
-- cluster database, not one tenant's slice, so there is no tenant_id and the
-- table is NOT added to TENANT_SCOPED_TABLES in tenantDb.ts.
--
-- A row is INSERTed as 'running' before pg_dump starts and UPDATEd on
-- completion, so a crashed/killed backup leaves a visible 'running' row rather
-- than no row at all — silence is the one outcome a backup audit trail must
-- never produce.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS backup_runs (
  id              integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  started_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz,
  -- running | success | failed | skipped ('skipped' = pg_dump not installed,
  -- which is a degraded-but-not-broken outcome, per the ffmpeg convention).
  status          text        NOT NULL DEFAULT 'running',
  -- 's3' when uploaded, 'local' when BACKUP_S3_BUCKET is unconfigured.
  destination     text,
  -- s3://bucket/key, or the absolute path of the dump left on local disk.
  location        text,
  file_size_bytes bigint,
  duration_ms     integer,
  database_name   text,
  pg_dump_version text,
  error           text,
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- CHECK rather than an enum type, matching how status columns are constrained
-- elsewhere in this schema (documents.priority, approval_codes.status).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'backup_runs_status_check'
  ) THEN
    ALTER TABLE backup_runs
      ADD CONSTRAINT backup_runs_status_check
      CHECK (status IN ('running', 'success', 'failed', 'skipped'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'backup_runs_destination_check'
  ) THEN
    ALTER TABLE backup_runs
      ADD CONSTRAINT backup_runs_destination_check
      CHECK (destination IS NULL OR destination IN ('s3', 'local'));
  END IF;
END $$;

-- The only query this table serves: "most recent runs first".
CREATE INDEX IF NOT EXISTS idx_backup_runs_started ON backup_runs(started_at DESC);
