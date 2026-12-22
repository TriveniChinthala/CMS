-- ---------------------------------------------------------------------------
-- 050 — Approval code revocation + auto-expiry
--
-- `approval_codes.status` is verified to be a plain TEXT column with DEFAULT
-- 'active' and NO check constraint (see 001_baseline.sql), so 'revoked' and
-- 'expired' join 'active' / 'superseded' additively — no constraint to widen.
--
-- The append-only trigger in 002_immutability_triggers.sql guards an explicit
-- column list (id, tenant_id, template_id, document_id, document_version_id,
-- code, issued_by, issued_at, expiry_date, created_at) and permits changes to
-- anything outside it. The four columns added here therefore become writable
-- exactly like status/superseded_at already are, while the code itself, the
-- document it belongs to and who issued it stay immutable.
-- ---------------------------------------------------------------------------

ALTER TABLE approval_codes ADD COLUMN IF NOT EXISTS revoked_at        timestamptz;
ALTER TABLE approval_codes ADD COLUMN IF NOT EXISTS revoked_by        integer REFERENCES users(id);
ALTER TABLE approval_codes ADD COLUMN IF NOT EXISTS revocation_reason text;
ALTER TABLE approval_codes ADD COLUMN IF NOT EXISTS expired_at        timestamptz;

-- Registry queries filter by status and sort/filter by issue date.
CREATE INDEX IF NOT EXISTS idx_approval_codes_status ON approval_codes(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_approval_codes_issued ON approval_codes(tenant_id, issued_at);
-- The expiry sweep's exact predicate.
CREATE INDEX IF NOT EXISTS idx_approval_codes_expiry_sweep
  ON approval_codes(expiry_date) WHERE status = 'active' AND expired_at IS NULL;
