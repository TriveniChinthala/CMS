-- Step 19 follow-up: replace the role-only indexes from migration 020 with
-- composite indexes that include the date-window columns. resolveEffectiveRoles
-- / getOutboundForUser / hasActiveOutbound filter by (user, status='active',
-- start_date <= today, end_date >= today). The original two-column indexes
-- still required a residual range scan; the composite forms below let SQLite
-- service the entire predicate from the index.
--
-- The physical status column intentionally remains TEXT CHECK IN
-- ('active','cancelled') — the 'upcoming' / 'expired' display states are
-- derived from start_date/end_date at read time (services/delegation.ts
-- `displayStatus`) so we never have to scan-and-rewrite rows on date rollover.

DROP INDEX IF EXISTS idx_delegations_delegator;
DROP INDEX IF EXISTS idx_delegations_delegate;

CREATE INDEX idx_delegations_delegator_window
  ON delegations(delegator_user_id, status, start_date, end_date);
CREATE INDEX idx_delegations_delegate_window
  ON delegations(delegate_user_id, status, start_date, end_date);
