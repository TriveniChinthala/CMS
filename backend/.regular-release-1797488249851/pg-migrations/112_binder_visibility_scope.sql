-- ---------------------------------------------------------------------------
-- 112 — Binder visibility scope (tenant / division / private)
--
-- Until now every binder name was visible to every user of the tenant; only a
-- binder's CONTENTS were filtered, per document, by canRead. This adds a
-- per-binder visibility scope that can only NARROW who sees the binder itself:
--
--   tenant    every user of the tenant (the previous behaviour, and the default
--             for every existing row)
--   division  users in a division that the binder's brand belongs to, through
--             division_brands, plus the shared Common division; the creator
--             and tenant admins always
--   private   the creator and tenant admins only
--
-- The division membership used is exactly the one the document division
-- scope uses (user_divisions plus Common, tenant-admin bypass) — see
-- resolveBinderAccess in services/documentBinder.ts for how a tenant with
-- division scoping switched off is handled.
--
-- A binder's documents stay governed by the document-level read rules; this
-- column never makes a document readable. A section is visible only when it
-- and every binder above it are visible.
--
-- No constraint ties 'division' to a non-null brand_id: brand_id is ON DELETE
-- SET NULL, and such a constraint would block deleting a brand. The service
-- requires a brand when the scope is set; a division binder whose brand is
-- later deleted matches no division and falls back to creator and admins.
-- ---------------------------------------------------------------------------

ALTER TABLE document_binders
  ADD COLUMN IF NOT EXISTS visibility_scope text NOT NULL DEFAULT 'tenant';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'document_binders_visibility_scope_check') THEN
    ALTER TABLE document_binders
      ADD CONSTRAINT document_binders_visibility_scope_check
      CHECK (visibility_scope IN ('tenant', 'division', 'private'));
  END IF;
END
$$;

-- The visibility filter asks "the non-tenant binders of this tenant" and, for
-- division binders, joins division_brands on brand_id.
CREATE INDEX IF NOT EXISTS idx_document_binders_visibility
  ON document_binders(tenant_id, visibility_scope, brand_id)
  WHERE visibility_scope <> 'tenant';
