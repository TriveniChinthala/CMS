-- AI MLR review: a document is sent to the mlr-review service (its 57 agents
-- run the 484-item checklist) together with the brand's Pre-MLR context.
-- One row per run; the per-item verdicts land on mlr_check_results as AI
-- suggestions and never change a reviewer's status.

CREATE TABLE IF NOT EXISTS mlr_ai_review_runs (
  id                   integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id            integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  document_id          integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  document_version_id  integer REFERENCES document_versions(id) ON DELETE SET NULL,
  asset_id             integer REFERENCES assets(id) ON DELETE SET NULL,
  brand_id             integer REFERENCES brands(id) ON DELETE SET NULL,
  external_review_id   text,
  status               text NOT NULL DEFAULT 'queued'
                       CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  progress_done        integer NOT NULL DEFAULT 0,
  progress_total       integer NOT NULL DEFAULT 0,
  error                text,
  overall_status       text,
  summary              jsonb,
  report               jsonb,
  items_suggested      integer NOT NULL DEFAULT 0,
  initiated_by         integer REFERENCES users(id) ON DELETE SET NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  completed_at         timestamptz
);

CREATE INDEX IF NOT EXISTS idx_mlr_ai_review_runs_document
  ON mlr_ai_review_runs (tenant_id, document_id, created_at DESC);

-- The AI verdict per checklist item, next to the reviewer's own status.
ALTER TABLE mlr_check_results ADD COLUMN IF NOT EXISTS ai_status text
  CHECK (ai_status IS NULL OR ai_status IN ('pass', 'fail', 'needs_review', 'na'));
ALTER TABLE mlr_check_results ADD COLUMN IF NOT EXISTS ai_evidence jsonb;
ALTER TABLE mlr_check_results ADD COLUMN IF NOT EXISTS ai_review_run_id integer
  REFERENCES mlr_ai_review_runs(id) ON DELETE SET NULL;
