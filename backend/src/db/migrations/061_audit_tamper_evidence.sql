-- 061 — Audit log + tamper-evidence (Fix 5)
--
-- 1. approval_codes gains a lifecycle: status ('active' | 'superseded') and
--    superseded_at. Prior codes are marked superseded when a document leaves
--    the approval stage or a new code is issued for the same document.
-- 2. esignatures + document_transitions gain a per-tenant hash chain
--    (prev_hash / row_hash) computed in the application layer:
--    row_hash = SHA-256(prev_hash | actor id | timestamp | payload).
-- 3. Append-only enforcement: BEFORE UPDATE / BEFORE DELETE triggers reject
--    mutation of system_audit_log, esignatures, document_transitions and
--    approval_codes.
--
-- The `audit_guard` one-row table gates every trigger. The dev/demo seed
-- (seed/wockhardt.ts) tears down and re-creates demo documents on every boot,
-- which cascades into these tables — the seed runner flips enabled=0 around
-- that work and restores enabled=1 in a finally block. At runtime the guard
-- is always 1, so application code can never mutate these tables.
--
-- Permitted UPDATE exceptions (encoded in the trigger WHEN clauses):
--   * esignatures / document_transitions: a one-time hash backfill — only
--     while OLD.row_hash IS NULL, and only if every other column is unchanged.
--   * approval_codes: status / superseded_at transitions only — every other
--     column must be unchanged.

ALTER TABLE approval_codes ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE approval_codes ADD COLUMN superseded_at TEXT;

ALTER TABLE esignatures ADD COLUMN prev_hash TEXT;
ALTER TABLE esignatures ADD COLUMN row_hash TEXT;

ALTER TABLE document_transitions ADD COLUMN prev_hash TEXT;
ALTER TABLE document_transitions ADD COLUMN row_hash TEXT;

CREATE TABLE IF NOT EXISTS audit_guard (
  id      INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 1
);
INSERT OR IGNORE INTO audit_guard (id, enabled) VALUES (1, 1);

-- ---------------------------------------------------------------------------
-- system_audit_log — fully append-only
-- ---------------------------------------------------------------------------
CREATE TRIGGER IF NOT EXISTS trg_system_audit_log_no_update
BEFORE UPDATE ON system_audit_log
WHEN (SELECT enabled FROM audit_guard WHERE id = 1) = 1
BEGIN
  SELECT RAISE(ABORT, 'system_audit_log is append-only (updates rejected)');
END;

CREATE TRIGGER IF NOT EXISTS trg_system_audit_log_no_delete
BEFORE DELETE ON system_audit_log
WHEN (SELECT enabled FROM audit_guard WHERE id = 1) = 1
BEGIN
  SELECT RAISE(ABORT, 'system_audit_log is append-only (deletes rejected)');
END;

-- ---------------------------------------------------------------------------
-- esignatures — immutable; sole exception is the one-time hash backfill
-- ---------------------------------------------------------------------------
CREATE TRIGGER IF NOT EXISTS trg_esignatures_no_update
BEFORE UPDATE ON esignatures
WHEN (SELECT enabled FROM audit_guard WHERE id = 1) = 1
 AND NOT (
   OLD.row_hash IS NULL
   AND NEW.id                    = OLD.id
   AND NEW.tenant_id             = OLD.tenant_id
   AND NEW.document_id           = OLD.document_id
   AND NEW.document_version_id   = OLD.document_version_id
   AND NEW.signer_user_id        = OLD.signer_user_id
   AND NEW.signer_name_snapshot  = OLD.signer_name_snapshot
   AND NEW.signer_email_snapshot = OLD.signer_email_snapshot
   AND NEW.meaning               = OLD.meaning
   AND NEW.statement_text        = OLD.statement_text
   AND NEW.binding_hash          = OLD.binding_hash
   AND NEW.intent                = OLD.intent
   AND NEW.ip_address           IS OLD.ip_address
   AND NEW.user_agent           IS OLD.user_agent
   AND NEW.signed_at             = OLD.signed_at
   AND NEW.created_at            = OLD.created_at
 )
BEGIN
  SELECT RAISE(ABORT, 'esignatures rows are immutable (append-only)');
END;

CREATE TRIGGER IF NOT EXISTS trg_esignatures_no_delete
BEFORE DELETE ON esignatures
WHEN (SELECT enabled FROM audit_guard WHERE id = 1) = 1
BEGIN
  SELECT RAISE(ABORT, 'esignatures rows cannot be deleted (append-only)');
END;

-- ---------------------------------------------------------------------------
-- document_transitions — immutable; sole exception is the hash backfill
-- ---------------------------------------------------------------------------
CREATE TRIGGER IF NOT EXISTS trg_document_transitions_no_update
BEFORE UPDATE ON document_transitions
WHEN (SELECT enabled FROM audit_guard WHERE id = 1) = 1
 AND NOT (
   OLD.row_hash IS NULL
   AND NEW.id                          = OLD.id
   AND NEW.tenant_id                   = OLD.tenant_id
   AND NEW.document_id                 = OLD.document_id
   AND NEW.document_version_id         = OLD.document_version_id
   AND NEW.transition_id               = OLD.transition_id
   AND NEW.from_stage_id               = OLD.from_stage_id
   AND NEW.to_stage_id                 = OLD.to_stage_id
   AND NEW.performed_by                = OLD.performed_by
   AND NEW.comment                    IS OLD.comment
   AND NEW.esignature_id              IS OLD.esignature_id
   AND NEW.approval_code_id           IS OLD.approval_code_id
   AND NEW.performed_at                = OLD.performed_at
   AND NEW.performed_via_delegation_id IS OLD.performed_via_delegation_id
 )
BEGIN
  SELECT RAISE(ABORT, 'document_transitions rows are immutable (append-only)');
END;

CREATE TRIGGER IF NOT EXISTS trg_document_transitions_no_delete
BEFORE DELETE ON document_transitions
WHEN (SELECT enabled FROM audit_guard WHERE id = 1) = 1
BEGIN
  SELECT RAISE(ABORT, 'document_transitions rows cannot be deleted (append-only)');
END;

-- ---------------------------------------------------------------------------
-- approval_codes — immutable except status / superseded_at transitions
-- ---------------------------------------------------------------------------
CREATE TRIGGER IF NOT EXISTS trg_approval_codes_no_update
BEFORE UPDATE ON approval_codes
WHEN (SELECT enabled FROM audit_guard WHERE id = 1) = 1
 AND NOT (
       NEW.id                   = OLD.id
   AND NEW.tenant_id            = OLD.tenant_id
   AND NEW.template_id          = OLD.template_id
   AND NEW.document_id         IS OLD.document_id
   AND NEW.document_version_id IS OLD.document_version_id
   AND NEW.code                 = OLD.code
   AND NEW.issued_by           IS OLD.issued_by
   AND NEW.issued_at            = OLD.issued_at
   AND NEW.expiry_date         IS OLD.expiry_date
   AND NEW.created_at           = OLD.created_at
 )
BEGIN
  SELECT RAISE(ABORT, 'approval_codes rows are immutable except status/superseded_at');
END;

CREATE TRIGGER IF NOT EXISTS trg_approval_codes_no_delete
BEFORE DELETE ON approval_codes
WHEN (SELECT enabled FROM audit_guard WHERE id = 1) = 1
BEGIN
  SELECT RAISE(ABORT, 'approval_codes rows cannot be deleted (append-only)');
END;
