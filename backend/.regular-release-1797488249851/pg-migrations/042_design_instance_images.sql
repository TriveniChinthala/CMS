-- Images a designer/marketer drops directly into a Design Editor canvas
-- (a real product photo, logo, or MOA diagram in an "Image"/"Pack Shot"/
-- "Logo" zone) — deliberately separate from the `assets` table, which is
-- the document's single reviewed/MLR-tracked source creative file (capped
-- at one per document, with fingerprinting/duplicate-detection/versioning
-- that don't apply here). A design instance may hold any number of these.
CREATE TABLE IF NOT EXISTS design_instance_images (
  id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  document_id  integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  uploaded_by  integer NOT NULL REFERENCES users(id),
  file_name    text NOT NULL,
  mime_type    text NOT NULL,
  file_size    integer NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS design_instance_images_document_idx ON design_instance_images(document_id);
