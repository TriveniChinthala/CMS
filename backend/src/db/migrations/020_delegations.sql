-- Step 19: workflow delegation (personal out-of-office)
-- One ACTIVE outbound delegation per user at a time (enforced in service layer
-- via window-overlap check, not a partial index — SQLite supports them but the
-- service-layer guard also returns a structured 409 with the conflicting row).

CREATE TABLE delegations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  delegator_user_id INTEGER NOT NULL REFERENCES users(id),
  delegate_user_id INTEGER NOT NULL REFERENCES users(id),
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','cancelled')),
  cancelled_at TEXT,
  cancelled_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (delegator_user_id != delegate_user_id),
  CHECK (start_date <= end_date)
);

CREATE INDEX idx_delegations_delegator ON delegations(delegator_user_id, status);
CREATE INDEX idx_delegations_delegate ON delegations(delegate_user_id, status);

-- Audit column for "X (acting for Y)" attribution in history.
ALTER TABLE document_transitions ADD COLUMN performed_via_delegation_id INTEGER REFERENCES delegations(id);
