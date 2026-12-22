-- ---------------------------------------------------------------------------
-- 104 — Content taxonomy as a hierarchy with routing defaults (F9)
--
-- content_taxonomy has been a FLAT list with a `category` label since migration
-- 037. This makes it a real tree, and gives a node somewhere to state the
-- workflow it should default to.
--
-- ===========================================================================
-- WHAT THIS DOES NOT DO, AND WHY
-- ===========================================================================
-- The brief for this asked to "seed hierarchy relationships for the existing 33
-- rows". Those 33 rows were read before this was written, and the honest finding
-- is that there is NO parent/child relationship latent in them beyond the
-- `category` column they already carry. They are 18 Material types, 8 Reference
-- types, 6 Component types and 1 Template type, all mutually exclusive siblings:
-- "Website" under Reference and "Website" under Material are different things,
-- not a parent and a child; "Video" (Material) and "Video" (Component) likewise.
--
-- So no parent_id values are seeded, and NO GROUPING ROWS ARE INVENTED. Adding
-- four synthetic "Material"/"Reference"/… rows to this table would have been the
-- obvious way to produce a two-level tree, and it would have been wrong:
-- content_taxonomy.id is what documents.document_type_id points at, and every
-- picker in the application selects from this table. A grouping row would
-- immediately appear as a choosable document type called "Material", and a
-- document could be created with it.
--
-- Instead:
--   * `category` IS the top level. services/contentTaxonomy.ts builds the tree
--     with the real category values as roots and the real rows beneath them.
--   * `parent_id` is available for genuine nesting an administrator configures
--     later (a "Brochure" with "8-page Brochure" and "Leave-behind" beneath it,
--     say), and the tree query recurses through it when it is set.
--   * `taxonomy_path` and `hierarchy_level` are maintained from the real data:
--     level 0 for a row with no parent, and a path of "Category / Label", so the
--     flat pickers can surface the hierarchy as a label without being rewritten.
--
-- ===========================================================================
-- ROUTING DEFAULTS
-- ===========================================================================
-- default_lifecycle_id / default_review_path / routing_rules let a content type
-- state which workflow it should take. They are DEFAULTS that the document
-- creation path may use, not an override of it: the authority on which lifecycle
-- a document gets remains services/document.ts createDocument, whose F7
-- applies-to-conditions evaluation runs regardless. A content type cannot select
-- a lifecycle whose own conditions the document fails.
-- ---------------------------------------------------------------------------

ALTER TABLE content_taxonomy ADD COLUMN IF NOT EXISTS parent_id integer REFERENCES content_taxonomy(id);
ALTER TABLE content_taxonomy ADD COLUMN IF NOT EXISTS hierarchy_level integer NOT NULL DEFAULT 0;
ALTER TABLE content_taxonomy ADD COLUMN IF NOT EXISTS taxonomy_path text;
ALTER TABLE content_taxonomy ADD COLUMN IF NOT EXISTS default_lifecycle_id integer REFERENCES lifecycles(id);
ALTER TABLE content_taxonomy ADD COLUMN IF NOT EXISTS default_review_path text;
ALTER TABLE content_taxonomy ADD COLUMN IF NOT EXISTS routing_rules jsonb NOT NULL DEFAULT '{}';

CREATE INDEX IF NOT EXISTS idx_content_taxonomy_parent
  ON content_taxonomy (tenant_id, parent_id);

-- Backfill the path for every existing row from its real category and label.
-- Re-runnable: it only fills rows whose path has not been set.
UPDATE content_taxonomy
   SET taxonomy_path = CASE
         WHEN category IS NULL OR category = '' THEN type_label
         ELSE category || ' / ' || type_label
       END,
       hierarchy_level = 0
 WHERE taxonomy_path IS NULL
   AND parent_id IS NULL;
