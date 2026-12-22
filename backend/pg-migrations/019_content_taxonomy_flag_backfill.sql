-- CMS-137 follow-up: content_type_flag decides whether a document type shows
-- up under Promotional vs Non-Promotional document creation. Only "Material"
-- is promotional -- every other category (Component, Reference, and any
-- tenant-added category) is non-promotional. Rows created before this rule
-- existed (notably the seeded Component types) were left with a NULL flag,
-- which the app treats as a promotional default -- backfill them so the
-- picker actually reflects the rule instead of an accidental fallback.

UPDATE content_taxonomy
   SET content_type_flag = 'non_promotional'
 WHERE category <> 'Material'
   AND content_type_flag IS NULL;
