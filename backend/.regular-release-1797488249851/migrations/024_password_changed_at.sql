-- Step 22b: track per-user password rotation so the auth middleware can
-- invalidate any session whose `passwordChangedAt` snapshot is stale.
-- This is how we deliver the spec's "invalidate all OTHER sessions for
-- this user" requirement without switching off express-session's
-- MemoryStore (no sessions table exists today — see app.ts).
ALTER TABLE users ADD COLUMN password_changed_at TEXT;

-- Backfill: existing users get their current `created_at` as a baseline
-- so their currently-open sessions (which will have no
-- session.passwordChangedAt yet) are matched on next request via the
-- "session has no snapshot → trust + populate" fast-path in requireUser.
UPDATE users SET password_changed_at = created_at WHERE password_changed_at IS NULL;
