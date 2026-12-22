-- Per-person workflow assignment.
-- documents.assigned_user_id: the current assignee for the current stage
-- (NULL = legacy shared role queue). document_transitions.assigned_user_id:
-- audit trail of who each forward step was assigned to.
ALTER TABLE documents ADD COLUMN assigned_user_id INTEGER REFERENCES users(id);
ALTER TABLE document_transitions ADD COLUMN assigned_user_id INTEGER;

CREATE INDEX IF NOT EXISTS idx_documents_assigned_user ON documents(assigned_user_id);
