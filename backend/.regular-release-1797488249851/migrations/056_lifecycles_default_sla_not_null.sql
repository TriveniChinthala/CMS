-- 056_lifecycles_default_sla_not_null.sql
-- Back-fill any NULL default_sla_days values with 3.
-- SQLite does not support adding NOT NULL to an existing column without table
-- recreation, and table recreation cannot be done inside a transaction (the
-- migration runner wraps every file in db.transaction()).  The NOT NULL
-- invariant is therefore enforced at the application layer:
--   * INSERT always supplies 3 as the literal default (routes/admin/lifecycles.ts)
--   * PATCH /:id/sla rejects null/empty values (400)
--   * The TypeScript LifecycleRow type is `default_sla_days: number` (not | null)
-- After this migration all rows will be non-null in practice.

UPDATE lifecycles SET default_sla_days = 3 WHERE default_sla_days IS NULL;
