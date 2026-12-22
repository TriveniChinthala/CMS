-- Step 21: pre-transition content validation flags
-- Stages can require assets and/or claims to exist on the document before
-- the transition is allowed. Checked in services/document.ts before Fair
-- Balance. Both default to 0 = backward compatible.
ALTER TABLE stages ADD COLUMN requires_assets_before_entry INTEGER NOT NULL DEFAULT 0;
ALTER TABLE stages ADD COLUMN requires_claims_before_entry INTEGER NOT NULL DEFAULT 0;
