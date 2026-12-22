-- REVIEW ONLY. Stop/drain worker and preserve queues/events/results before DBA use.
BEGIN;
DO $$ BEGIN
 IF current_database() !~ '^cms_agent_[a-z0-9_]+_test$' OR
    current_setting('cms.agent_resolver_approval',true) IS DISTINCT FROM 'DBA_APPROVED_FOR_INTEGRATION' THEN
   RAISE EXCEPTION 'Isolated integration database and explicit DBA approval marker required'; END IF;
 IF EXISTS(SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.roleid WHERE r.rolname='agent_request_resolver_owner_proposed') THEN
   RAISE EXCEPTION 'Unexpected role membership: review before rollback'; END IF;
END $$;
REVOKE EXECUTE ON FUNCTION agent.resolve_worker_request_proposed(uuid,uuid,text) FROM agent_worker_role;
REVOKE EXECUTE ON FUNCTION agent.worker_scan_tenants_proposed(text,integer,integer) FROM agent_worker_role;
DROP FUNCTION agent.resolve_worker_request_proposed(uuid,uuid,text);
DROP FUNCTION agent.worker_scan_tenants_proposed(text,integer,integer);
DROP POLICY proposed_resolver_jobs_metadata ON agent.execution_jobs;
DROP POLICY proposed_resolver_outbox_metadata ON agent.outbox_events;
REVOKE SELECT (id,tenant_id,status,lease_expires_at,next_retry_at) ON agent.execution_jobs FROM agent_request_resolver_owner_proposed;
REVOKE SELECT (id,tenant_id,job_id,queue,event_type,payload,published_at,status) ON agent.outbox_events FROM agent_request_resolver_owner_proposed;
REVOKE USAGE ON SCHEMA agent FROM agent_request_resolver_owner_proposed;
DROP ROLE agent_request_resolver_owner_proposed;
-- No CASCADE,DROP OWNED,RLS removal,base worker grant changes or business data deletion.
COMMIT;
