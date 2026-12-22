ALTER TABLE agent.workflow_artifacts
  DROP CONSTRAINT workflow_artifacts_destination_check,
  ALTER COLUMN document_id DROP NOT NULL,
  ALTER COLUMN taxonomy_id DROP NOT NULL,
  ALTER COLUMN taxonomy_version DROP NOT NULL,
  ALTER COLUMN section_count DROP NOT NULL,
  ADD COLUMN claim_count integer CHECK (claim_count >= 0),
  ADD COLUMN evidence_count integer CHECK (evidence_count >= 0),
  ADD CONSTRAINT workflow_artifact_destination_fields CHECK (
    (destination = 'pi_sections' AND document_id IS NOT NULL AND taxonomy_id IS NOT NULL
      AND taxonomy_version IS NOT NULL AND section_count IS NOT NULL
      AND claim_count IS NULL AND evidence_count IS NULL)
    OR
    (destination = 'harvest_claims' AND taxonomy_id IS NULL AND taxonomy_version IS NULL
      AND section_count IS NULL AND claim_count IS NOT NULL AND evidence_count IS NOT NULL)
  );

CREATE TABLE agent.workflow_harvest_claims (
  artifact_id uuid NOT NULL,
  tenant_id integer NOT NULL,
  claim_id text NOT NULL,
  position integer NOT NULL CHECK (position >= 1),
  claim jsonb NOT NULL CHECK (jsonb_typeof(claim) = 'object'),
  PRIMARY KEY (artifact_id, claim_id),
  UNIQUE (artifact_id, position),
  UNIQUE (artifact_id, tenant_id, claim_id),
  FOREIGN KEY (artifact_id, tenant_id) REFERENCES agent.workflow_artifacts(artifact_id, tenant_id)
    ON DELETE CASCADE
);

CREATE TABLE agent.workflow_claim_evidence (
  artifact_id uuid NOT NULL,
  tenant_id integer NOT NULL,
  claim_id text NOT NULL,
  position integer NOT NULL CHECK (position >= 1),
  evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object'),
  PRIMARY KEY (artifact_id, claim_id, position),
  FOREIGN KEY (artifact_id, tenant_id, claim_id)
    REFERENCES agent.workflow_harvest_claims(artifact_id, tenant_id, claim_id) ON DELETE CASCADE
);

ALTER TABLE agent.workflow_harvest_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent.workflow_harvest_claims FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_workflow_harvest_claims ON agent.workflow_harvest_claims
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer);

ALTER TABLE agent.workflow_claim_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent.workflow_claim_evidence FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_workflow_claim_evidence ON agent.workflow_claim_evidence
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agent_worker_role') THEN
    GRANT SELECT, INSERT ON agent.workflow_harvest_claims, agent.workflow_claim_evidence TO agent_worker_role;
  END IF;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE WARNING 'DBA must grant Harvest Database Writer permissions to agent_worker_role';
END $$;
