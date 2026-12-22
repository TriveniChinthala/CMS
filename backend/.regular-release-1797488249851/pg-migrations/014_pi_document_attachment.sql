-- CMS-80: attach a single PDF to a PI document, on create or edit.
-- Mirrors the assets table's storage columns (file_path/file_name/file_size/
-- storage_provider) so the same StorageDriver abstraction (services/
-- storageConfig.ts) can be reused. No mime_type column -- always PDF.
ALTER TABLE pi_documents ADD COLUMN IF NOT EXISTS file_path text;
ALTER TABLE pi_documents ADD COLUMN IF NOT EXISTS file_name text;
ALTER TABLE pi_documents ADD COLUMN IF NOT EXISTS file_size integer;
ALTER TABLE pi_documents ADD COLUMN IF NOT EXISTS storage_provider text NOT NULL DEFAULT 'local';
