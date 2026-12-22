-- DBA-operated, after Agent Studio migrations. Never run as part of CMS startup.
-- Provision a distinct LOGIN separately. Assign one tenant in the identity table
-- and grant only agent_regular_worker_role to that login after IAM/DB review.
BEGIN;
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'agent_regular_worker_role') THEN
    CREATE ROLE agent_regular_worker_role NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS agent.regular_worker_identities (
  login_oid oid PRIMARY KEY,
  tenant_id integer NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE
);
REVOKE ALL ON TABLE agent.regular_worker_identities FROM PUBLIC, agent_regular_worker_role;

CREATE OR REPLACE FUNCTION agent.regular_worker_tenant()
RETURNS integer LANGUAGE sql SECURITY DEFINER STABLE SET search_path = pg_catalog AS $$
  SELECT tenant_id FROM agent.regular_worker_identities WHERE login_oid = session_user::regrole::oid
$$;
REVOKE ALL ON FUNCTION agent.regular_worker_tenant() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION agent.regular_worker_tenant() TO agent_regular_worker_role;
GRANT USAGE ON SCHEMA agent TO agent_regular_worker_role;
GRANT SELECT ON agent.agents, agent.agent_versions, agent.tool_registry TO agent_regular_worker_role;
GRANT SELECT, UPDATE ON agent.execution_jobs TO agent_regular_worker_role;
GRANT SELECT, INSERT, UPDATE ON agent.execution_steps, agent.outbox_events TO agent_regular_worker_role;
GRANT SELECT, INSERT ON agent.execution_results, agent.execution_logs, agent.processed_events TO agent_regular_worker_role;

-- Keep the CMS's existing FORCE RLS policies. A Worker session must satisfy
-- those policies AND the tenant bound to its original database login.
DO $$ DECLARE rel text; BEGIN
  FOREACH rel IN ARRAY ARRAY['agents', 'agent_versions', 'execution_jobs', 'execution_steps',
    'execution_results', 'execution_logs', 'outbox_events', 'processed_events'] LOOP
    IF NOT EXISTS (SELECT FROM pg_class WHERE oid = format('agent.%I', rel)::regclass
      AND relrowsecurity AND relforcerowsecurity) THEN
      RAISE EXCEPTION 'FORCE RLS is required on agent.%', rel;
    END IF;
    EXECUTE format('DROP POLICY IF EXISTS agent_regular_worker_tenant ON agent.%I', rel);
    EXECUTE format('CREATE POLICY agent_regular_worker_tenant ON agent.%I AS RESTRICTIVE TO agent_regular_worker_role
      USING (tenant_id = agent.regular_worker_tenant()) WITH CHECK (tenant_id = agent.regular_worker_tenant())', rel);
  END LOOP;
END $$;
COMMIT;
