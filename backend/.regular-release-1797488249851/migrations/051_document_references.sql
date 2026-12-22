-- 051_document_references.sql — Step 18: Where Used cross-references
--
-- Creates a join table that records explicit document-to-document reference
-- links. Initially seeded empty; future features or import pipelines can
-- populate it. The table enables the "Documents Referencing This One" section
-- of the Where Used tab without requiring schema changes later.

CREATE TABLE IF NOT EXISTS document_references (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id           INTEGER NOT NULL REFERENCES tenants(id),
  source_document_id  INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  target_document_id  INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  reference_type      TEXT,
  created_at          TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (source_document_id, target_document_id)
);
CREATE INDEX IF NOT EXISTS idx_doc_refs_tenant  ON document_references(tenant_id);
CREATE INDEX IF NOT EXISTS idx_doc_refs_source  ON document_references(source_document_id);
CREATE INDEX IF NOT EXISTS idx_doc_refs_target  ON document_references(target_document_id);
