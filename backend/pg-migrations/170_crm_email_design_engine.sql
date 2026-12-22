-- Migration 170: CRM email templates built on library layouts
-- (docs/approved-email-builder-and-mlr-plan.md, Phase 4 — "CRM email uses the library layouts").
--
-- A new CRM email template can now start from a PUBLISHED email layout (migration 168). Such a template runs on
-- the 'design' engine: its draft holds a copy of the layout's design (rows -> columns -> blocks), edited in the
-- visual builder with the layout's locks enforced on the server, and compiled by the one email compiler
-- (services/emailDesign/compile.ts). Templates made before this, and ones made from the old starting texts, stay
-- on the 'legacy' engine and change in nothing.
--
-- The design is COPIED, never referenced: later edits to the library layout do not touch a draft or anything in
-- review. base_layout_version_id records provenance and is the lock authority (validateAgainstBase).
--
-- At submit the design is frozen through the migration-169 pipeline: the compiled HTML goes to render_frozen
-- (with the placeholder origin), its hash to render_hash, and the compiled plain text to the new
-- body_text_frozen, so publish and Re-send send signed bytes on this engine too.

ALTER TABLE email_templates ADD COLUMN IF NOT EXISTS render_engine text NOT NULL DEFAULT 'legacy';
ALTER TABLE email_templates DROP CONSTRAINT IF EXISTS email_templates_render_engine_check;
ALTER TABLE email_templates ADD CONSTRAINT email_templates_render_engine_check
  CHECK (render_engine IN ('legacy', 'design'));
ALTER TABLE email_templates ADD COLUMN IF NOT EXISTS design_json text;
ALTER TABLE email_templates ADD COLUMN IF NOT EXISTS base_layout_version_id integer;
-- Autosave concurrency for the draft design (two tabs), like email_layout_versions.revision.
ALTER TABLE email_templates ADD COLUMN IF NOT EXISTS draft_revision integer NOT NULL DEFAULT 0;

ALTER TABLE crm_email_template_lifecycle ADD COLUMN IF NOT EXISTS render_engine text NOT NULL DEFAULT 'legacy';
ALTER TABLE crm_email_template_lifecycle DROP CONSTRAINT IF EXISTS crm_etl_render_engine_check;
ALTER TABLE crm_email_template_lifecycle ADD CONSTRAINT crm_etl_render_engine_check
  CHECK (render_engine IN ('legacy', 'design'));
ALTER TABLE crm_email_template_lifecycle ADD COLUMN IF NOT EXISTS design_json text;
ALTER TABLE crm_email_template_lifecycle ADD COLUMN IF NOT EXISTS base_layout_version_id integer;
ALTER TABLE crm_email_template_lifecycle ADD COLUMN IF NOT EXISTS body_text_frozen text;
