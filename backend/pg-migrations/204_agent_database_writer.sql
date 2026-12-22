CREATE TABLE agent.workflow_artifacts (
  artifact_id uuid PRIMARY KEY,
  tenant_id integer NOT NULL,
  job_id uuid NOT NULL,
  step_id text NOT NULL,
  destination text NOT NULL CHECK (destination = 'pi_sections'),
  document_id text NOT NULL,
  taxonomy_id text NOT NULL,
  taxonomy_version text NOT NULL,
  payload_digest text NOT NULL CHECK (payload_digest ~ '^[0-9a-f]{64}$'),
  section_count integer NOT NULL CHECK (section_count >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (artifact_id, tenant_id),
  UNIQUE (tenant_id, job_id, step_id, destination),
  FOREIGN KEY (job_id, tenant_id) REFERENCES agent.execution_jobs(id, tenant_id) ON DELETE CASCADE
);

CREATE TABLE agent.workflow_pi_sections (
  artifact_id uuid NOT NULL,
  tenant_id integer NOT NULL,
  section_id text NOT NULL,
  position integer NOT NULL CHECK (position >= 1),
  section jsonb NOT NULL CHECK (jsonb_typeof(section) = 'object'),
  PRIMARY KEY (artifact_id, section_id),
  UNIQUE (artifact_id, position),
  FOREIGN KEY (artifact_id, tenant_id) REFERENCES agent.workflow_artifacts(artifact_id, tenant_id)
    ON DELETE CASCADE
);

ALTER TABLE agent.workflow_artifacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent.workflow_artifacts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_workflow_artifacts ON agent.workflow_artifacts
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer);

ALTER TABLE agent.workflow_pi_sections ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent.workflow_pi_sections FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_workflow_pi_sections ON agent.workflow_pi_sections
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agent_worker_role') THEN
    GRANT SELECT, INSERT ON agent.workflow_artifacts, agent.workflow_pi_sections TO agent_worker_role;
    GRANT UPDATE (payload_digest) ON agent.workflow_artifacts TO agent_worker_role;
  END IF;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE WARNING 'DBA must grant Database Writer permissions to agent_worker_role';
END $$;
