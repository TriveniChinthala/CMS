-- Step 27 follow-up: Content Type (taxonomy) supersedes the legacy
-- per-document "Asset Type" single_select field on Promotional Material.
-- field_definitions has no is_active column, so we DELETE the row outright.
-- Historical data_json["asset-type"] values stored on document_versions are
-- left intact — they become orphaned (no field_def → wizard + Details tab
-- skip them) but the seed's Step 27 backfill mapper still reads them to
-- pick a content_type_id, and dropping them would lose audit information.

DELETE FROM field_definitions WHERE slug = 'asset-type';
