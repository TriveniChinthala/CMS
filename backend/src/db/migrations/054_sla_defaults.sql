-- 054_sla_defaults.sql
-- Populate existing NULL default_sla_days with the baseline value of 3 working
-- days so that every lifecycle has an effective SLA.  New lifecycles are
-- inserted with default_sla_days = 3 in application code (INSERT statement
-- updated).  SQLite does not support ALTER COLUMN so NOT NULL enforcement is
-- done in application code: min 1, max 30, always required.

UPDATE lifecycles SET default_sla_days = 3 WHERE default_sla_days IS NULL;
