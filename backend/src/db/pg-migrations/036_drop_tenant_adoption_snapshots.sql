-- The adoption report moved from a nightly-precomputed snapshot to live,
-- period-parameterized queries (see services/adoptionReport.ts) -- the real
-- scale here (~2k users, ~100 concurrent) doesn't need precomputation, and a
-- single fixed-window snapshot can't answer an arbitrary user-selected
-- period anyway. This table (033_tenant_adoption_snapshots.sql,
-- 034_adoption_login_counts.sql) is fully superseded; nothing reads or
-- writes it after this change.
DROP TABLE IF EXISTS tenant_adoption_snapshots;
