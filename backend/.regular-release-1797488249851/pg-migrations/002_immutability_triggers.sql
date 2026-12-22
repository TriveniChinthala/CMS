-- 002 — Append-only / immutability triggers (PG port of SQLite migration 061)
--
-- Reproduces the six SQLite append-only guarantees (21 CFR Part 11 audit
-- immutability) as PL/pgSQL BEFORE UPDATE/DELETE triggers. Every trigger is
-- gated on the single-row `audit_guard` table (id=1): enforcement is active
-- only while enabled = 1. The seed runner flips enabled to 0 around its
-- teardown/rebuild and restores 1 in a finally block; that toggle works
-- unchanged because the check reads the same row.
--
-- Message text is byte-identical to the SQLite RAISE(ABORT, ...) strings.
-- No application code catches these by message or SQLSTATE, so the default
-- raise_exception SQLSTATE (P0001) is fine — the messages exist for the
-- compliance/audit record, not for control flow.
--
-- Guarded columns (esignatures / document_transitions / approval_codes UPDATE
-- exceptions) use IS NOT DISTINCT FROM: null-safe equality that matches both
-- SQLite `=` (on the NOT NULL columns) and SQLite `IS` (on the nullable ones)
-- in one operator.

-- Seed the guard row. The baseline creates the table but not the row; without
-- it (SELECT enabled ...) is NULL, `NULL = 1` is NULL, and every trigger would
-- silently NOT enforce. Match the SQLite seed: id=1, enabled=1.
INSERT INTO audit_guard (id, enabled) VALUES (1, 1) ON CONFLICT (id) DO NOTHING;

-- ---------------------------------------------------------------------------
-- Shared block function for the unconditional cases (all DELETEs, plus the
-- system_audit_log UPDATE). Message is passed per-trigger via TG_ARGV[0].
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION audit_immutable_block() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT enabled FROM audit_guard WHERE id = 1) = 1 THEN
    RAISE EXCEPTION '%', TG_ARGV[0];
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

-- ---------------------------------------------------------------------------
-- system_audit_log — fully append-only
-- ---------------------------------------------------------------------------
CREATE TRIGGER trg_system_audit_log_no_update
BEFORE UPDATE ON system_audit_log
FOR EACH ROW EXECUTE FUNCTION
  audit_immutable_block('system_audit_log is append-only (updates rejected)');

CREATE TRIGGER trg_system_audit_log_no_delete
BEFORE DELETE ON system_audit_log
FOR EACH ROW EXECUTE FUNCTION
  audit_immutable_block('system_audit_log is append-only (deletes rejected)');

-- ---------------------------------------------------------------------------
-- esignatures — immutable; sole exception is the one-time hash backfill
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION esignatures_no_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT enabled FROM audit_guard WHERE id = 1) = 1
     AND NOT (
       OLD.row_hash IS NULL
       AND NEW.id                    IS NOT DISTINCT FROM OLD.id
       AND NEW.tenant_id             IS NOT DISTINCT FROM OLD.tenant_id
       AND NEW.document_id           IS NOT DISTINCT FROM OLD.document_id
       AND NEW.document_version_id   IS NOT DISTINCT FROM OLD.document_version_id
       AND NEW.signer_user_id        IS NOT DISTINCT FROM OLD.signer_user_id
       AND NEW.signer_name_snapshot  IS NOT DISTINCT FROM OLD.signer_name_snapshot
       AND NEW.signer_email_snapshot IS NOT DISTINCT FROM OLD.signer_email_snapshot
       AND NEW.meaning               IS NOT DISTINCT FROM OLD.meaning
       AND NEW.statement_text        IS NOT DISTINCT FROM OLD.statement_text
       AND NEW.binding_hash          IS NOT DISTINCT FROM OLD.binding_hash
       AND NEW.intent                IS NOT DISTINCT FROM OLD.intent
       AND NEW.ip_address            IS NOT DISTINCT FROM OLD.ip_address
       AND NEW.user_agent            IS NOT DISTINCT FROM OLD.user_agent
       AND NEW.signed_at             IS NOT DISTINCT FROM OLD.signed_at
       AND NEW.created_at            IS NOT DISTINCT FROM OLD.created_at
     )
  THEN
    RAISE EXCEPTION 'esignatures rows are immutable (append-only)';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_esignatures_no_update
BEFORE UPDATE ON esignatures
FOR EACH ROW EXECUTE FUNCTION esignatures_no_update();

CREATE TRIGGER trg_esignatures_no_delete
BEFORE DELETE ON esignatures
FOR EACH ROW EXECUTE FUNCTION
  audit_immutable_block('esignatures rows cannot be deleted (append-only)');

-- ---------------------------------------------------------------------------
-- document_transitions — immutable; sole exception is the hash backfill
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION document_transitions_no_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT enabled FROM audit_guard WHERE id = 1) = 1
     AND NOT (
       OLD.row_hash IS NULL
       AND NEW.id                          IS NOT DISTINCT FROM OLD.id
       AND NEW.tenant_id                   IS NOT DISTINCT FROM OLD.tenant_id
       AND NEW.document_id                 IS NOT DISTINCT FROM OLD.document_id
       AND NEW.document_version_id         IS NOT DISTINCT FROM OLD.document_version_id
       AND NEW.transition_id               IS NOT DISTINCT FROM OLD.transition_id
       AND NEW.from_stage_id               IS NOT DISTINCT FROM OLD.from_stage_id
       AND NEW.to_stage_id                 IS NOT DISTINCT FROM OLD.to_stage_id
       AND NEW.performed_by                IS NOT DISTINCT FROM OLD.performed_by
       AND NEW.comment                     IS NOT DISTINCT FROM OLD.comment
       AND NEW.esignature_id               IS NOT DISTINCT FROM OLD.esignature_id
       AND NEW.approval_code_id            IS NOT DISTINCT FROM OLD.approval_code_id
       AND NEW.performed_at                IS NOT DISTINCT FROM OLD.performed_at
       AND NEW.performed_via_delegation_id IS NOT DISTINCT FROM OLD.performed_via_delegation_id
     )
  THEN
    RAISE EXCEPTION 'document_transitions rows are immutable (append-only)';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_document_transitions_no_update
BEFORE UPDATE ON document_transitions
FOR EACH ROW EXECUTE FUNCTION document_transitions_no_update();

CREATE TRIGGER trg_document_transitions_no_delete
BEFORE DELETE ON document_transitions
FOR EACH ROW EXECUTE FUNCTION
  audit_immutable_block('document_transitions rows cannot be deleted (append-only)');

-- ---------------------------------------------------------------------------
-- approval_codes — immutable except status / superseded_at transitions
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION approval_codes_no_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT enabled FROM audit_guard WHERE id = 1) = 1
     AND NOT (
           NEW.id                  IS NOT DISTINCT FROM OLD.id
       AND NEW.tenant_id           IS NOT DISTINCT FROM OLD.tenant_id
       AND NEW.template_id         IS NOT DISTINCT FROM OLD.template_id
       AND NEW.document_id         IS NOT DISTINCT FROM OLD.document_id
       AND NEW.document_version_id IS NOT DISTINCT FROM OLD.document_version_id
       AND NEW.code                IS NOT DISTINCT FROM OLD.code
       AND NEW.issued_by           IS NOT DISTINCT FROM OLD.issued_by
       AND NEW.issued_at           IS NOT DISTINCT FROM OLD.issued_at
       AND NEW.expiry_date         IS NOT DISTINCT FROM OLD.expiry_date
       AND NEW.created_at          IS NOT DISTINCT FROM OLD.created_at
     )
  THEN
    RAISE EXCEPTION 'approval_codes rows are immutable except status/superseded_at';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_approval_codes_no_update
BEFORE UPDATE ON approval_codes
FOR EACH ROW EXECUTE FUNCTION approval_codes_no_update();

CREATE TRIGGER trg_approval_codes_no_delete
BEFORE DELETE ON approval_codes
FOR EACH ROW EXECUTE FUNCTION
  audit_immutable_block('approval_codes rows cannot be deleted (append-only)');
