-- Step 33: Add therapy_areas_json denorm column to support multi-select
-- therapy area field (therapy_area_multi_picker). Keeps therapy_area_id
-- for backward compatibility (still set to first value in array).
ALTER TABLE documents ADD COLUMN therapy_areas_json TEXT;

-- Backfill existing single-value rows into a JSON array.
UPDATE documents
SET therapy_areas_json = json_array(therapy_area_id)
WHERE therapy_area_id IS NOT NULL;
