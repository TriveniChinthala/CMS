-- ---------------------------------------------------------------------------
-- 049 — Emergency bypass + lightweight amendment
--
-- Two gaps this closes:
--   1. A stuck document (the only holder of a required role is unavailable,
--      a mis-seeded permission, …) had no forward path except a full restart.
--   2. A one-word typo fix on an approved document required the entire
--      lifecycle to run again.
--
-- NOTE on the bypass columns: they are deliberately NOT added to audit.ts's
-- CHAIN_SPECS payloadCols — doing so would recompute every historical
-- row_hash and break the tamper-evidence chain. The bypass REASON is still
-- covered by the hash, because performTransition writes it into `comment` as
-- "EMERGENCY BYPASS: <reason>", and `comment` is inside the hashed payload.
-- ---------------------------------------------------------------------------

ALTER TABLE document_transitions ADD COLUMN IF NOT EXISTS is_emergency_bypass boolean NOT NULL DEFAULT false;
ALTER TABLE document_transitions ADD COLUMN IF NOT EXISTS bypass_reason text;
ALTER TABLE document_transitions ADD COLUMN IF NOT EXISTS bypass_authorized_by integer REFERENCES users(id);

CREATE INDEX IF NOT EXISTS idx_doc_transitions_bypass
  ON document_transitions(document_id) WHERE is_emergency_bypass;

-- ---------------------------------------------------------------------------
-- document_amendments
--
-- Columns beyond the original sketch, and why:
--   base_version_id   — the document_versions row the amendment started from,
--                       so completion can diff before/after and record what
--                       actually changed (see `fields_changed`). Needed because
--                       this codebase has NO field-level lock primitive: the
--                       minor-amendment window unlocks the WHOLE document, and
--                       the diff is what keeps the change fully visible to an
--                       auditor.
--   child_document_id — set when requires_full_review sends the amendment down
--                       the existing Restart Approval Workflow path, which
--                       creates a child document.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS document_amendments (
  id                     integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id              integer NOT NULL REFERENCES tenants(id),
  document_id            integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  amendment_type         text    NOT NULL,
  reason                 text    NOT NULL,
  fields_changed         jsonb   NOT NULL DEFAULT '[]',
  previous_approval_code text,
  new_approval_code      text,
  requires_full_review   boolean NOT NULL DEFAULT false,
  amendment_lifecycle_id integer REFERENCES lifecycles(id),
  child_document_id      integer REFERENCES documents(id),
  base_version_id        integer REFERENCES document_versions(id),
  status                 text    NOT NULL DEFAULT 'in_progress',
  requested_by           integer NOT NULL REFERENCES users(id),
  requested_at           timestamptz NOT NULL DEFAULT NOW(),
  approved_by            integer REFERENCES users(id),
  approved_at            timestamptz,
  completed_at           timestamptz,
  esignature_id          integer REFERENCES esignatures(id)
);

CREATE INDEX IF NOT EXISTS idx_amendments_document ON document_amendments(document_id, status);

-- At most ONE amendment may be open per document: the minor-amendment window
-- unlocks the document for editing, and two overlapping windows would make it
-- impossible to say which amendment a given edit belongs to.
CREATE UNIQUE INDEX IF NOT EXISTS idx_amendments_one_open_per_document
  ON document_amendments(document_id) WHERE status = 'in_progress';
