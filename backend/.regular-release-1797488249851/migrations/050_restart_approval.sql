-- Step 17: Restart Approval Workflow
--
-- Adds family-versioning columns to documents so a new document can be created
-- that re-enters the workflow while the previously approved version is kept.
--
--   parent_document_id   — FK to the originating document (NULL for originals)
--   version_number       — 1-based integer; v1 for all pre-existing rows
--   restart_reason       — mandatory text submitted when the restart is requested
--   superseded_at        — ISO timestamp set when a newer version reaches Approved;
--                          used to derive the "Superseded" status at read time
--                          (per locked decision #1: no documents.status column)

ALTER TABLE documents ADD COLUMN parent_document_id INTEGER REFERENCES documents(id);
ALTER TABLE documents ADD COLUMN version_number INTEGER NOT NULL DEFAULT 1;
ALTER TABLE documents ADD COLUMN restart_reason TEXT;
ALTER TABLE documents ADD COLUMN superseded_at TEXT;
