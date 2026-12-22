-- Regulated major.minor versioning for assets, mirroring document_versions
-- (see services/document.ts versionLabel): a fresh asset starts at 0.1, every
-- "Upload new version" bumps the minor (0.2, 0.3, ...), and approval promotes
-- the version being locked/watermarked to the next major with minor reset to
-- 0 (see services/assetWatermarkRunner.ts). Purely a display concern -- the
-- existing asset_version integer is untouched and remains the sequencing key
-- for MAX()+1 uploads and annotation-resolution ordering.
ALTER TABLE assets ADD COLUMN IF NOT EXISTS version_major integer NOT NULL DEFAULT 0;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS version_minor integer NOT NULL DEFAULT 1;

-- Backfill: assets already locked (approved at least once) read as steady-state
-- major versions; everything else keeps the fresh-upload default of 0.1.
UPDATE assets SET version_major = 1, version_minor = 0 WHERE is_locked = 1;
