-- CMS-83: extend the existing tamper-evidence hash chain (already used by
-- esignatures / document_transitions, see 002_immutability_triggers.sql and
-- services/audit.ts) to system_audit_log itself, so the newly-added asset
-- upload/delete/download and download-request audit rows -- and every other
-- system_audit_log row -- carry the same cryptographic chain-of-custody
-- guarantee required for 21 CFR Part 11 audit trails.
--
-- system_audit_log has no tenant_id column (it's a platform-level table), so
-- unlike the two existing chains this one is GLOBAL: a single sequence over
-- the whole table in id order, not one chain per tenant.
ALTER TABLE system_audit_log ADD COLUMN IF NOT EXISTS prev_hash text;
ALTER TABLE system_audit_log ADD COLUMN IF NOT EXISTS row_hash text;

-- Replace the unconditional no-update trigger with a carve-out identical in
-- spirit to esignatures_no_update() / document_transitions_no_update(): the
-- ONE permitted write is the one-time hash backfill (OLD.row_hash IS NULL),
-- and only prev_hash/row_hash may change on that write.
DROP TRIGGER IF EXISTS trg_system_audit_log_no_update ON system_audit_log;

CREATE OR REPLACE FUNCTION system_audit_log_no_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT enabled FROM audit_guard WHERE id = 1) = 1
     AND NOT (
       OLD.row_hash IS NULL
       AND NEW.id           IS NOT DISTINCT FROM OLD.id
       AND NEW.actor_id     IS NOT DISTINCT FROM OLD.actor_id
       AND NEW.actor_type   IS NOT DISTINCT FROM OLD.actor_type
       AND NEW.action       IS NOT DISTINCT FROM OLD.action
       AND NEW.target_type  IS NOT DISTINCT FROM OLD.target_type
       AND NEW.target_id    IS NOT DISTINCT FROM OLD.target_id
       AND NEW.before_json  IS NOT DISTINCT FROM OLD.before_json
       AND NEW.after_json   IS NOT DISTINCT FROM OLD.after_json
       AND NEW.ip_address   IS NOT DISTINCT FROM OLD.ip_address
       AND NEW.user_agent   IS NOT DISTINCT FROM OLD.user_agent
       AND NEW.created_at   IS NOT DISTINCT FROM OLD.created_at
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
