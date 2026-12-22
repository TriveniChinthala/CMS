-- Migration 188: an email layout is published only on an MLR approval (sprint 3: P1-3).
--
-- Layouts (the locked header, footer and mandatory blocks templates are built on) used to be published by a tenant
-- admin with no review. Now each published version names the approved, current document that holds its MLR
-- approval. A recall of that document (withdrawn, superseded, disabled, expired) stops every Approved Email built on
-- the version, through the linked-document sweep (services/crmEmailStatusSync.ts).
--
--   email_layout_versions.approval_document_id   the MLR-approved document this version was published on
-- Idempotent.

ALTER TABLE email_layout_versions
  ADD COLUMN IF NOT EXISTS approval_document_id integer REFERENCES documents (id) ON DELETE RESTRICT;
