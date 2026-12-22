-- Migration 128: CRM Email Template lifecycle hardening.
--
-- Fix 1  (frontend-only, no schema change)
-- Fix 2  send_log: add 'pending' status so we can write the row BEFORE sending
--         and update it after; add 'attempts' column for retries.
-- Fix 3  (service-layer only, no schema change)
-- Fix 4  (service-layer only, no schema change)
-- Fix 5  valid_from is already in 127. No schema change needed.
-- Fix 6  tenant_settings: crm_enforce_separation_of_duties flag (default 1).
-- Fix 7  Submit race: cleanup duplicate pending/published rows as 'superseded'
--         first, then add partial unique index on (tenant_id, email_template_key)
--         WHERE crm_status IN ('pending_approval', 'published').
-- Fix 8  Publish bookkeeping safety.
-- Hardening: cap body_html_snapshot at 200 KB in a CHECK constraint.

-- -------------------------------------------------------------------------
-- Fix 2: allow 'pending' in crm_email_send_log.status and add attempts
-- -------------------------------------------------------------------------
ALTER TABLE crm_email_send_log
  DROP CONSTRAINT IF EXISTS crm_email_send_log_status_check;

ALTER TABLE crm_email_send_log
  ADD CONSTRAINT crm_email_send_log_status_check
    CHECK (status IN ('pending', 'sent', 'failed', 'skipped'));

ALTER TABLE crm_email_send_log
  ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 1;

-- -------------------------------------------------------------------------
-- Fix 6: tenant_settings separation of duties flag
-- -------------------------------------------------------------------------
ALTER TABLE tenant_settings
  ADD COLUMN IF NOT EXISTS crm_enforce_separation_of_duties integer NOT NULL DEFAULT 1;

-- -------------------------------------------------------------------------
-- Fix 7: Cleanup duplicate active rows before creating the unique index
--
-- Read-only pre-check query (run beforehand to list any rows it would supersede):
-- SELECT id, tenant_id, email_template_key, version, crm_status, submitted_at
-- FROM (
--   SELECT *, ROW_NUMBER() OVER (
--     PARTITION BY tenant_id, email_template_key
--     ORDER BY (crm_status = 'published') DESC, id DESC
--   ) AS rn
--   FROM crm_email_template_lifecycle
--   WHERE crm_status IN ('pending_approval', 'published')
-- ) sub
-- WHERE rn > 1;
-- -------------------------------------------------------------------------
WITH ranked AS (
  SELECT id,
         ROW_NUMBER() OVER (
           PARTITION BY tenant_id, email_template_key
           ORDER BY (crm_status = 'published') DESC, id DESC
         ) as rn
  FROM crm_email_template_lifecycle
  WHERE crm_status IN ('pending_approval', 'published')
)
UPDATE crm_email_template_lifecycle
SET crm_status = 'superseded',
    updated_at = to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
WHERE id IN (SELECT id FROM ranked WHERE rn > 1);

-- Drop older separate indexes if present
DROP INDEX IF EXISTS uidx_crm_etl_one_published;
DROP INDEX IF EXISTS uidx_crm_etl_one_pending;

CREATE UNIQUE INDEX IF NOT EXISTS uidx_crm_etl_one_active
  ON crm_email_template_lifecycle (tenant_id, email_template_key)
  WHERE crm_status IN ('pending_approval', 'published');

-- -------------------------------------------------------------------------
-- Fix 5c: Normalise existing valid_from / valid_until timestamps to UTC
--
-- Read-only pre-check query:
-- SELECT id, tenant_id, email_template_key, valid_from, valid_until
-- FROM crm_email_template_lifecycle
-- WHERE (valid_from IS NOT NULL AND valid_from !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$')
--    OR (valid_until IS NOT NULL AND valid_until !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$');
-- -------------------------------------------------------------------------
UPDATE crm_email_template_lifecycle
SET valid_from = CASE
      WHEN valid_from IS NULL THEN NULL
      WHEN valid_from ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$' THEN valid_from
      WHEN valid_from ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN valid_from || ' 00:00:00'
      WHEN valid_from ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2})?$' THEN
        replace(valid_from, 'T', ' ') || CASE WHEN length(valid_from) = 16 THEN ':00' ELSE '' END
      ELSE to_char(valid_from::timestamptz AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS')
    END,
    valid_until = CASE
      WHEN valid_until IS NULL THEN NULL
      WHEN valid_until ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$' THEN valid_until
      WHEN valid_until ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN valid_until || ' 23:59:59'
      WHEN valid_until ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2})?$' THEN
        replace(valid_until, 'T', ' ') || CASE WHEN length(valid_until) = 16 THEN ':00' ELSE '' END
      ELSE to_char(valid_until::timestamptz AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS')
    END
WHERE (valid_from IS NOT NULL AND valid_from !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$')
   OR (valid_until IS NOT NULL AND valid_until !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$');

-- -------------------------------------------------------------------------
-- Hardening: 200 KB cap on body_html_snapshot
-- -------------------------------------------------------------------------
ALTER TABLE crm_email_template_lifecycle
  DROP CONSTRAINT IF EXISTS crm_etl_body_html_snapshot_size;

ALTER TABLE crm_email_template_lifecycle
  ADD CONSTRAINT crm_etl_body_html_snapshot_size
    CHECK (octet_length(body_html_snapshot) <= 204800);
