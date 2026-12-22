-- ---------------------------------------------------------------------------
-- 106 — Asynchronous bulk document jobs (Veeva "Bulk Document Actions" parity)
--
-- One row per bulk action a user starts from the Documents list, a binder or
-- the cart. The HTTP request that starts it only validates and records the
-- job, then answers 202 with the job id; the per-document work runs in the
-- backend process afterwards, through exactly the same per-document service
-- functions the single-document routes use. There is no external queue in
-- this system and this table does not introduce one: it is the durable
-- record of what was asked for, how far it got, and what happened to every
-- document, so the requester can be told the outcome after the request that
-- started it is long gone.
--
-- A process restart cannot resume a half-finished job safely (the in-memory
-- per-document locks are gone), so at boot every job still marked queued or
-- running is closed out as failed with an explanatory message and its owner is
-- notified. Documents already processed keep their recorded outcome.
--
-- The results column holds one entry per document: document id, ok flag, and
-- on failure the same error code and message the single-document call would
-- have returned. Nothing in it is ever read back as an instruction.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS bulk_jobs (
  id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id       integer NOT NULL REFERENCES users(id)   ON DELETE CASCADE,
  action        text    NOT NULL,
  status        text    NOT NULL DEFAULT 'queued',
  params        jsonb   NOT NULL DEFAULT '{}'::jsonb,
  document_ids  jsonb   NOT NULL DEFAULT '[]'::jsonb,
  total         integer NOT NULL DEFAULT 0,
  processed     integer NOT NULL DEFAULT 0,
  succeeded     integer NOT NULL DEFAULT 0,
  failed        integer NOT NULL DEFAULT 0,
  results       jsonb   NOT NULL DEFAULT '[]'::jsonb,
  summary       jsonb,
  error_message text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  started_at    timestamptz,
  completed_at  timestamptz
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bulk_jobs_action_check') THEN
    ALTER TABLE bulk_jobs
      ADD CONSTRAINT bulk_jobs_action_check
      CHECK (action IN ('transition', 'update', 'archive', 'binder_add', 'legal_hold',
                        'reassign', 'export', 'upload', 'cart_add'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bulk_jobs_status_check') THEN
    ALTER TABLE bulk_jobs
      ADD CONSTRAINT bulk_jobs_status_check
      CHECK (status IN ('queued', 'running', 'completed', 'completed_with_errors', 'failed'));
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_bulk_jobs_owner
  ON bulk_jobs (tenant_id, user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_bulk_jobs_open
  ON bulk_jobs (status)
  WHERE status IN ('queued', 'running');

-- In-app notifications gain an optional deep link. Until now a notification
-- could only point at a document; a bulk-job result points at the job's
-- outcome page, and an export result at its download.
ALTER TABLE in_app_notifications ADD COLUMN IF NOT EXISTS link_url text;
