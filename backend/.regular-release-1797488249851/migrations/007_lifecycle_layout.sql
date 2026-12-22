-- 007_lifecycle_layout.sql — Visual designer layout coordinates on stages.
-- Coordinates are persisted via PUT /api/admin/lifecycles/:id/layout and are
-- presentation-only: the lifecycle executor ignores them. Default 0/0 is the
-- "never positioned" sentinel that triggers initial auto-layout on first open.

ALTER TABLE stages ADD COLUMN layout_x REAL NOT NULL DEFAULT 0;
ALTER TABLE stages ADD COLUMN layout_y REAL NOT NULL DEFAULT 0;
