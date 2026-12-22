-- 012_users_email_unique.sql — Database-enforced per-tenant email uniqueness.
--
-- Step 12.5 enforces this at the application layer (check-then-insert in
-- admin/users.ts POST). That is safe in single-process Node + synchronous
-- better-sqlite3, but it's a runtime accident, not an architectural guarantee.
-- Adding the unique index closes the class of race conditions permanently
-- regardless of process count / DB engine. The app-level check stays for
-- friendlier 409 messages; this is the safety net.
--
-- Expression index is supported by SQLite ≥3.9. LOWER() is deterministic.

CREATE UNIQUE INDEX IF NOT EXISTS users_tenant_email_unique
  ON users (tenant_id, LOWER(email));
