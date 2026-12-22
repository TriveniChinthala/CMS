-- ---------------------------------------------------------------------------
-- 085 — Search analytics (Roadmap #124)
--
-- "Track searched-but-not-found queries to surface content gaps."
--
-- One row per document search, with what was typed and how many results came
-- back. The interesting rows are the ones where result_count is 0: somebody
-- went looking for material this library does not have, which is a content gap
-- nobody would otherwise hear about. A zero-result search is a request, and
-- until now this application threw it away.
--
--
-- WHY THE RESULT COUNT IS STORED AND NOT RECOMPUTED
-- -------------------------------------------------
-- It has to be. The number of results a query returns depends on the SEARCHING
-- USER's document visibility — re-running "oncology dosing" tomorrow, as
-- somebody else, answers a different question. And the gap this feature exists
-- to surface is partly created by that: a query that returns nothing for a
-- brand-scoped reviewer may return plenty for an administrator, and "the
-- material exists but the people who need it cannot see it" is a finding too.
-- So the count is recorded as it was experienced, at the moment it was
-- experienced.
--
--
-- WHAT IS NOT STORED
-- ------------------
-- No filters, no facet selections, no result ids. The gap report groups by the
-- TEXT people typed, and storing the rest would turn a small append-only log
-- into a second copy of the search API's request shape, which would then have
-- to be migrated whenever that shape changed. `query_text` and
-- `result_count` are what the report reads.
--
-- Empty and one-character queries are never logged (see services/
-- searchAnalytics.ts): they are keystrokes on the way to a query, not
-- questions, and they would swamp the counts that matter.
--
--
-- user_id IS NULLABLE, ON DELETE SET NULL
-- ---------------------------------------
-- The gap report groups by query text, never by person — it exists to find
-- missing CONTENT, not to audit individuals. Keeping user_id at all is for
-- support ("who reported they could not find X?") and for the visibility
-- finding above; SET NULL rather than CASCADE so that deleting a user does not
-- quietly delete the evidence of the gaps they found.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS search_query_log (
  id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id      integer REFERENCES users(id) ON DELETE SET NULL,
  query_text   text NOT NULL,
  result_count integer NOT NULL,
  searched_at  timestamptz NOT NULL DEFAULT NOW()
);

-- The gap report: "in this tenant, over this window, which low-result queries
-- came up most often". Both predicates are on this index.
CREATE INDEX IF NOT EXISTS idx_search_query_log_tenant_time
  ON search_query_log (tenant_id, searched_at DESC);

-- The zero-result subset is the point of the feature and is a small fraction of
-- the table, so it gets its own partial index rather than making the report
-- filter the whole log.
CREATE INDEX IF NOT EXISTS idx_search_query_log_zero_results
  ON search_query_log (tenant_id, searched_at DESC) WHERE result_count = 0;
