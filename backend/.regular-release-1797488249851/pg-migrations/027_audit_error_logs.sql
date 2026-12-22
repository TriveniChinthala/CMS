-- 027 — Enterprise audit log + error log.
--
-- Extends system_audit_log with tenant-scoped, searchable columns; adds
-- system_error_log, audit_outbox, audit_settings, audit_event_catalog, and
-- per-tenant log-access flags (default OFF — tenant UI must not reveal the
-- feature until a super-admin enables it).
--
-- Hash-chain payload columns are intentionally UNCHANGED so existing
-- row_hash values stay valid. Chaining stays a one-time UPDATE of
-- prev_hash/row_hash only; the no-update trigger is rewritten to list every
-- new column as immutable.

-- ---------------------------------------------------------------------------
-- system_audit_log — new columns
-- ---------------------------------------------------------------------------
ALTER TABLE system_audit_log ADD COLUMN IF NOT EXISTS tenant_id integer;
ALTER TABLE system_audit_log ADD COLUMN IF NOT EXISTS occurred_at timestamptz;
ALTER TABLE system_audit_log ADD COLUMN IF NOT EXISTS actor_username text;
ALTER TABLE system_audit_log ADD COLUMN IF NOT EXISTS actor_display_name text;
ALTER TABLE system_audit_log ADD COLUMN IF NOT EXISTS actor_role text;
ALTER TABLE system_audit_log ADD COLUMN IF NOT EXISTS module text;
ALTER TABLE system_audit_log ADD COLUMN IF NOT EXISTS entity_type text;
ALTER TABLE system_audit_log ADD COLUMN IF NOT EXISTS entity_id text;
ALTER TABLE system_audit_log ADD COLUMN IF NOT EXISTS entity_label text;
ALTER TABLE system_audit_log ADD COLUMN IF NOT EXISTS changed_fields jsonb;
ALTER TABLE system_audit_log ADD COLUMN IF NOT EXISTS field_changes jsonb;
ALTER TABLE system_audit_log ADD COLUMN IF NOT EXISTS reason text;
ALTER TABLE system_audit_log ADD COLUMN IF NOT EXISTS session_id text;
ALTER TABLE system_audit_log ADD COLUMN IF NOT EXISTS request_id text;
ALTER TABLE system_audit_log ADD COLUMN IF NOT EXISTS source text;
ALTER TABLE system_audit_log ADD COLUMN IF NOT EXISTS http_method text;
ALTER TABLE system_audit_log ADD COLUMN IF NOT EXISTS http_path text;
ALTER TABLE system_audit_log ADD COLUMN IF NOT EXISTS http_status integer;
ALTER TABLE system_audit_log ADD COLUMN IF NOT EXISTS result text;
ALTER TABLE system_audit_log ADD COLUMN IF NOT EXISTS error_message text;

-- Backfill must run with the append-only UPDATE trigger off. The live
-- trigger (014) only allows prev_hash/row_hash writes while row_hash IS NULL.
DROP TRIGGER IF EXISTS trg_system_audit_log_no_update ON system_audit_log;
UPDATE audit_guard SET enabled = 0 WHERE id = 1;

UPDATE system_audit_log
   SET occurred_at = COALESCE(
         occurred_at,
         CASE
           WHEN created_at ~ '^\d{4}-\d{2}-\d{2}' THEN created_at::timestamptz
           ELSE now()
         END
       )
 WHERE occurred_at IS NULL;

UPDATE system_audit_log
   SET entity_type = COALESCE(entity_type, target_type),
       entity_id   = COALESCE(entity_id, target_id::text),
       source      = COALESCE(source, 'api'),
       result      = COALESCE(result, 'success')
 WHERE entity_type IS NULL OR entity_id IS NULL OR source IS NULL OR result IS NULL;

-- Best-effort tenant_id backfill. Avoid ::jsonb so a single corrupt row
-- cannot abort the whole migration.
UPDATE system_audit_log
   SET tenant_id = COALESCE(
         tenant_id,
         NULLIF(substring(after_json from '"tenant_id"[[:space:]]*:[[:space:]]*([0-9]+)'), '')::integer,
         NULLIF(substring(before_json from '"tenant_id"[[:space:]]*:[[:space:]]*([0-9]+)'), '')::integer
       )
 WHERE tenant_id IS NULL
   AND (
         (after_json IS NOT NULL AND after_json ~ '"tenant_id"[[:space:]]*:[[:space:]]*[0-9]+')
      OR (before_json IS NOT NULL AND before_json ~ '"tenant_id"[[:space:]]*:[[:space:]]*[0-9]+')
       );

CREATE INDEX IF NOT EXISTS idx_sal_tenant_time ON system_audit_log (tenant_id, occurred_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_sal_action_time ON system_audit_log (action, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_sal_actor_time  ON system_audit_log (actor_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_sal_entity      ON system_audit_log (entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_sal_module      ON system_audit_log (module, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_sal_result      ON system_audit_log (result, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_sal_request     ON system_audit_log (request_id);

-- Rewrite append-only UPDATE trigger so hash backfill may only touch
-- prev_hash/row_hash; every other (including new) column must be unchanged.
DROP TRIGGER IF EXISTS trg_system_audit_log_no_update ON system_audit_log;

CREATE OR REPLACE FUNCTION system_audit_log_no_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT enabled FROM audit_guard WHERE id = 1) = 1
     AND NOT (
       OLD.row_hash IS NULL
       AND NEW.id                  IS NOT DISTINCT FROM OLD.id
       AND NEW.tenant_id           IS NOT DISTINCT FROM OLD.tenant_id
       AND NEW.actor_id            IS NOT DISTINCT FROM OLD.actor_id
       AND NEW.actor_type          IS NOT DISTINCT FROM OLD.actor_type
       AND NEW.action              IS NOT DISTINCT FROM OLD.action
       AND NEW.target_type         IS NOT DISTINCT FROM OLD.target_type
       AND NEW.target_id           IS NOT DISTINCT FROM OLD.target_id
       AND NEW.before_json         IS NOT DISTINCT FROM OLD.before_json
       AND NEW.after_json          IS NOT DISTINCT FROM OLD.after_json
       AND NEW.ip_address          IS NOT DISTINCT FROM OLD.ip_address
       AND NEW.user_agent          IS NOT DISTINCT FROM OLD.user_agent
       AND NEW.created_at          IS NOT DISTINCT FROM OLD.created_at
       AND NEW.occurred_at         IS NOT DISTINCT FROM OLD.occurred_at
       AND NEW.actor_username      IS NOT DISTINCT FROM OLD.actor_username
       AND NEW.actor_display_name  IS NOT DISTINCT FROM OLD.actor_display_name
       AND NEW.actor_role          IS NOT DISTINCT FROM OLD.actor_role
       AND NEW.module              IS NOT DISTINCT FROM OLD.module
       AND NEW.entity_type         IS NOT DISTINCT FROM OLD.entity_type
       AND NEW.entity_id           IS NOT DISTINCT FROM OLD.entity_id
       AND NEW.entity_label        IS NOT DISTINCT FROM OLD.entity_label
       AND NEW.changed_fields      IS NOT DISTINCT FROM OLD.changed_fields
       AND NEW.field_changes       IS NOT DISTINCT FROM OLD.field_changes
       AND NEW.reason              IS NOT DISTINCT FROM OLD.reason
       AND NEW.session_id          IS NOT DISTINCT FROM OLD.session_id
       AND NEW.request_id          IS NOT DISTINCT FROM OLD.request_id
       AND NEW.source              IS NOT DISTINCT FROM OLD.source
       AND NEW.http_method         IS NOT DISTINCT FROM OLD.http_method
       AND NEW.http_path           IS NOT DISTINCT FROM OLD.http_path
       AND NEW.http_status         IS NOT DISTINCT FROM OLD.http_status
       AND NEW.result              IS NOT DISTINCT FROM OLD.result
       AND NEW.error_message       IS NOT DISTINCT FROM OLD.error_message
     )
  THEN
    RAISE EXCEPTION 'system_audit_log is append-only (updates rejected)';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_system_audit_log_no_update
BEFORE UPDATE ON system_audit_log
FOR EACH ROW EXECUTE FUNCTION system_audit_log_no_update();

UPDATE audit_guard SET enabled = 1 WHERE id = 1;

-- ---------------------------------------------------------------------------
-- system_error_log
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS system_error_log (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     integer,
  occurred_at   timestamptz NOT NULL DEFAULT now(),
  severity      text NOT NULL DEFAULT 'error',
  error_code    text,
  message       text,
  stack         text,
  http_status   integer,
  http_method   text,
  http_path     text,
  request_id    text,
  actor_id      integer,
  actor_type    text,
  source        text NOT NULL DEFAULT 'http',
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_sel_tenant_time ON system_error_log (tenant_id, occurred_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_sel_severity    ON system_error_log (severity, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_sel_request     ON system_error_log (request_id);

CREATE TRIGGER trg_system_error_log_no_update
BEFORE UPDATE ON system_error_log
FOR EACH ROW EXECUTE FUNCTION
  audit_immutable_block('system_error_log is append-only (updates rejected)');

CREATE TRIGGER trg_system_error_log_no_delete
BEFORE DELETE ON system_error_log
FOR EACH ROW EXECUTE FUNCTION
  audit_immutable_block('system_error_log is append-only (deletes rejected)');

-- ---------------------------------------------------------------------------
-- Outbox (retry buffer if a live insert fails)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS audit_outbox (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind          text NOT NULL DEFAULT 'audit',
  payload       jsonb NOT NULL,
  attempts      integer NOT NULL DEFAULT 0,
  next_attempt  timestamptz NOT NULL DEFAULT now(),
  last_error    text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_audit_outbox_next ON audit_outbox (next_attempt, id);

-- ---------------------------------------------------------------------------
-- Platform settings + event catalog
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS audit_settings (
  id                   integer PRIMARY KEY CHECK (id = 1),
  retention_days       integer NOT NULL DEFAULT 2555,
  archive_after_days   integer NOT NULL DEFAULT 365,
  alert_failed_login_n integer NOT NULL DEFAULT 10,
  masking_keys         jsonb NOT NULL DEFAULT '["password","password_hash","token","otp","secret","client_secret","authorization","cookie","mfa_secret"]'::jsonb
);

INSERT INTO audit_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS audit_event_catalog (
  action      text PRIMARY KEY,
  module      text NOT NULL,
  enabled     integer NOT NULL DEFAULT 1,
  severity    text NOT NULL DEFAULT 'info',
  description text
);

INSERT INTO audit_event_catalog (action, module, severity, description) VALUES
  ('auth.login_success', 'auth', 'info', 'Successful login'),
  ('auth.login_failure', 'auth', 'sensitive', 'Failed login'),
  ('auth.logout', 'auth', 'info', 'Logout'),
  ('auth.password_reset_requested', 'auth', 'sensitive', 'Password reset requested'),
  ('auth.password_reset_completed', 'auth', 'sensitive', 'Password reset completed'),
  ('auth.mfa_enrolled', 'auth', 'sensitive', 'MFA enrolled'),
  ('auth.mfa_success', 'auth', 'info', 'MFA success'),
  ('auth.mfa_failure', 'auth', 'sensitive', 'MFA failure'),
  ('impersonation.start', 'platform', 'critical', 'Super-admin impersonation started'),
  ('impersonation.exit', 'platform', 'critical', 'Super-admin impersonation ended'),
  ('document.create', 'documents', 'info', 'Document created'),
  ('document.update', 'documents', 'info', 'Document updated'),
  ('document.transition', 'documents', 'info', 'Document stage change'),
  ('asset.upload', 'assets', 'info', 'Asset uploaded'),
  ('asset.download', 'assets', 'sensitive', 'Asset downloaded'),
  ('asset.delete', 'assets', 'sensitive', 'Asset deleted'),
  ('user.create', 'users', 'sensitive', 'User created'),
  ('user.update', 'users', 'sensitive', 'User updated'),
  ('user.roles_changed', 'users', 'critical', 'User roles changed'),
  ('tenant.create', 'platform', 'critical', 'Tenant created'),
  ('tenant.audit_access_changed', 'platform', 'critical', 'Tenant log access changed'),
  ('audit.view', 'platform', 'info', 'Audit log viewed'),
  ('audit.export', 'platform', 'sensitive', 'Audit log exported')
ON CONFLICT (action) DO NOTHING;

CREATE TABLE IF NOT EXISTS system_audit_log_archive (
  LIKE system_audit_log INCLUDING DEFAULTS
);

-- ---------------------------------------------------------------------------
-- Per-tenant access (default OFF — no tenant UI until super-admin enables)
-- ---------------------------------------------------------------------------
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS audit_log_enabled integer NOT NULL DEFAULT 0;
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS error_log_enabled integer NOT NULL DEFAULT 0;
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS audit_log_export_enabled integer NOT NULL DEFAULT 0;
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS audit_log_fields jsonb;
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS error_log_fields jsonb;
