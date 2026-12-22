-- DBA-operated after agent_regular_worker.sql. No direct model, prompt or credential grants.
BEGIN;
CREATE OR REPLACE FUNCTION agent.regular_worker_provider_rows(
  requested_job uuid, requested_lease uuid, requested_fence bigint, requested_worker text
) RETURNS jsonb LANGUAGE sql SECURITY DEFINER STABLE SET search_path=pg_catalog AS $$
  SELECT jsonb_build_object(
    'models', COALESCE((SELECT jsonb_agg(jsonb_build_object('id',m.id,'tenant_id',m.tenant_id,
      'alias',m.alias,'version',m.version,'provider',m.provider,'model_id',m.model_id,'max_tokens_limit',m.max_tokens_limit))
      FROM agent.model_aliases m JOIN jsonb_each(j.pinned->'models') p ON m.id::text=p.value->>'row_id'
      WHERE m.is_active AND (m.tenant_id IS NULL OR m.tenant_id=j.tenant_id)), '[]'::jsonb),
    'prompts', COALESCE((SELECT jsonb_agg(jsonb_build_object('id',m.id,'tenant_id',m.tenant_id,
      'prompt_key',m.prompt_key,'version',m.version,'system_prompt',m.system_prompt,'prompt_sha256',m.prompt_sha256))
      FROM agent.prompts m JOIN jsonb_each(j.pinned->'prompts') p ON m.id::text=p.value->>'row_id'
      WHERE m.is_active AND (m.tenant_id IS NULL OR m.tenant_id=j.tenant_id)), '[]'::jsonb))
  FROM agent.execution_jobs j WHERE j.id=requested_job AND j.tenant_id=agent.regular_worker_tenant()
    AND j.lease_token=requested_lease AND j.fencing_token=requested_fence AND j.worker_id=requested_worker
    AND j.status='RUNNING' AND j.lease_expires_at>statement_timestamp()
$$;
REVOKE ALL ON FUNCTION agent.regular_worker_provider_rows(uuid,uuid,bigint,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION agent.regular_worker_provider_rows(uuid,uuid,bigint,text) TO agent_regular_worker_role;
COMMIT;
