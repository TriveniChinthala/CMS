-- ---------------------------------------------------------------------------
-- 116 — Binder sibling names are unique regardless of letter case (CMS-263)
--
-- Migration 065 made sibling names unique, but compared them exactly, so
-- "Q3 Filing" and "q3 filing" could sit side by side under one parent while the
-- app's own check let the second one through as well. Both now compare
-- lower(name), the same rule the app applies.
--
-- Existing case-only duplicates are kept, not merged: the oldest of each set
-- keeps its name and every later one gets its id appended ("q3 filing (42)"),
-- so the new index can be built and nothing filed in them moves.
-- ---------------------------------------------------------------------------

UPDATE document_binders b
   SET name = b.name || ' (' || b.id || ')'
 WHERE EXISTS (
   SELECT 1 FROM document_binders o
    WHERE o.tenant_id = b.tenant_id
      AND o.parent_binder_id IS NOT DISTINCT FROM b.parent_binder_id
      AND lower(o.name) = lower(b.name)
      AND o.id < b.id
 );

DROP INDEX IF EXISTS idx_document_binders_unique_child_name;
DROP INDEX IF EXISTS idx_document_binders_unique_root_name;

-- Still two partial indexes: NULL never equals NULL in a unique index, so one
-- index over (tenant_id, parent_binder_id, ...) would not constrain the root.
CREATE UNIQUE INDEX IF NOT EXISTS idx_document_binders_unique_child_name_ci
  ON document_binders(tenant_id, parent_binder_id, lower(name))
  WHERE parent_binder_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_document_binders_unique_root_name_ci
  ON document_binders(tenant_id, lower(name))
  WHERE parent_binder_id IS NULL;
