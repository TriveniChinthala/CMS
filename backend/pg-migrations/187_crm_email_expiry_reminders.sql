-- Migration 187: re-certification reminders before an Approved Email expires (sprint 3: P1-12).
--
-- An approved or published template is valid until valid_until (capped at approval by the review document and by
-- every document it links or carries). The author and the tenant admins are reminded 30, 7 and 1 day(s) before, so
-- it is re-submitted for MLR review in time instead of silently stopping. Each reminder is sent once per version.
--
--   crm_email_template_lifecycle.expiry_reminders_sent   JSON array of the thresholds (days) already sent
-- Idempotent.

ALTER TABLE crm_email_template_lifecycle
  ADD COLUMN IF NOT EXISTS expiry_reminders_sent text;
