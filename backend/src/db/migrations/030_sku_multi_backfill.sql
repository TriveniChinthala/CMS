-- Step 26b: SKU field is now multi-select. Convert any existing scalar
-- data_json["sku"] payloads (number) to a 1-element array [number] so the
-- new array-only readers don't break on legacy data. Idempotent: rows that
-- already store an array are skipped via the json_type guard.
--
-- Note: documents.sku_id remains a single FK column (now denoting "primary
-- SKU" = first element of the array). Application code (deriveDenormCols)
-- keeps it in sync on write.

UPDATE document_versions
   SET data_json = json_set(
         data_json,
         '$.sku',
         json_array(json_extract(data_json, '$.sku'))
       )
 WHERE json_extract(data_json, '$.sku') IS NOT NULL
   AND json_type(data_json, '$.sku') != 'array';
