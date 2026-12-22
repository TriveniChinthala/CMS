-- ---------------------------------------------------------------------------
-- 109 — Binder version binding, binder lock and immutable binder snapshots
--
-- VERSION BINDING. A binder member may be pinned to one document version
-- (bound_version_id). NULL means unbound: the member shows the document's
-- latest version. The service only ever binds to a STEADY-STATE (approved)
-- version; binding to a draft is refused, because a binder is a distribution
-- and submission vehicle and approved-only distribution applies to it.
--
-- What a binding pins, stated plainly (see services/binderBinding.ts):
--   - the version identity (major.minor and the version row itself),
--   - that version's field data (document_versions.data_json),
--   - the FILES of that version: an asset row is tied to the document version
--     it was uploaded under (assets.document_version_id), so the files "as of"
--     a version are, per asset family, the newest asset row uploaded under
--     that version or an earlier one.
-- It cannot pin an asset row that has since been deleted, nor legacy asset
-- rows that carry no document_version_id; those are reported, never guessed.
--
-- LOCK. Locking a binder records an append-only snapshot of its whole
-- structure (sections with numbers and positions, members with their bound
-- versions) in binder_versions and freezes the binder: while locked, every
-- membership and structure change inside it is refused. Unlocking (Create
-- Draft) clears the lock and advances the working version counter; snapshots
-- are never modified or removed.
--
-- lock_version is the WORKING version number: it starts at 1, a lock records
-- a snapshot with that number, and an unlock advances it by one.
-- ---------------------------------------------------------------------------

ALTER TABLE document_binder_members
  ADD COLUMN IF NOT EXISTS bound_version_id integer REFERENCES document_versions(id);

ALTER TABLE document_binders ADD COLUMN IF NOT EXISTS locked_at timestamptz;
ALTER TABLE document_binders ADD COLUMN IF NOT EXISTS locked_by integer REFERENCES users(id);
ALTER TABLE document_binders ADD COLUMN IF NOT EXISTS lock_version integer NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS binder_versions (
  id             integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  -- No cascade from the binder: a binder with recorded versions cannot be
  -- deleted (the service refuses first; this FK is the backstop).
  binder_id      integer NOT NULL REFERENCES document_binders(id),
  version_number integer NOT NULL,
  state          text    NOT NULL DEFAULT 'locked',
  snapshot_json  jsonb   NOT NULL,
  locked_by      integer NOT NULL REFERENCES users(id),
  locked_at      timestamptz NOT NULL DEFAULT NOW(),
  reason         text    NOT NULL,
  UNIQUE (binder_id, version_number)
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'binder_versions_state_check') THEN
    ALTER TABLE binder_versions
      ADD CONSTRAINT binder_versions_state_check CHECK (state IN ('locked'));
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_binder_versions_binder
  ON binder_versions(tenant_id, binder_id, version_number DESC);

CREATE INDEX IF NOT EXISTS idx_document_binder_members_bound
  ON document_binder_members(bound_version_id)
  WHERE bound_version_id IS NOT NULL;

-- Append-only, exactly like system_audit_log and esignatures (migration 002):
-- every UPDATE and DELETE is rejected while audit_guard is enabled. The shared
-- block function audit_immutable_block comes from migration 002.
DROP TRIGGER IF EXISTS trg_binder_versions_no_update ON binder_versions;
CREATE TRIGGER trg_binder_versions_no_update
BEFORE UPDATE ON binder_versions
FOR EACH ROW EXECUTE FUNCTION
  audit_immutable_block('binder_versions rows are immutable (append-only)');

DROP TRIGGER IF EXISTS trg_binder_versions_no_delete ON binder_versions;
CREATE TRIGGER trg_binder_versions_no_delete
BEFORE DELETE ON binder_versions
FOR EACH ROW EXECUTE FUNCTION
  audit_immutable_block('binder_versions rows cannot be deleted (append-only)');
