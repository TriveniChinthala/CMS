-- ---------------------------------------------------------------------------
-- 126 — Distribution Training & Promotional configuration persistence.
-- Records whether a document and its version were distributed as Training
-- (with its Salesforce picklist Training Type) or Promotional.
-- ---------------------------------------------------------------------------

ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS is_training integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS training_type text;

ALTER TABLE document_versions
  ADD COLUMN IF NOT EXISTS is_training integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS training_type text,
  ADD COLUMN IF NOT EXISTS distribution_content_type text;

ALTER TABLE crm_distribution_log
  ADD COLUMN IF NOT EXISTS document_version_id integer REFERENCES document_versions(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS is_training integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS training_type text;

CREATE INDEX IF NOT EXISTS idx_crm_distribution_log_doc_ver
  ON crm_distribution_log (document_id, document_version_id);
