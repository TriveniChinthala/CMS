-- ---------------------------------------------------------------------------
-- 120 — Partial-word / document-number search (beta blocker B4)
--
-- Typed search used plainto_tsquery('english'), which only matches whole
-- (stemmed) words: "Leafl" found nothing although "Leaflet" found 38, and
-- "0025" never matched WCK-2026-0025 because the english parser stores the
-- number tail as the lexeme '-0025'. services/documentSearch.ts now ANDs a
-- prefix tsquery per term and ORs each term with a substring (ILIKE '%term%')
-- match on document_number, title and the issued approval codes.
--
-- These trigram GIN indexes are what keep that substring match off a
-- sequential scan as the library grows; similarity() from the same extension
-- breaks ties in the relevance order. pg_trgm is a trusted extension, so the
-- database owner can create it without superuser.
-- ---------------------------------------------------------------------------

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS idx_documents_title_trgm
  ON documents USING gin (title gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_documents_number_trgm
  ON documents USING gin (document_number gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_approval_codes_code_trgm
  ON approval_codes USING gin (code gin_trgm_ops);
