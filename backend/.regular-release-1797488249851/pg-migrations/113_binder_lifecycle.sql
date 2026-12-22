-- ---------------------------------------------------------------------------
-- 113 — Binder lifecycle: draft, active, locked, archived
--
-- lifecycle_status records where a binder is in its life:
--
--   draft     a new top-level binder with nothing filed yet. Seen only by its
--             creator and tenant admins (the binder visibility rule of
--             migration 112 is extended, not duplicated). It becomes active
--             when its first document is filed, or by the Activate action.
--   active    the working state (every binder that existed before this
--             migration, and every section)
--   locked    kept in step with locked_at by the existing lock and Create
--             Draft actions; locked_at stays the lock itself
--   archived  retired: hidden from the default binder views, read-only, and
--             its filing rules are switched off. Restore makes it active
--             again and switches those same rules back on.
--
-- Archiving is about the binder only. The documents filed in it keep their
-- own stage, status and versions untouched.
--
-- Backfill: every existing binder is active, except those whose locked_at is
-- set, which are marked locked so the two columns agree from the start.
--
-- binder_filing_rules.disabled_by_archive marks the rules an archive switched
-- off, so a restore switches on exactly those and not rules a person had
-- switched off themselves.
-- ---------------------------------------------------------------------------

ALTER TABLE document_binders
  ADD COLUMN IF NOT EXISTS lifecycle_status text NOT NULL DEFAULT 'active';
ALTER TABLE document_binders
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;
ALTER TABLE document_binders
  ADD COLUMN IF NOT EXISTS archived_by integer REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE document_binders
  ADD COLUMN IF NOT EXISTS archive_reason text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'document_binders_lifecycle_status_check') THEN
    ALTER TABLE document_binders
      ADD CONSTRAINT document_binders_lifecycle_status_check
      CHECK (lifecycle_status IN ('draft', 'active', 'locked', 'archived'));
  END IF;
END
$$;

UPDATE document_binders
   SET lifecycle_status = 'locked'
 WHERE locked_at IS NOT NULL AND lifecycle_status = 'active';

ALTER TABLE binder_filing_rules
  ADD COLUMN IF NOT EXISTS disabled_by_archive boolean NOT NULL DEFAULT false;

-- The default binder views ask for "every binder of this tenant that is not
-- archived".
CREATE INDEX IF NOT EXISTS idx_document_binders_lifecycle
  ON document_binders(tenant_id, lifecycle_status);
