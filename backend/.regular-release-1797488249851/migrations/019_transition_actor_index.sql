-- Step 18B: index for canRead Path 5 (prior transition actor lookup).
-- Query shape: SELECT 1 FROM document_transitions
--               WHERE document_id = ? AND performed_by = ? LIMIT 1
-- Composite index keeps the lookup an index seek rather than a doc-scan.
CREATE INDEX IF NOT EXISTS idx_dt_doc_actor
  ON document_transitions(document_id, performed_by);
