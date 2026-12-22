-- ---------------------------------------------------------------------------
-- 092 — Publication expiry: the one configurable warning threshold
--
-- The publication expiry sweep warns the owner at 90, 30 and 7 calendar days.
-- 30 and 7 are not negotiable: at 30 days somebody still has time to start a
-- re-approval, and at 7 days somebody has to decide whether the material comes
-- out of market. Both are compliance-relevant and a tenant that switched them
-- off would be switching off the notice that stops expired material sitting in
-- the field.
--
-- 90 IS different, and this column exists because of a real failure mode rather
-- than for symmetry. Three months out, nobody can act: the re-approval would
-- expire before the material does. A quarterly nag that cannot be acted on is
-- the single most effective way to train people to ignore the 30-day one, which
-- CAN be acted on. So a tenant may turn it off.
--
-- DEFAULT true, not false. A tenant that has never thought about this gets the
-- earlier warning; switching off a compliance notice should be a deliberate act,
-- not what happens when nobody configures anything.
--
-- A COLUMN on tenant_settings rather than a row in a key/value table, because
-- tenant_settings IS a wide single-row-per-tenant table in this schema (see
-- 001_baseline: restrict_source_download, enforce_division_scope, max_upload_mb
-- are all columns on it). A key/value read would simply have failed here.
-- ---------------------------------------------------------------------------

ALTER TABLE tenant_settings
  ADD COLUMN IF NOT EXISTS publication_expiry_warn_90 boolean NOT NULL DEFAULT true;
