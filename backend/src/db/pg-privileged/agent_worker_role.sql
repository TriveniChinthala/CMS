-- Privileged provisioning companion to integrated CMS migrations 200/201/202.
-- Run as the responsible DBA after integrated 200_agent_schema.sql and 201/202.
-- Confirm existing agent_worker_role is NOSUPERUSER/NOBYPASSRLS before granting to a restricted login.
-- Standalone 196/197 are historical references and must not be applied alongside integrated CMS SQL.

-- 1. Enable pg_trgm for duplicate_check PostgreSQL similarity queries (requires extension privilege).
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS idx_claims_claim_text_trgm
  ON public.claims USING gin (claim_text gin_trgm_ops);

-- 2. Least-privilege worker role (cannot modify CMS business claims, PI documents, or documents).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agent_worker_role') THEN
    CREATE ROLE agent_worker_role NOLOGIN;
  END IF;
END
$$;

REVOKE ALL ON SCHEMA public FROM agent_worker_role;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM agent_worker_role;
REVOKE ALL ON SCHEMA agent FROM agent_worker_role;
REVOKE ALL ON ALL TABLES IN SCHEMA agent FROM agent_worker_role;

GRANT USAGE ON SCHEMA agent TO agent_worker_role;

-- Read-only definitions & scoped CMS views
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

-- Worker execution lifecycle tables (never DELETE on jobs/results/logs)
GRANT SELECT, INSERT, UPDATE ON
  agent.execution_jobs,
  agent.execution_steps,
  agent.execution_results,
  agent.approval_tasks,
  agent.outbox_events,
  agent.processed_events
TO agent_worker_role;

GRANT SELECT, INSERT ON agent.execution_logs TO agent_worker_role;
