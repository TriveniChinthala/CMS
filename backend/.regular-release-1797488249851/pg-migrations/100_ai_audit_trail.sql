-- ---------------------------------------------------------------------------
-- 100 — Full AI interaction audit trail (F13)
--
-- `ai_precheck_runs` (migration 060-ish) already captures the right SHAPE for
-- one surface: model, token counts, timing, the input text. Every other AI
-- surface in this system — brief generation, content generation, localization,
-- repurposing, taxonomy classification — discarded the prompt and the response
-- the moment it had parsed what it wanted. This table is that record, for all
-- of them, in one place.
--
-- ===========================================================================
-- STORING THE SYSTEM PROMPT IS THE POINT, NOT AN OVERSIGHT
-- ===========================================================================
-- `system_prompt` routinely contains approved claim text, PI section content
-- and brand voice guidelines, because that is what the generation surfaces put
-- in it. Storing it looks like a data-minimisation problem and is the opposite:
-- an auditor asking "what was this AI actually told when it drafted the copy
-- that ended up in an approved promotional piece?" cannot be answered by a
-- record that kept only the reply. The row is tenant-scoped like every other
-- table here, and it is reachable only through the tenant-admin AI Audit Log
-- and the owning document's own AI History tab.
--
-- ===========================================================================
-- ONE INDEX OF ALL AI ACTIVITY, WITHOUT DUPLICATING THE OTHER TABLES
-- ===========================================================================
-- ai_precheck_runs and ai_review_summaries keep their own rows — they hold
-- structured findings this table has no business restating. What goes in here
-- for those surfaces is a thin CROSS-REFERENCE: surface, document, model,
-- tokens, timing, and the owning row's id in `parsed_response`. So "every AI
-- interaction touching document 42" is one query against one table, while the
-- detailed findings stay where the features that produced them expect them.
--
-- ===========================================================================
-- NO FOREIGN KEY ON document_id
-- ===========================================================================
-- Deliberate, and the same call ai_precheck_runs made differently. An AI
-- interaction frequently happens BEFORE any document exists (classifying a
-- brief's description, generating variants) and must still be recorded; and a
-- deleted document must not take the evidence of what an AI was asked with it.
-- resulting_document_id is unconstrained for the same reason.
-- ---------------------------------------------------------------------------

CREATE TABLE ai_audit_trail (
  id                       integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id                integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id                  integer,
  surface                  text    NOT NULL,
  document_id              integer,
  session_id               integer,
  user_prompt              text,
  system_prompt            text,
  source_data_used         jsonb   NOT NULL DEFAULT '{}',
  raw_response             text,
  parsed_response          jsonb,
  model_used               text    NOT NULL,
  model_version            text,
  -- NULL when the call site does not set a temperature. This codebase's
  -- Anthropic calls do not pass one, so recording a plausible-looking 0.7 here
  -- would be a fabricated audit value; null is the honest record.
  temperature              real,
  max_tokens               integer,
  input_tokens             integer,
  output_tokens            integer,
  response_time_ms         integer,
  status                   text    NOT NULL DEFAULT 'completed',
  error_message            text,
  user_accepted            boolean,
  user_edits               jsonb,
  resulting_document_id    integer,
  resulting_text_asset_id  integer,
  created_at               timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ai_audit_document
  ON ai_audit_trail (document_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_ai_audit_tenant_time
  ON ai_audit_trail (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_audit_surface
  ON ai_audit_trail (tenant_id, surface, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_audit_user
  ON ai_audit_trail (tenant_id, user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_audit_resulting_document
  ON ai_audit_trail (resulting_document_id)
  WHERE resulting_document_id IS NOT NULL;
