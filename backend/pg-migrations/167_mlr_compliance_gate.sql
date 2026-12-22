-- Migration 167: CMS-289 MLR compliance gate, configurable per stage.
--
-- When set, a forward transition OUT of the stage is refused while any MLR
-- checklist item in the stage's review areas (is_medical_review /
-- is_legal_review / is_regulatory_review, or every area when none is set) is
-- still unchecked. Send-backs are never gated. Defaults to 0, so no existing
-- lifecycle changes behaviour until a tenant admin turns it on.
ALTER TABLE stages
  ADD COLUMN IF NOT EXISTS requires_mlr_checklist_complete integer NOT NULL DEFAULT 0;
