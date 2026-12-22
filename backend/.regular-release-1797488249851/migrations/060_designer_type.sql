-- Step F1: Internal vs External Designer access model.
-- designer_type is only meaningful for users holding the 'designer' role:
--   'internal' — My Tasks + Documents (assigned docs), full metadata view
--   'external' — My Tasks only, assigned docs only, metadata stripped
-- NULL for all non-designer users (and legacy designers default to internal
-- behaviour at the application layer).
ALTER TABLE users ADD COLUMN designer_type TEXT;
