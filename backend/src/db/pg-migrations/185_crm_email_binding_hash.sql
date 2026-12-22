-- Migration 185: one hash binds an Approved Email approval to what is sent (sprint 2: P0-5).
--
-- The approval used to cover only the frozen HTML (approved_render_hash). The subject, the header lines, the footer,
-- the product, the validity window and the linked document versions were outside it, and the validity could be
-- edited after approval. Now the approver's decision is recorded as one hash over all of them, recomputed (never
-- compared column by column) before publish and Re-send.
--
--   approved_binding_hash   sha256 of the canonical JSON in services/crmEmailTemplates.ts computeBindingHash
--   approved_valid_from     the validity window the approval covered: it may be narrowed afterwards
--   approved_valid_until    (shorten freely, audited), never widened without a new review
-- Idempotent.

ALTER TABLE crm_email_template_lifecycle
  ADD COLUMN IF NOT EXISTS approved_binding_hash text,
  ADD COLUMN IF NOT EXISTS approved_valid_from text,
  ADD COLUMN IF NOT EXISTS approved_valid_until text;
