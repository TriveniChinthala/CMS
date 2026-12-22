ALTER TABLE agent.execution_jobs
  ADD COLUMN completion_mode text NOT NULL DEFAULT 'sqs'
  CHECK (completion_mode IN ('sqs', 'database'));

CREATE INDEX idx_execution_jobs_database_completion
  ON agent.execution_jobs (tenant_id, completed_at, id)
  WHERE completion_mode = 'database' AND status = 'COMPLETING' AND finalized_at IS NULL;
