-- ---------------------------------------------------------------------------
-- 108 — Binder sections, ordering and context defaults
--
-- Binders gain what the Veeva binder model calls sections: a nested binder IS
-- a section of its parent (no new table), and it now carries
--
--   section_number        free text such as 1, 1.2 or A.3, shown before the
--                         name. Not unique: numbering is an editorial choice
--                         and two drafts of an outline may legitimately clash
--                         while someone renumbers.
--   position              explicit sibling order. Listings sort by position
--                         and then by name, so rows that were never reordered
--                         still read alphabetically.
--   show_section_numbers  display switch. Only the value on a ROOT binder is
--                         consulted: it governs its whole subtree, so one
--                         outline never mixes numbered and unnumbered levels.
--                         The column exists on every row only so that a
--                         section moved to the top level keeps a sensible
--                         value of its own.
--   brand, molecule, therapy area and country context defaults, used to
--                         pre-fill (as editable defaults) new documents created
--                         inside the binder, and later as auto-filing defaults.
--   thumbnail_document_id a member document whose preview represents the
--                         binder; NULL means the default icon.
--
-- Members gain an explicit position within their binder.
--
-- Existing rows are backfilled deterministically: binders by name then id
-- within their parent, members by the time they were filed then id.
-- ---------------------------------------------------------------------------

ALTER TABLE document_binders ADD COLUMN IF NOT EXISTS section_number text;
ALTER TABLE document_binders ADD COLUMN IF NOT EXISTS position integer NOT NULL DEFAULT 0;
ALTER TABLE document_binders ADD COLUMN IF NOT EXISTS show_section_numbers boolean NOT NULL DEFAULT true;
ALTER TABLE document_binders ADD COLUMN IF NOT EXISTS brand_id integer REFERENCES brands(id) ON DELETE SET NULL;
ALTER TABLE document_binders ADD COLUMN IF NOT EXISTS molecule_id integer REFERENCES molecules(id) ON DELETE SET NULL;
ALTER TABLE document_binders ADD COLUMN IF NOT EXISTS therapy_area_id integer REFERENCES therapy_areas(id) ON DELETE SET NULL;
ALTER TABLE document_binders ADD COLUMN IF NOT EXISTS target_country text;
ALTER TABLE document_binders ADD COLUMN IF NOT EXISTS thumbnail_document_id integer REFERENCES documents(id) ON DELETE SET NULL;

ALTER TABLE document_binder_members ADD COLUMN IF NOT EXISTS position integer NOT NULL DEFAULT 0;

WITH ranked AS (
  SELECT id,
         ROW_NUMBER() OVER (PARTITION BY tenant_id, parent_binder_id ORDER BY name, id) AS rn
    FROM document_binders
)
UPDATE document_binders b
   SET position = ranked.rn
  FROM ranked
 WHERE ranked.id = b.id
   AND b.position = 0;

WITH ranked AS (
  SELECT id,
         ROW_NUMBER() OVER (PARTITION BY binder_id ORDER BY added_at, id) AS rn
    FROM document_binder_members
)
UPDATE document_binder_members m
   SET position = ranked.rn
  FROM ranked
 WHERE ranked.id = m.id
   AND m.position = 0;

CREATE INDEX IF NOT EXISTS idx_document_binders_order
  ON document_binders(tenant_id, parent_binder_id, position);

CREATE INDEX IF NOT EXISTS idx_document_binder_members_order
  ON document_binder_members(binder_id, position);
