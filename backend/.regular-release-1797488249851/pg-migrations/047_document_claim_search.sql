-- ---------------------------------------------------------------------------
-- 047 — full-text search on documents and claims
--
-- Mirrors the DAM asset pattern from 044_dam_core.sql: a `search_vector`
-- tsvector column maintained by a BEFORE INSERT/UPDATE trigger, a GIN index
-- over it, and a one-time backfill so existing rows are searchable the moment
-- the migration lands.
--
-- Column choices are driven by the REAL schema, not by the feature spec, which
-- named two columns this table does not have:
--   * `documents.description`   — does not exist. The closest text-bearing
--                                 free-text columns that do are re_review_reason
--                                 and restart_reason, both included at weight C.
--   * `documents.approval_code` — does not exist either; approval codes live in
--                                 the separate `approval_codes` table keyed by
--                                 document_id. Rather than drop the (genuinely
--                                 useful) ability to search by approval code,
--                                 the trigger pulls the codes in via a
--                                 subquery, and a companion trigger on
--                                 approval_codes re-stamps the parent document
--                                 when a code is issued or superseded.
--
-- Weights: A = identity (document number, title, approval code)
--          B = scope (country codes)
--          C = descriptive / free text
-- ---------------------------------------------------------------------------

ALTER TABLE documents ADD COLUMN IF NOT EXISTS search_vector tsvector;
CREATE INDEX IF NOT EXISTS idx_doc_search ON documents USING GIN(search_vector);

-- countries_json / therapy_areas_json are TEXT columns holding a JSON array.
-- They are punched down to whitespace-separated tokens with a regexp rather
-- than cast to jsonb: a malformed value would raise inside the trigger and
-- block the write, and a trigger that can refuse a document write is a far
-- worse failure than an unindexed country list.
CREATE OR REPLACE FUNCTION update_document_search_vector()
RETURNS trigger AS $$
DECLARE
  codes text;
BEGIN
  SELECT string_agg(ac.code, ' ')
    INTO codes
    FROM approval_codes ac
   WHERE ac.document_id = NEW.id AND ac.tenant_id = NEW.tenant_id;

  NEW.search_vector :=
    setweight(to_tsvector('english', COALESCE(NEW.document_number, '')), 'A') ||
    setweight(to_tsvector('english', COALESCE(NEW.title, '')), 'A') ||
    setweight(to_tsvector('english', COALESCE(codes, '')), 'A') ||
    setweight(to_tsvector('english', COALESCE(NEW.target_country, '')), 'B') ||
    setweight(to_tsvector('english',
      regexp_replace(COALESCE(NEW.countries_json, ''), '[^A-Za-z0-9]+', ' ', 'g')), 'B') ||
    setweight(to_tsvector('english', COALESCE(NEW.content_type, '')), 'C') ||
    setweight(to_tsvector('english', COALESCE(NEW.re_review_reason, '')), 'C') ||
    setweight(to_tsvector('english', COALESCE(NEW.restart_reason, '')), 'C');
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS document_search_update ON documents;
CREATE TRIGGER document_search_update
  BEFORE INSERT OR UPDATE ON documents
  FOR EACH ROW EXECUTE FUNCTION update_document_search_vector();

-- An approval code is issued into its own table, which leaves the parent
-- document's vector stale. Touching the document row re-fires the trigger
-- above, which re-reads the codes. approval_codes is append-only apart from
-- status/superseded_at (see 002_immutability_triggers.sql), so this fires at
-- most twice per code.
CREATE OR REPLACE FUNCTION refresh_document_search_for_approval_code()
RETURNS trigger AS $$
BEGIN
  IF NEW.document_id IS NOT NULL THEN
    UPDATE documents
       SET updated_at = updated_at
     WHERE id = NEW.document_id AND tenant_id = NEW.tenant_id;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS approval_code_document_search_refresh ON approval_codes;
CREATE TRIGGER approval_code_document_search_refresh
  AFTER INSERT OR UPDATE ON approval_codes
  FOR EACH ROW EXECUTE FUNCTION refresh_document_search_for_approval_code();

-- ---------------------------------------------------------------------------
-- claims
--
-- The spec asked for "claim text + category". There is no `category` column on
-- claims; `claim_type` (efficacy / safety / ...) is the real analog and is what
-- is indexed here. `name` was added by 005_claim_substantiation.sql and is the
-- human label, so it sits alongside claim_text at weight A.
-- ---------------------------------------------------------------------------

ALTER TABLE claims ADD COLUMN IF NOT EXISTS search_vector tsvector;
CREATE INDEX IF NOT EXISTS idx_claim_search ON claims USING GIN(search_vector);

CREATE OR REPLACE FUNCTION update_claim_search_vector()
RETURNS trigger AS $$
BEGIN
  NEW.search_vector :=
    setweight(to_tsvector('english', COALESCE(NEW.claim_text, '')), 'A') ||
    setweight(to_tsvector('english', COALESCE(NEW.name, '')), 'A') ||
    setweight(to_tsvector('english', COALESCE(NEW.claim_type, '')), 'B') ||
    setweight(to_tsvector('english', COALESCE(NEW.approval_status, '')), 'C');
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS claim_search_update ON claims;
CREATE TRIGGER claim_search_update
  BEFORE INSERT OR UPDATE ON claims
  FOR EACH ROW EXECUTE FUNCTION update_claim_search_vector();

-- ---------------------------------------------------------------------------
-- One-time backfill. A no-op self-assignment re-fires each BEFORE UPDATE
-- trigger, which keeps the vector expression defined in exactly one place
-- instead of being duplicated (and then drifting) here.
-- ---------------------------------------------------------------------------
UPDATE documents SET updated_at = updated_at WHERE search_vector IS NULL;
UPDATE claims    SET updated_at = updated_at WHERE search_vector IS NULL;
