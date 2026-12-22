-- Regulated major.minor version management on document_versions.
-- version_number stays as the internal per-document sequence; the display
-- label is `${major_version}.${minor_version}` (e.g. "1.0", "1.2").
-- Backfill is NON-destructive: every row and its id are preserved (approvals
-- and e-signatures reference document_versions.id).
ALTER TABLE document_versions ADD COLUMN major_version INTEGER;
ALTER TABLE document_versions ADD COLUMN minor_version INTEGER;
ALTER TABLE document_versions ADD COLUMN version_status TEXT NOT NULL DEFAULT 'draft'
  CHECK (version_status IN ('draft','steady_state'));
ALTER TABLE document_versions ADD COLUMN change_reason TEXT;

-- A version is steady-state iff an approval code was issued against it.
UPDATE document_versions
   SET version_status = CASE
     WHEN EXISTS (SELECT 1 FROM approval_codes ac WHERE ac.document_version_id = document_versions.id)
       THEN 'steady_state' ELSE 'draft' END;

-- major = number of steady-state versions up to and including this row;
-- steady-state rows sit at X.0, drafts count minors since the last steady-state.
UPDATE document_versions
   SET major_version = (
         SELECT COUNT(*) FROM document_versions d2
          WHERE d2.document_id = document_versions.document_id
            AND d2.version_number <= document_versions.version_number
            AND d2.version_status = 'steady_state'
       ),
       minor_version = CASE
         WHEN version_status = 'steady_state' THEN 0
         ELSE document_versions.version_number - COALESCE((
           SELECT MAX(d3.version_number) FROM document_versions d3
            WHERE d3.document_id = document_versions.document_id
              AND d3.version_number < document_versions.version_number
              AND d3.version_status = 'steady_state'
         ), 0)
       END;

CREATE INDEX IF NOT EXISTS idx_dv_doc_status
  ON document_versions (document_id, version_status, version_number);
