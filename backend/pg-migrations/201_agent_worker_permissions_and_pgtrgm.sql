-- Migration 201: Least-Privilege Worker Permissions & pg_trgm Setup
-- Safe for both privileged (postgres/CI) and least-privilege app DB roles:
--   * pg_trgm index is always created (pg_trgm is a trusted extension).
--   * agent_worker_role creation/grants run when CREATEROLE privilege is
--     available; otherwise a clear WARNING directs DBAs to run
--     backend/src/db/pg-privileged/agent_worker_role.sql.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS idx_claims_claim_text_trgm
  ON public.claims USING gin (claim_text gin_trgm_ops);

DO $$
DECLARE
  v_role_exists boolean := false;
BEGIN
  SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agent_worker_role') INTO v_role_exists;
  IF NOT v_role_exists THEN
    BEGIN
      CREATE ROLE agent_worker_role NOLOGIN;
      v_role_exists := true;
    EXCEPTION
      WHEN insufficient_privilege THEN
        RAISE WARNING 'insufficient_privilege to CREATE ROLE agent_worker_role; DBA must execute backend/src/db/pg-privileged/agent_worker_role.sql';
    END;
  END IF;

  IF v_role_exists THEN
    BEGIN
      REVOKE ALL ON SCHEMA public FROM agent_worker_role;
      REVOKE ALL ON ALL TABLES IN SCHEMA public FROM agent_worker_role;
      REVOKE ALL ON SCHEMA agent FROM agent_worker_role;
      REVOKE ALL ON ALL TABLES IN SCHEMA agent FROM agent_worker_role;

      GRANT USAGE ON SCHEMA agent TO agent_worker_role;

      GRANT SELECT ON
        agent.agents,
        agent.agent_versions,
        agent.tool_registry,
        agent.feature_agent_bindings,
        agent.model_aliases,
        agent.prompts,
        agent.v_claims,
        agent.v_pi_sections
      TO agent_worker_role;

      GRANT SELECT, INSERT, UPDATE ON
        agent.execution_jobs,
        agent.execution_steps,
        agent.execution_results,
        agent.approval_tasks,
        agent.outbox_events,
        agent.processed_events
      TO agent_worker_role;

      GRANT SELECT, INSERT ON agent.execution_logs TO agent_worker_role;
    EXCEPTION
      WHEN insufficient_privilege THEN
        RAISE WARNING 'insufficient_privilege to GRANT agent_worker_role permissions; DBA must execute backend/src/db/pg-privileged/agent_worker_role.sql';
    END;
  END IF;
END
$$;
