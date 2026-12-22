-- Migration 163: give material types with NO document type links a default set.
--
-- On a fresh database object_type_document_types stays empty (031 ran before
-- 037 seeded content_taxonomy), so the New Document page offered 0 document
-- types. Numbered after 152 so material types are already classified.
--
-- Only types with no links at all are filled: a type an admin has configured
-- keeps exactly its links (CMS-210).

-- 1. Document types: 'Material' is promotional; everything else non_promotional.
UPDATE content_taxonomy
   SET content_type_flag = 'promotional'
 WHERE category = 'Material'
   AND (content_type_flag IS NULL OR content_type_flag = '');

UPDATE content_taxonomy
   SET content_type_flag = 'non_promotional'
 WHERE category <> 'Material'
   AND (content_type_flag IS NULL OR content_type_flag = '');

-- 2. Unconfigured material types get the document types of their own content
--    type; an unclassified material type counts as promotional (as in 152).
INSERT INTO object_type_document_types (tenant_id, object_type_id, document_type_id)
SELECT ot.tenant_id, ot.id, ct.id
  FROM object_types ot
  JOIN content_taxonomy ct ON ct.tenant_id = ot.tenant_id
 WHERE COALESCE(ot.content_type_flag, 'promotional') = ct.content_type_flag
   AND NOT EXISTS (SELECT 1 FROM object_type_document_types x WHERE x.object_type_id = ot.id)
ON CONFLICT (tenant_id, object_type_id, document_type_id) DO NOTHING;

-- 3. Checklist item 275 named a demo palette (Navy #0F2A5C, Teal #0D9488);
--    the check is against the brand's own palette in CMS.
UPDATE mlr_checklist_items
   SET checklist_item = 'Are the active CMS brand colors and approved palette used consistently?'
 WHERE item_number = 275
   AND checklist_item LIKE 'Are brand colors (Navy #0F2A5C%';
