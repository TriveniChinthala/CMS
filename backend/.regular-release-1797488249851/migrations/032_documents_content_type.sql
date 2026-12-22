-- Step 27: classify each document by its standard content type.
-- Nullable here (so existing rows are valid); the create-document API
-- gates new documents on a non-null content_type_id at validation time.
-- Backfill of pre-existing seed documents lives in seed/hetero.ts.

ALTER TABLE documents
  ADD COLUMN content_type_id INTEGER REFERENCES content_taxonomy(id);
