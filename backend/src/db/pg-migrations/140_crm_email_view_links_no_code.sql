-- Migration 140: document links open without a verification code.
--
-- The one-time-code step and the sessions behind it are gone: the link itself opens
-- the document (it is unguessable, expires, can be recalled, and the content endpoints
-- only answer our own page). So nothing of that step is kept:
--  * the doctor's address (encrypted in migration 137) was only needed to send the
--    code: it is erased, only the masked form used in the email log remains;
--  * the code columns and the sessions table are dropped.
-- crm_email_view_events (the audit trail) is untouched.

UPDATE crm_email_view_links SET recipient_email_enc = NULL WHERE recipient_email_enc IS NOT NULL;

ALTER TABLE crm_email_view_links
  DROP COLUMN IF EXISTS recipient_email_enc,
  DROP COLUMN IF EXISTS otp_hash,
  DROP COLUMN IF EXISTS otp_expires_at,
  DROP COLUMN IF EXISTS otp_attempts,
  DROP COLUMN IF EXISTS otp_sent_count,
  DROP COLUMN IF EXISTS otp_last_sent_at,
  DROP COLUMN IF EXISTS otp_locked_until;

DROP TABLE IF EXISTS crm_email_view_sessions;
