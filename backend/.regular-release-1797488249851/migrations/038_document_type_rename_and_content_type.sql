-- Step 31: split "Content Type" into two fields.
--   1. The existing taxonomy FK (Graph/Logo/Brochure/... from content_taxonomy)
--      is renamed content_type_id -> document_type_id ("Document Type" in UI).
--   2. A new documents.content_type column holds the promotional class with
--      exactly two values: 'promotional' | 'non_promotional'. Existing rows
--      default to 'promotional'.
ALTER TABLE documents RENAME COLUMN content_type_id TO document_type_id;

ALTER TABLE documents ADD COLUMN content_type TEXT NOT NULL DEFAULT 'promotional'
  CHECK (content_type IN ('promotional', 'non_promotional'));
