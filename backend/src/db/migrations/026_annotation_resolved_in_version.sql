-- Step 23 (version-aware annotations): when an annotation is resolved while
-- viewing a later version in the side-by-side compare modal, capture WHICH
-- version supplied the fix. Lets the compare modal render
-- "✓ Resolved in v{N}" badges on older-version pins, and lets future
-- reporting queries answer "of the 13 issues raised on v1, how many were
-- addressed in v2?".
--
-- Nullable. NULL means either (a) the annotation is still open, or
-- (b) the annotation was resolved without specifying a version (pre-Step-23
-- resolves from the per-version preview modal — those stay NULL forever).
-- Cross-version reference is fine: an annotation on asset_id=65 can point
-- its resolved_in_version at asset_id=66 (same root_asset_id family).
ALTER TABLE annotations ADD COLUMN resolved_in_version INTEGER REFERENCES assets(id);

-- Composite index for the rail's two main filters: "all annotations on this
-- asset" + "open vs resolved" partition. The existing idx_annotations_asset
-- (asset_id alone) stays as a covering parent — SQLite will pick the more
-- specific index when status is in the WHERE.
CREATE INDEX IF NOT EXISTS idx_annotations_asset_status
  ON annotations (asset_id, status);
