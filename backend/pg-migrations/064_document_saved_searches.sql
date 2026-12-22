-- Saved filter sets for the DOCUMENT full-text / faceted search.
--
-- Deliberately a separate table from `saved_searches` (045_dam_saved_searches),
-- which belongs to the DAM asset library. The two features save different
-- filter shapes for different search surfaces, and the DAM one is shipped and
-- in use — widening or re-purposing its table to carry a second consumer would
-- put a working feature at risk for no gain. Two small tables, one owner each.
--
-- `filters` holds a services/documentSearch.ts DocumentSearchFilters object:
-- { q, statuses, contentTypes, brandIds, therapyIds, countries }.
CREATE TABLE IF NOT EXISTS document_saved_searches (
  id         integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id  integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id    integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name       text NOT NULL,
  filters    jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz DEFAULT NOW()
);

-- Every read path is "this tenant, this user" — a saved search is private to
-- the person who saved it, and there is no surface that lists another user's.
CREATE INDEX IF NOT EXISTS idx_document_saved_searches_user
  ON document_saved_searches(tenant_id, user_id);

-- One name per user per tenant: re-saving under an existing name is an update
-- of that filter set, not a second row the user then has to tell apart.
CREATE UNIQUE INDEX IF NOT EXISTS idx_document_saved_searches_unique_name
  ON document_saved_searches(tenant_id, user_id, name);
