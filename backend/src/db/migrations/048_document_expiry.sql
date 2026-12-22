-- Step 16: Document Expiry (1 year / 252 working days from approval)
--
-- adds four nullable columns to documents:
--   approved_at           TEXT  — ISO timestamp when approval code was issued
--   expires_at            TEXT  — ISO timestamp 252 working days after approved_at
--   expiry_calendar_id    INT   — country_calendars row used to compute expires_at
--   expiry_notified_days  TEXT  — JSON array of warning thresholds already sent
--                                 e.g. [60,30] means 60-day and 30-day emails sent
--
-- All four default to NULL / '[]' and are back-filled at boot for documents
-- already in an approved stage (issues_approval_code = 1).
ALTER TABLE documents ADD COLUMN approved_at TEXT;
ALTER TABLE documents ADD COLUMN expires_at TEXT;
ALTER TABLE documents ADD COLUMN expiry_calendar_id INTEGER REFERENCES country_calendars(id);
ALTER TABLE documents ADD COLUMN expiry_notified_days TEXT NOT NULL DEFAULT '[]';
