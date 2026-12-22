-- CMS-87: tenant-admin ability to disable any document.
--
-- is_disabled is a pure visibility toggle -- independent of current_stage_id
-- / workflow. A disabled document is invisible to every non-admin on every
-- read path (list, My Tasks, search, insights, direct detail access);
-- tenant admins always see it, with an indicator. Documents default to
-- enabled (0) and stay that way unless a tenant admin explicitly disables
-- them.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS is_disabled integer NOT NULL DEFAULT 0;
