-- DBA-operated after agent_regular_worker.sql and agent_regular_pi_result_contract.sql.
-- The Worker can create pending tasks and read decisions. CMS retains all decision writes.
BEGIN;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid='agent.approval_tasks'::regclass
     AND relrowsecurity AND relforcerowsecurity) THEN
    RAISE EXCEPTION 'FORCE RLS is required for regular Harvest approvals';
  END IF;
END $$;
GRANT SELECT ON agent.approval_tasks TO agent_regular_worker_role;
GRANT INSERT (tenant_id,job_id,step_id,eligible_roles,eligible_user_ids,request_payload,expires_at)
  ON agent.approval_tasks TO agent_regular_worker_role;
DROP POLICY IF EXISTS agent_regular_worker_tenant ON agent.approval_tasks;
CREATE POLICY agent_regular_worker_tenant ON agent.approval_tasks AS RESTRICTIVE TO agent_regular_worker_role
  USING (tenant_id=agent.regular_worker_tenant() AND EXISTS (
    SELECT 1 FROM agent.execution_jobs j WHERE (j.id,j.tenant_id)=(approval_tasks.job_id,approval_tasks.tenant_id)
      AND j.feature_key='harvest_claims' AND (j.pinned->'tools') ? 'human_approval@1.0.0'))
  WITH CHECK (tenant_id=agent.regular_worker_tenant() AND status='PENDING' AND EXISTS (
    SELECT 1 FROM agent.execution_jobs j WHERE (j.id,j.tenant_id)=(approval_tasks.job_id,approval_tasks.tenant_id)
      AND j.feature_key='harvest_claims' AND (j.pinned->'tools') ? 'human_approval@1.0.0'
      AND j.status='RUNNING' AND j.lease_expires_at>clock_timestamp()));
COMMIT;
