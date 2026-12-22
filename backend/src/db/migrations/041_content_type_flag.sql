-- Step 33: Add content_type_flag to content_taxonomy so Document Type
-- drives the Promotional/Non-Promotional classification automatically.
-- The form no longer asks the user; the backend derives it from the
-- selected Document Type.
ALTER TABLE content_taxonomy ADD COLUMN content_type_flag TEXT
  CHECK (content_type_flag IN ('promotional', 'non_promotional'));

-- Backfill based on category:
--   Promotional Content, Sales Force Materials, Digital & Web,
--   Patient-Facing Materials  → promotional
--   Educational & Scientific  → non_promotional
--   Anything else             → promotional (safe default)
UPDATE content_taxonomy
SET content_type_flag = CASE
  WHEN category = 'Educational & Scientific' THEN 'non_promotional'
  ELSE 'promotional'
END;
