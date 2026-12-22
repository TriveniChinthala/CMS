-- Immutability layer for the audit log: the application role may only append.
-- Run ONCE as a Postgres superuser/owner, after the schema exists, replacing
-- :app_role with the role in your DATABASE_URL (e.g. mlr_app).
--
-- This is defense-in-depth on top of the hash chain (prev_hash/row_hash): even
-- a compromised application connection cannot rewrite or erase history.

REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM :app_role;
GRANT SELECT, INSERT ON audit_log TO :app_role;
GRANT USAGE, SELECT ON SEQUENCE audit_log_id_seq TO :app_role;

-- review_job stays fully mutable (live job state).
GRANT SELECT, INSERT, UPDATE, DELETE ON review_job TO :app_role;
