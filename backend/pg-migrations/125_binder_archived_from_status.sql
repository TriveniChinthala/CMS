-- ---------------------------------------------------------------------------
-- 125 — Tracker L1: an empty draft binder can be archived.
--
-- archived_from_status records the lifecycle status a binder was archived
-- from ('draft' or 'active'), so Restore puts it back where it was. A draft
-- archived and restored stays a draft, and while archived it stays visible
-- only to its creator and tenant admins (binderAccessPredicate reads this
-- column), so archiving never widens who can see a draft (tracker M10).
--
-- ADDITIVE ONLY: a nullable column. Binders archived before this migration
-- were all archived from 'active' (the only status archive used to accept);
-- NULL is read as 'active', so no backfill is needed.
-- ---------------------------------------------------------------------------

ALTER TABLE document_binders
  ADD COLUMN IF NOT EXISTS archived_from_status text;
