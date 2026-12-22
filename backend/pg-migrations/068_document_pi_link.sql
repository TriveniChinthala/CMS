-- ---------------------------------------------------------------------------
-- 068 — Parent-child document notifications on PI update (Roadmap #22)
--
-- A promotional document is written against a Prescribing Information document.
-- When that PI changes — a new version supersedes it, or it is edited in place
-- — every promotional material relying on it has to be looked at again, because
-- the label it was fair-balanced against is no longer the label in force.
--
-- Until now there was NO link from a `documents` row to a specific
-- `pi_documents` row. Claims reach PI content through
-- claims -> claim_pi_sections -> pi_sections -> pi_documents, but that is a
-- CLAIM's provenance, not a document's declared dependency: a document can rely
-- on a PI without quoting a single claim from it (layout, indication statement,
-- the ISI block), and a document that does quote claims may rely on a different
-- PI than the one those claims were sourced from. So this is a new, additive
-- link rather than a query over the existing one.
--
-- ---------------------------------------------------------------------------
-- Deliberately a plain nullable FK
-- ---------------------------------------------------------------------------
-- Roadmap #28 ("Related ISI/PI Formal Linking") is not built yet and will want
-- to extend this same link with presence-validation during review. Keeping this
-- as a nullable column with no CHECK, no NOT NULL and no trigger means that
-- work EXTENDS this (adding validation on top) rather than conflicting with it
-- (having to unpick a constraint that assumed every document has a PI). Most
-- documents legitimately have no PI — non-promotional material, internal
-- training decks — so NULL is the correct default and not a migration gap.
--
-- No ON DELETE CASCADE, and no ON DELETE SET NULL either: the DELETE handler in
-- routes/admin/reference/pi-documents.ts already converts a foreign-key
-- violation into a 409 "pi_document_in_use", which is the right answer. A PI
-- that promotional material still points at must not be deletable out from
-- under it, and silently NULLing the link would destroy exactly the dependency
-- record this feature exists to keep.
-- ---------------------------------------------------------------------------

ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS pi_document_id integer REFERENCES pi_documents(id);

-- The cascade's only query is "every document pointing at this PI id", scoped
-- to a tenant. Partial, because the overwhelming majority of rows are NULL and
-- have no business enlarging this index.
CREATE INDEX IF NOT EXISTS idx_documents_pi_document
  ON documents(tenant_id, pi_document_id)
  WHERE pi_document_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- The durable flag
-- ---------------------------------------------------------------------------
-- `documents.needs_re_review` + `re_review_reason` already exist (001_baseline)
-- and are already the established flag for exactly this shape of event: the
-- claim-withdrawal cascade (routes/admin/claims.ts), the approval-code registry
-- (services/approvalCodeRegistry.ts) and the pack-shot service
-- (services/dam/packshot-service.ts) all set that pair, and the document detail
-- page already renders a banner off it. This cascade sets them too — inventing a
-- fourth, parallel "needs attention" flag would mean the UI banner either misses
-- PI changes or has to learn a second column.
--
-- What that pair CANNOT answer is "since when, and was it the PI?". Both are
-- operationally real: a reviewer triaging a backlog needs to sort by how long a
-- document has been sitting flagged, and a compliance report needs to separate
-- label-driven re-reviews from claim-driven ones. `re_review_reason` is free
-- text written for humans and is not safe to parse for either. Hence one
-- additional, narrowly-scoped timestamp column rather than a general one.
--
-- NULL means "not flagged by a PI change". It is cleared, not deleted, when the
-- re-review is resolved.
-- ---------------------------------------------------------------------------
ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS needs_pi_rereview_since timestamptz;

-- "Everything still waiting on a PI-driven re-review, oldest first" — the
-- worklist query.
CREATE INDEX IF NOT EXISTS idx_documents_needs_pi_rereview
  ON documents(tenant_id, needs_pi_rereview_since)
  WHERE needs_pi_rereview_since IS NOT NULL;
