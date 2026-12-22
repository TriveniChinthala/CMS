-- Durable replay protection & billing idempotency for centralized CMS LLM completions.
CREATE TABLE IF NOT EXISTS agent.completion_operations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  job_id uuid NOT NULL REFERENCES agent.execution_jobs(id) ON DELETE CASCADE,
  operation_id text NOT NULL CHECK (char_length(operation_id) BETWEEN 1 AND 128),
  step_id text NOT NULL CHECK (step_id ~ '^[a-z][a-z0-9_]{0,127}$'),
  fencing_token bigint NOT NULL CHECK (fencing_token > 0),
  request_sha256 text NOT NULL CHECK (request_sha256 ~ '^[a-f0-9]{64}$'),
  status text NOT NULL CHECK (status IN ('RESERVED', 'COMPLETED', 'FAILED')),
  model_id text NOT NULL,
  input_tokens integer CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens integer CHECK (output_tokens IS NULL OR output_tokens >= 0),
  response_json jsonb,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  UNIQUE (tenant_id, job_id, operation_id)
);

CREATE INDEX IF NOT EXISTS completion_operations_tenant_job_idx
  ON agent.completion_operations (tenant_id, job_id, created_at DESC);

ALTER TABLE agent.completion_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent.completion_operations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS agent_completion_operations_tenant_policy ON agent.completion_operations;
CREATE POLICY agent_completion_operations_tenant_policy ON agent.completion_operations
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer);
