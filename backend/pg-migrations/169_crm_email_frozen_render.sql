-- Migration 169: the approved email is the email that is sent
-- (docs/approved-email-builder-and-mlr-plan.md, Phase 0 — the email-freeze safety work).
--
-- Until now a branded template's HTML was drawn fresh at publish and at Re-send, from the current theme code,
-- brand image addresses and CMS address. A deploy between approval and publish could therefore change what the
-- doctor receives, without anyone reviewing it. Now:
--
--   render_frozen        The themed HTML, rendered ONCE when the template is submitted (and refreshed when its
--                        content or CRM details change while still editable). The CMS origin inside it is the
--                        placeholder https://cms.invalid; publish substitutes the real address, and in inline mode
--                        the {{attachments}} element is filled with the document buttons. Nothing else may change.
--   render_hash          SHA-256 of render_frozen.
--   approved_render_hash What the approver signed. Publish refuses when it no longer equals render_hash.
--
-- Plain (unthemed) templates keep NULL: their artefact is the hashed bodyText, and their HTML is a mechanical
-- wrapper around it. Rows submitted before this migration also keep NULL and publish as before; the publish
-- checklist says so, and a resubmission freezes them.

ALTER TABLE crm_email_template_lifecycle ADD COLUMN IF NOT EXISTS render_frozen text;
ALTER TABLE crm_email_template_lifecycle ADD COLUMN IF NOT EXISTS render_hash text;
ALTER TABLE crm_email_template_lifecycle ADD COLUMN IF NOT EXISTS approved_render_hash text;
