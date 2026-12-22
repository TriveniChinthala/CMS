-- REVIEW ONLY. Manual DBA/security approval required; never an automatic migration.
-- Authorized isolated integration database only. No installation has been performed.
BEGIN;
DO $$ BEGIN
 IF current_database() !~ '^cms_agent_[a-z0-9_]+_test$' OR
    current_setting('cms.agent_resolver_approval',true) IS DISTINCT FROM 'DBA_APPROVED_FOR_INTEGRATION' THEN
   RAISE EXCEPTION 'Isolated integration database and explicit DBA approval marker required';
 END IF;
END $$;
CREATE ROLE agent_request_resolver_owner_proposed NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
GRANT USAGE ON SCHEMA agent TO agent_request_resolver_owner_proposed;
-- Metadata only: this owner cannot read inputs, results, business data or write jobs.
GRANT SELECT (id,tenant_id,status,lease_expires_at,next_retry_at) ON agent.execution_jobs TO agent_request_resolver_owner_proposed;
GRANT SELECT (id,tenant_id,job_id,queue,event_type,payload,published_at,status) ON agent.outbox_events TO agent_request_resolver_owner_proposed;
-- Explicit narrowly owned cross-tenant metadata policy, NOT a worker RLS bypass.
-- No worker membership in this owner role. FORCE RLS remains enabled.
CREATE POLICY proposed_resolver_jobs_metadata ON agent.execution_jobs FOR SELECT TO agent_request_resolver_owner_proposed USING (true);
CREATE POLICY proposed_resolver_outbox_metadata ON agent.outbox_events FOR SELECT TO agent_request_resolver_owner_proposed USING (true);
CREATE FUNCTION agent.resolve_worker_request_proposed(p_event uuid,p_job uuid,p_type text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE found_tenant integer;
BEGIN
  IF p_type IS NULL OR p_type NOT IN ('start','resume') THEN
    RAISE EXCEPTION 'Unsupported request event' USING ERRCODE='22023';
  END IF;
  SELECT e.tenant_id INTO found_tenant
    FROM agent.outbox_events e JOIN agent.execution_jobs j ON j.id=e.job_id AND j.tenant_id=e.tenant_id
    WHERE e.id=p_event AND e.job_id=p_job AND e.queue='agent-requests' AND e.event_type=p_type
      AND e.payload->>'event_id'=p_event::text AND e.payload->>'job_id'=p_job::text AND e.payload->>'type'=p_type;
  -- Do not require published_at: send-before-mark crash can deliver before the publisher commits its marker.
  -- Do not require current job state: legitimate duplicate deliveries must resolve for durable worker dedup.
  RAISE LOG 'agent resolver caller=% event=% job=% type=% matched=%',session_user,p_event,p_job,p_type,found_tenant IS NOT NULL;
  RETURN found_tenant; -- NULL means reject/retain; never guess a tenant.
END $$;
CREATE FUNCTION agent.worker_scan_tenants_proposed(p_purpose text,p_after integer DEFAULT 0,p_limit integer DEFAULT 100)
RETURNS TABLE(tenant_id integer) LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF p_limit IS NULL OR p_limit<1 OR p_limit>200 OR p_after IS NULL OR p_after<0 THEN
   RAISE EXCEPTION 'Invalid bounded cursor' USING ERRCODE='22023'; END IF;
 IF p_purpose='recovery' THEN
   RETURN QUERY SELECT DISTINCT j.tenant_id FROM agent.execution_jobs j WHERE j.tenant_id>p_after
    AND (j.status IN ('PENDING','QUEUED') OR (j.status IN ('RUNNING','RESUMING') AND j.lease_expires_at<=now()))
    ORDER BY j.tenant_id LIMIT p_limit;
 ELSIF p_purpose='responses' THEN
   RETURN QUERY SELECT DISTINCT e.tenant_id FROM agent.outbox_events e WHERE e.tenant_id>p_after
    AND e.queue='agent-responses' AND e.event_type='done' AND e.status='PENDING' AND e.published_at IS NULL
    ORDER BY e.tenant_id LIMIT p_limit;
 ELSE RAISE EXCEPTION 'Unsupported scan purpose' USING ERRCODE='22023'; END IF;
 RAISE LOG 'agent scan caller=% purpose=% after=% limit=%',session_user,p_purpose,p_after,p_limit;
END $$;
REVOKE ALL ON FUNCTION agent.resolve_worker_request_proposed(uuid,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION agent.worker_scan_tenants_proposed(text,integer,integer) FROM PUBLIC;
-- Ownership transfer requires temporary schema CREATE; remove immediately afterwards.
GRANT CREATE ON SCHEMA agent TO agent_request_resolver_owner_proposed;
ALTER FUNCTION agent.resolve_worker_request_proposed(uuid,uuid,text) OWNER TO agent_request_resolver_owner_proposed;
ALTER FUNCTION agent.worker_scan_tenants_proposed(text,integer,integer) OWNER TO agent_request_resolver_owner_proposed;
REVOKE CREATE ON SCHEMA agent FROM agent_request_resolver_owner_proposed;
GRANT EXECUTE ON FUNCTION agent.resolve_worker_request_proposed(uuid,uuid,text) TO agent_worker_role;
GRANT EXECUTE ON FUNCTION agent.worker_scan_tenants_proposed(text,integer,integer) TO agent_worker_role;

COMMIT;
