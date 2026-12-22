-- Step 33: Add countries_json denorm column to support multi-select
-- country field (country_multi_picker). Keeps target_country for
-- backward compatibility (still set to first value in array).
ALTER TABLE documents ADD COLUMN countries_json TEXT;

-- Backfill existing single-value rows into a JSON array.
UPDATE documents
SET countries_json = json_array(target_country)
WHERE target_country IS NOT NULL AND target_country != '';
