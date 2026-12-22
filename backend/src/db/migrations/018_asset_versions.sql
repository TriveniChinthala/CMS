-- 018_asset_versions.sql — Explicit asset versioning (Step 18)
--
-- Each "asset family" is the lineage of versions a user explicitly creates by
-- clicking "Upload new version" on an existing asset row. v1 of a family has
-- root_asset_id == id (set in code on first insert because the AUTOINCREMENT
-- id isn't known until after INSERT). v2+ has root_asset_id == <root v1 id>.
--
-- All versions share the same root_asset_id so "show me all versions of this
-- asset" is a single indexed lookup, and "latest version of each family" is
-- `WHERE asset_version = (SELECT MAX(asset_version) FROM assets v WHERE
-- v.root_asset_id = a.root_asset_id)`.

ALTER TABLE assets ADD COLUMN root_asset_id INTEGER REFERENCES assets(id);

-- Backfill: every existing asset is its own root (no version history).
UPDATE assets SET root_asset_id = id WHERE root_asset_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_assets_root ON assets (root_asset_id);
