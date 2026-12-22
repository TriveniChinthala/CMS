-- 014_full_cms_template_stage.sql — Step 14B reconfig
--
-- Closes Polish Backlog (h) partially: adds approval_code_templates.triggering_stage_id
-- so an approval template can be wired to a specific stage on a specific lifecycle.
-- The engine still selects by (object_type_id, is_default) — this column is data-only
-- documentation of intent for now, but is referenced by the Hetero Full CMS seed so
-- that template 4 is explicitly tied to the new 13-stage workflow's Medical Final
-- Approval stage. A future engine pass should select by (object_type_id, lifecycle_id,
-- from_stage_id=triggering_stage_id) when present, with fallback to is_default.

ALTER TABLE approval_code_templates ADD COLUMN triggering_stage_id INTEGER REFERENCES stages(id);

CREATE INDEX IF NOT EXISTS idx_act_triggering_stage ON approval_code_templates(triggering_stage_id);
