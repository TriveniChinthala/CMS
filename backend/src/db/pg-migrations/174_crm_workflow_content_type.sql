-- Migration 174: a CRM Email workflow may bind to a content type, like a document workflow.
--
-- Migration 171 forbade an object type on a crm_email workflow (the review route was one per
-- tenant). Now the create dialog is one flow for both kinds — Applies to, Name, Content Type —
-- and the content type SCOPES the email review: an email template's source document has a content
-- type, and its submission runs through the active CRM Email workflow bound to that type, falling
-- back to the active general one (object_type_id NULL, "All content types"). Activation is scoped
-- per (kind, content type): activating a Promotional email workflow leaves the general one and the
-- other types' workflows active.
--
-- Document workflows are unchanged: they still require their content type.

ALTER TABLE lifecycles DROP CONSTRAINT IF EXISTS lifecycles_kind_object_pairing;
ALTER TABLE lifecycles ADD CONSTRAINT lifecycles_kind_object_pairing
  CHECK ((applies_to = 'document' AND object_type_id IS NOT NULL) OR applies_to = 'crm_email');
