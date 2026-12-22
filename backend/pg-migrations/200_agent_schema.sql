-- Migration 196: CMS Agent Studio PostgreSQL Foundation (`agent` schema)
-- Authoritative implementation of the 13 approved `agent.*` tables, tenant boundaries,
-- published-version immutability, worker lease/fencing columns, checkpoints, outbox,
-- event deduplication, and read-only CMS reference views.
--
-- Notes:
-- 1. Uses `integer` FKs for existing CMS `public.*` tables (verified against 001_baseline.sql).
-- 2. Uses `uuid` PKs (`gen_random_uuid()`, built-in PostgreSQL 13+) for `agent.*` tables.
-- 3. Intentionally avoids `CREATE TABLE IF NOT EXISTS` so incompatible existing definitions
--    fail loudly instead of being silently concealed.
-- 4. Unresolved design items (e.g., approval rejection/expiry job outcome policy) are
--    marked explicitly and not silently hardcoded.

CREATE SCHEMA IF NOT EXISTS agent;

-- ---------------------------------------------------------------------------
-- 1. agent.agents
-- ---------------------------------------------------------------------------
CREATE TABLE agent.agents (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   integer NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  slug        text NOT NULL CHECK (slug ~ '^[a-z][a-z0-9-]{0,127}$'),
  name        text NOT NULL,
  description text,
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by  integer NOT NULL REFERENCES public.users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, slug),
  UNIQUE (id, tenant_id)
);

-- ---------------------------------------------------------------------------
-- 2. agent.agent_versions (immutable once published)
-- ---------------------------------------------------------------------------
CREATE TABLE agent.agent_versions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    integer NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  agent_id     uuid NOT NULL,
  version      integer NOT NULL CHECK (version >= 1),
  status       text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'deprecated')),
  yaml_spec    text NOT NULL,
  spec_json    jsonb NOT NULL,
  spec_sha256  text NOT NULL,
  published_at timestamptz,
  published_by integer REFERENCES public.users(id),
  created_by   integer NOT NULL REFERENCES public.users(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agent_id, tenant_id) REFERENCES agent.agents(id, tenant_id) ON DELETE CASCADE,
  UNIQUE (agent_id, version),
  UNIQUE (id, tenant_id),
  CHECK (status <> 'published' OR published_at IS NOT NULL)
);

CREATE OR REPLACE FUNCTION agent.enforce_published_version_immutability()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.status = 'published' THEN
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION 'Published agent_versions row (%) cannot be deleted', OLD.id;
    END IF;
    IF NEW.id           IS DISTINCT FROM OLD.id
       OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.agent_id  IS DISTINCT FROM OLD.agent_id
       OR NEW.version   IS DISTINCT FROM OLD.version
       OR NEW.yaml_spec IS DISTINCT FROM OLD.yaml_spec
       OR NEW.spec_json IS DISTINCT FROM OLD.spec_json
       OR NEW.spec_sha256 IS DISTINCT FROM OLD.spec_sha256
       OR NEW.published_at IS DISTINCT FROM OLD.published_at
       OR NEW.published_by IS DISTINCT FROM OLD.published_by
       OR NEW.created_by   IS DISTINCT FROM OLD.created_by
       OR NEW.created_at   IS DISTINCT FROM OLD.created_at
       OR NEW.status NOT IN ('published', 'deprecated')
    THEN
      RAISE EXCEPTION 'Published agent_versions row (%) is immutable (only published -> deprecated allowed)', OLD.id;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_agent_versions_immutable
BEFORE UPDATE OR DELETE ON agent.agent_versions
FOR EACH ROW EXECUTE FUNCTION agent.enforce_published_version_immutability();

-- ---------------------------------------------------------------------------
-- 3. agent.tool_registry (versioned immutable tool contract metadata)
-- ---------------------------------------------------------------------------
CREATE TABLE agent.tool_registry (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name            text NOT NULL CHECK (name ~ '^[a-z][a-z0-9_]*$'),
  version         text NOT NULL CHECK (version ~ '^\d+\.\d+\.\d+$'),
  description     text NOT NULL,
  uses_llm        boolean NOT NULL DEFAULT false,
  timeout_seconds integer NOT NULL DEFAULT 300 CHECK (timeout_seconds > 0),
  input_schema    jsonb NOT NULL,
  output_schema   jsonb NOT NULL,
  config_schema   jsonb,
  metadata_sha256 text NOT NULL,
  is_active       boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (name, version)
);

CREATE OR REPLACE FUNCTION agent.enforce_tool_registry_immutability()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.name            IS DISTINCT FROM OLD.name
     OR NEW.version      IS DISTINCT FROM OLD.version
     OR NEW.description  IS DISTINCT FROM OLD.description
     OR NEW.uses_llm     IS DISTINCT FROM OLD.uses_llm
     OR NEW.input_schema IS DISTINCT FROM OLD.input_schema
     OR NEW.output_schema IS DISTINCT FROM OLD.output_schema
     OR NEW.config_schema IS DISTINCT FROM OLD.config_schema
     OR NEW.metadata_sha256 IS DISTINCT FROM OLD.metadata_sha256
  THEN
    RAISE EXCEPTION 'Tool registry contract %@% is immutable; publish a new version instead', OLD.name, OLD.version;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_tool_registry_immutable
BEFORE UPDATE ON agent.tool_registry
FOR EACH ROW EXECUTE FUNCTION agent.enforce_tool_registry_immutability();

-- ---------------------------------------------------------------------------
-- 4. agent.feature_agent_bindings
-- ---------------------------------------------------------------------------
CREATE TABLE agent.feature_agent_bindings (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        integer NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  feature_key      text NOT NULL CHECK (feature_key ~ '^[a-z][a-z0-9_]{0,127}$'),
  agent_id         uuid NOT NULL,
  agent_version_id uuid NOT NULL,
  is_active        boolean NOT NULL DEFAULT true,
  created_by       integer NOT NULL REFERENCES public.users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agent_id, tenant_id) REFERENCES agent.agents(id, tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (agent_version_id, tenant_id) REFERENCES agent.agent_versions(id, tenant_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX idx_fab_active_tenant_feature
  ON agent.feature_agent_bindings (tenant_id, feature_key)
  WHERE is_active = true;

-- ---------------------------------------------------------------------------
-- 5. agent.model_aliases
-- ---------------------------------------------------------------------------
CREATE TABLE agent.model_aliases (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        integer REFERENCES public.tenants(id) ON DELETE CASCADE,
  alias            text NOT NULL,
  version          integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  provider         text NOT NULL DEFAULT 'anthropic',
  model_id         text NOT NULL,
  max_tokens_limit integer CHECK (max_tokens_limit IS NULL OR max_tokens_limit > 0),
  is_active        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX idx_model_aliases_global_unique
  ON agent.model_aliases (alias, version)
  WHERE tenant_id IS NULL;

CREATE UNIQUE INDEX idx_model_aliases_tenant_unique
  ON agent.model_aliases (tenant_id, alias, version)
  WHERE tenant_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 6. agent.prompts
-- ---------------------------------------------------------------------------
CREATE TABLE agent.prompts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        integer REFERENCES public.tenants(id) ON DELETE CASCADE,
  prompt_key       text NOT NULL,
  version          integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  system_prompt    text NOT NULL,
  variables_schema jsonb,
  prompt_sha256    text NOT NULL,
  is_active        boolean NOT NULL DEFAULT true,
  created_by       integer REFERENCES public.users(id),
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX idx_prompts_global_unique
  ON agent.prompts (prompt_key, version)
  WHERE tenant_id IS NULL;

CREATE UNIQUE INDEX idx_prompts_tenant_unique
  ON agent.prompts (tenant_id, prompt_key, version)
  WHERE tenant_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 7. agent.execution_jobs
-- ---------------------------------------------------------------------------
CREATE TABLE agent.execution_jobs (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           integer NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  agent_id            uuid NOT NULL,
  agent_version_id    uuid NOT NULL,
  feature_key         text NOT NULL,
  idempotency_key     text NOT NULL,
  triggered_by        integer REFERENCES public.users(id),
  document_id         integer REFERENCES public.documents(id) ON DELETE SET NULL,
  document_version_id integer REFERENCES public.document_versions(id) ON DELETE SET NULL,
  brand_id            integer REFERENCES public.brands(id) ON DELETE SET NULL,
  input_manifest      jsonb NOT NULL,
  inputs_ref          text,
  pinned              jsonb NOT NULL DEFAULT '{}'::jsonb,
  trigger_type        text,
  -- COMPLETING: worker finished and wrote authoritative result, awaiting CMS finalization.
  status              text NOT NULL DEFAULT 'PENDING'
                      CHECK (status IN ('PENDING', 'QUEUED', 'RUNNING', 'WAITING_APPROVAL', 'RESUMING', 'COMPLETING', 'COMPLETED', 'DONE', 'FAILED', 'REJECTED', 'EXPIRED', 'CANCELLED')),
  attempt             integer NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  max_attempts        integer NOT NULL DEFAULT 3 CHECK (max_attempts >= 1),
  worker_id           text,
  lease_token         uuid,
  lease_expires_at    timestamptz,
  heartbeat_at        timestamptz,
  fencing_token       bigint NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
  next_retry_at       timestamptz,
  error_code          text,
  error_message       text,
  error_retryable     boolean,
  started_at          timestamptz,
  completed_at        timestamptz,
  finalized_at        timestamptz,
  import_status       text NOT NULL DEFAULT 'not_started'
                      CHECK (import_status IN ('not_started', 'pending_review', 'imported', 'skipped', 'failed')),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agent_id, tenant_id) REFERENCES agent.agents(id, tenant_id) ON DELETE RESTRICT,
  FOREIGN KEY (agent_version_id, tenant_id) REFERENCES agent.agent_versions(id, tenant_id) ON DELETE RESTRICT,
  UNIQUE (tenant_id, idempotency_key),
  UNIQUE (id, tenant_id)
);

CREATE INDEX idx_exec_jobs_lease ON agent.execution_jobs (status, lease_expires_at);
CREATE INDEX idx_exec_jobs_tenant_status ON agent.execution_jobs (tenant_id, status, created_at DESC);
CREATE INDEX idx_exec_jobs_document ON agent.execution_jobs (document_id) WHERE document_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 8. agent.execution_steps (checkpoints)
-- ---------------------------------------------------------------------------
CREATE TABLE agent.execution_steps (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           integer NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  job_id              uuid NOT NULL,
  step_id             text NOT NULL,
  step_index          integer NOT NULL CHECK (step_index >= 0),
  tool_name           text NOT NULL,
  tool_version        text NOT NULL,
  attempt             integer NOT NULL DEFAULT 1 CHECK (attempt >= 1),
  fencing_token       bigint NOT NULL CHECK (fencing_token >= 0),
  status              text NOT NULL CHECK (status IN ('RUNNING', 'COMPLETED', 'SKIPPED', 'WAITING_APPROVAL', 'FAILED')),
  input_payload       jsonb,
  output_payload      jsonb,
  output_artifact_key text,
  error_payload       jsonb,
  started_at          timestamptz NOT NULL DEFAULT now(),
  completed_at        timestamptz,
  FOREIGN KEY (job_id, tenant_id) REFERENCES agent.execution_jobs(id, tenant_id) ON DELETE CASCADE,
  UNIQUE (job_id, step_id)
);

CREATE INDEX idx_exec_steps_job ON agent.execution_steps (job_id, step_index);

-- ---------------------------------------------------------------------------
-- 9. agent.execution_results (exactly one authoritative result per job)
-- ---------------------------------------------------------------------------
CREATE TABLE agent.execution_results (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           integer NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  job_id              uuid NOT NULL,
  outcome             text NOT NULL CHECK (outcome IN ('COMPLETED', 'FAILED', 'CANCELLED')),
  result_payload      jsonb,
  result_artifact_key text,
  result_sha256       text,
  import_status       text NOT NULL DEFAULT 'pending'
                      CHECK (import_status IN ('pending', 'imported', 'rejected', 'not_applicable')),
  imported_at         timestamptz,
  imported_by         integer REFERENCES public.users(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (job_id, tenant_id) REFERENCES agent.execution_jobs(id, tenant_id) ON DELETE CASCADE,
  UNIQUE (job_id)
);

CREATE INDEX idx_exec_results_tenant ON agent.execution_results (tenant_id, import_status, created_at DESC);

-- ---------------------------------------------------------------------------
-- 10. agent.execution_logs
-- ---------------------------------------------------------------------------
CREATE TABLE agent.execution_logs (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  integer NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  job_id     uuid NOT NULL,
  step_id    text,
  level      text NOT NULL CHECK (level IN ('DEBUG', 'INFO', 'WARN', 'ERROR')),
  event_code text NOT NULL,
  message    text NOT NULL,
  metadata   jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (job_id, tenant_id) REFERENCES agent.execution_jobs(id, tenant_id) ON DELETE CASCADE
);

CREATE INDEX idx_exec_logs_job ON agent.execution_logs (job_id, created_at);

-- ---------------------------------------------------------------------------
-- 11. agent.approval_tasks
-- NOTE: Rejection/expiry workflow continuation vs termination policy remains
-- pending joint SME and Pursotham confirmation.
-- ---------------------------------------------------------------------------
CREATE TABLE agent.approval_tasks (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         integer NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  job_id            uuid NOT NULL,
  step_id           text NOT NULL,
  status            text NOT NULL DEFAULT 'PENDING'
                    CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'EXPIRED', 'CANCELLED')),
  eligible_roles    jsonb NOT NULL DEFAULT '[]'::jsonb,
  eligible_user_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  request_payload   jsonb NOT NULL,
  decision_payload  jsonb,
  decision_comment  text,
  decided_by        integer REFERENCES public.users(id),
  decided_at        timestamptz,
  expires_at        timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (job_id, tenant_id) REFERENCES agent.execution_jobs(id, tenant_id) ON DELETE CASCADE,
  UNIQUE (job_id, step_id)
);

CREATE INDEX idx_approval_tasks_tenant_status ON agent.approval_tasks (tenant_id, status, expires_at);

-- ---------------------------------------------------------------------------
-- 12. agent.outbox_events (transactional outbox for SQS start/resume/done)
-- ---------------------------------------------------------------------------
CREATE TABLE agent.outbox_events (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       integer NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  job_id          uuid NOT NULL,
  queue           text NOT NULL DEFAULT 'agent-requests' CHECK (queue IN ('agent-requests', 'agent-responses')),
  event_type      text NOT NULL CHECK (event_type IN ('start', 'resume', 'done')),
  payload         jsonb NOT NULL,
  status          text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'DISPATCHED', 'FAILED')),
  attempts        integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  published_at    timestamptz,
  dispatched_at   timestamptz,
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (job_id, tenant_id) REFERENCES agent.execution_jobs(id, tenant_id) ON DELETE CASCADE
);

CREATE INDEX idx_outbox_due ON agent.outbox_events (queue, status, next_attempt_at) WHERE published_at IS NULL;
CREATE INDEX idx_outbox_job ON agent.outbox_events (job_id, event_type);

-- ---------------------------------------------------------------------------
-- 13. agent.processed_events (SQS consumer deduplication)
-- ---------------------------------------------------------------------------
CREATE TABLE agent.processed_events (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id     text NOT NULL,
  consumer     text NOT NULL,
  tenant_id    integer REFERENCES public.tenants(id) ON DELETE CASCADE,
  job_id       uuid,
  event_type   text NOT NULL CHECK (event_type IN ('start', 'resume', 'done')),
  processed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (event_id, consumer)
);

CREATE INDEX idx_processed_events_job ON agent.processed_events (job_id) WHERE job_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Explicit tenant isolation (Row-Level Security)
-- ---------------------------------------------------------------------------
ALTER TABLE agent.agents ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent.agent_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent.feature_agent_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent.model_aliases ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent.prompts ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent.execution_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent.execution_steps ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent.execution_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent.execution_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent.approval_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent.outbox_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent.processed_events ENABLE ROW LEVEL SECURITY;

ALTER TABLE agent.agents FORCE ROW LEVEL SECURITY;
ALTER TABLE agent.agent_versions FORCE ROW LEVEL SECURITY;
ALTER TABLE agent.feature_agent_bindings FORCE ROW LEVEL SECURITY;
ALTER TABLE agent.model_aliases FORCE ROW LEVEL SECURITY;
ALTER TABLE agent.prompts FORCE ROW LEVEL SECURITY;
ALTER TABLE agent.execution_jobs FORCE ROW LEVEL SECURITY;
ALTER TABLE agent.execution_steps FORCE ROW LEVEL SECURITY;
ALTER TABLE agent.execution_results FORCE ROW LEVEL SECURITY;
ALTER TABLE agent.execution_logs FORCE ROW LEVEL SECURITY;
ALTER TABLE agent.approval_tasks FORCE ROW LEVEL SECURITY;
ALTER TABLE agent.outbox_events FORCE ROW LEVEL SECURITY;
ALTER TABLE agent.processed_events FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_agents ON agent.agents
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer);

CREATE POLICY tenant_isolation_agent_versions ON agent.agent_versions
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer);

CREATE POLICY tenant_isolation_fab ON agent.feature_agent_bindings
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer);

CREATE POLICY tenant_isolation_model_aliases ON agent.model_aliases
  USING (tenant_id IS NULL OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer);

CREATE POLICY tenant_isolation_prompts ON agent.prompts
  USING (tenant_id IS NULL OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer);

CREATE POLICY tenant_isolation_exec_jobs ON agent.execution_jobs
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer);

CREATE POLICY tenant_isolation_exec_steps ON agent.execution_steps
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer);

CREATE POLICY tenant_isolation_exec_results ON agent.execution_results
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer);

CREATE POLICY tenant_isolation_exec_logs ON agent.execution_logs
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer);

CREATE POLICY tenant_isolation_approval_tasks ON agent.approval_tasks
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer);

CREATE POLICY tenant_isolation_outbox_events ON agent.outbox_events
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer);

CREATE POLICY tenant_isolation_processed_events ON agent.processed_events
  USING (tenant_id IS NULL OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer)
  WITH CHECK (tenant_id IS NULL OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer);

-- ---------------------------------------------------------------------------
-- Scoped Read-Only CMS Reference Views
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW agent.v_claims AS
SELECT
  c.id,
  c.tenant_id,
  c.claim_text,
  c.claim_type,
  c.brand_id,
  c.molecule_id,
  c.approval_status,
  c.version
FROM public.claims c
WHERE c.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer;

CREATE OR REPLACE VIEW agent.v_pi_sections AS
SELECT
  ps.id AS pi_section_id,
  ps.tenant_id,
  ps.pi_document_id,
  pd.brand_id,
  pd.country_code,
  pd.version AS pi_version,
  pd.status AS pi_status,
  ps.section_name,
  ps.section_code,
  ps.content,
  ps.ordinal
FROM public.pi_sections ps
JOIN public.pi_documents pd
  ON pd.id = ps.pi_document_id
 AND pd.tenant_id = ps.tenant_id
WHERE ps.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::integer;
