-- ---------------------------------------------------------------------------
-- 123 — Documents waiting for their file from "Upload multiple" (tracker M12)
--
-- Upload multiple creates each document (POST /api/documents) and then attaches
-- its file in a second request. If the upload is cancelled, fails, or the tab
-- closes in between, an empty Draft was left behind in the queues.
--
--   documents.pending_upload — true only for a document created by the Upload
--     multiple page (the request says so) and not yet given its file. Cleared
--     when a file attaches. Only a document with this flag can be discarded
--     (POST /api/documents/:id/discard, by its creator) or removed by the
--     abandoned-upload cleanup (services/abandonedUploads.ts). A document
--     created without a file on purpose (the New Document wizard's "create
--     now, attach later") never has it and is never touched.
--
-- Additive and idempotent: every existing row gets false, so nothing that
-- exists today can ever be discarded or cleaned up.
-- ---------------------------------------------------------------------------

ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS pending_upload boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_documents_pending_upload
  ON documents (tenant_id, id) WHERE pending_upload;
