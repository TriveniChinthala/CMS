-- Preserve sealed workflow versions after deprecation and enforce parent identity.
CREATE OR REPLACE FUNCTION agent.enforce_published_version_immutability()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.status IN ('published', 'deprecated') THEN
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
       OR (OLD.status = 'deprecated' AND NEW.status <> 'deprecated')
    THEN
      RAISE EXCEPTION 'Published agent_versions row (%) is immutable (only published -> deprecated allowed)', OLD.id;
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;


ALTER TABLE agent.agent_versions ADD CONSTRAINT uq_agent_version_parent UNIQUE(id,agent_id,tenant_id);
ALTER TABLE agent.execution_jobs ADD CONSTRAINT fk_job_version_parent FOREIGN KEY(agent_version_id,agent_id,tenant_id) REFERENCES agent.agent_versions(id,agent_id,tenant_id);
ALTER TABLE agent.feature_agent_bindings ADD CONSTRAINT fk_binding_version_parent FOREIGN KEY(agent_version_id,agent_id,tenant_id) REFERENCES agent.agent_versions(id,agent_id,tenant_id);
