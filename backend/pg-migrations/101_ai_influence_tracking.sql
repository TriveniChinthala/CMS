-- ---------------------------------------------------------------------------
-- 101 — AI influence tracking (F14)
--
-- Two questions this answers that the audit trail alone cannot:
--
--   "Which of our live materials started life as AI output?"
--       documents.ai_generated / ai_generation_surface
--
--   "Which of our APPROVALS were signed against AI-generated content?"
--       document_transitions.content_was_ai_generated
--
-- The second is the one that matters to an inspector, and it is why the flag is
-- copied onto the transition row rather than being read back through the
-- document. document_transitions is append-only and hash-chained: a flag stored
-- there records what was true AT THE MOMENT OF THE APPROVAL and cannot be
-- rewritten later by editing the document. Reading documents.ai_generated at
-- report time would instead tell you what is true today, which is a different
-- and much weaker claim.
--
-- ai_generation_session_id is intentionally unconstrained: it points at
-- ai_audit_trail.id, but that table has no foreign key onto documents either
-- (see migration 100), and a purge of old audit rows must not cascade into
-- rewriting a document's provenance flag.
-- ---------------------------------------------------------------------------

ALTER TABLE documents ADD COLUMN IF NOT EXISTS ai_generated boolean NOT NULL DEFAULT false;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS ai_generation_session_id integer;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS ai_generation_surface text;

ALTER TABLE document_transitions
  ADD COLUMN IF NOT EXISTS content_was_ai_generated boolean NOT NULL DEFAULT false;

-- The documents-list "AI" filter and the analytics rollup.
CREATE INDEX IF NOT EXISTS idx_documents_ai_generated
  ON documents (tenant_id, ai_generated)
  WHERE ai_generated;

-- "Show me approvals signed against AI-generated content."
CREATE INDEX IF NOT EXISTS idx_doc_transitions_ai_content
  ON document_transitions (tenant_id, content_was_ai_generated)
  WHERE content_was_ai_generated;
