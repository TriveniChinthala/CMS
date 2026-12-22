-- Step 22 (profile page): add per-user profile + preference columns.
-- Spec called this "MIGRATION 022" but slots 022/023/024 are already
-- taken by indications / pre-transition gates / password_changed_at —
-- so this is sequenced as 025 instead.
--
-- - display_name: optional override for users.name. Falls back to name
--   at every render site. Lets a user present themselves as
--   "Hetero Admin (Demo)" without renaming the underlying account.
-- - avatar_path: leaf filename of the latest uploaded avatar (or NULL
--   for the initials-on-color fallback). Includes a timestamp segment
--   so the URL changes on every upload — same cache-bust pattern as
--   tenant logos in Step 16.
-- - timezone: IANA zone for future per-user date rendering. Defaults
--   to Asia/Kolkata since Hetero is the pilot tenant.
-- - default_landing: where login redirects. 'tasks' / 'documents' /
--   'insights'. Enforced at write time via CHECK so a stray value
--   can't silently break the redirect.
-- - email_notifications_enabled: master switch. 1=on (default).
--   Per-event granularity deferred to post-pilot.

ALTER TABLE users ADD COLUMN display_name TEXT;
ALTER TABLE users ADD COLUMN avatar_path TEXT;
ALTER TABLE users ADD COLUMN timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata';
ALTER TABLE users ADD COLUMN default_landing TEXT NOT NULL DEFAULT 'tasks'
  CHECK (default_landing IN ('tasks', 'documents', 'insights'));
ALTER TABLE users ADD COLUMN email_notifications_enabled INTEGER NOT NULL DEFAULT 1
  CHECK (email_notifications_enabled IN (0, 1));
