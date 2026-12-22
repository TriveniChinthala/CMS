CREATE TABLE document_upload_batches (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  created_by integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);

ALTER TABLE documents ADD COLUMN upload_batch_id integer,
  ADD CONSTRAINT documents_upload_batch_fk FOREIGN KEY (tenant_id, upload_batch_id)
    REFERENCES document_upload_batches (tenant_id, id) ON DELETE SET NULL (upload_batch_id);

CREATE INDEX documents_upload_batch_idx ON documents (tenant_id, upload_batch_id)
  WHERE upload_batch_id IS NOT NULL;
