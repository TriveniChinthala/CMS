-- ---------------------------------------------------------------------------
-- 078 — Category-based document security (Roadmap #12)
--
-- "Document categories with security rules based on category membership."
--
-- There was no implementation of any of this: no document_categories table, no
-- category column on documents, no category scoping anywhere — verified by
-- grep before writing, not assumed from the roadmap status.
--
-- ---------------------------------------------------------------------------
-- Why this mirrors brands instead of inventing a shape
-- ---------------------------------------------------------------------------
-- Discretionary access control by BRAND already ships and is the pattern this
-- copies, deliberately and exactly:
--
--   * the document side is a single nullable FK — documents.brand_id;
--   * the user side is a SET carried in user_roles.scope_json, as
--     {"brand_ids":[...]}, read by getBrandScopeForUser, which returns null
--     to mean "unrestricted";
--   * the gate in canReadNormal ANDs that scope with every other one — it is
--     a narrowing filter, never a widening one.
--
-- Categories get precisely that shape: documents.category_id, a
-- {"category_ids":[...]} key in the SAME scope_json column, and
-- getCategoryScopeForUser with the SAME null-means-unrestricted contract.
--
-- ---------------------------------------------------------------------------
-- THE ONE REAL DESIGN CHOICE: one category per document, not many
-- ---------------------------------------------------------------------------
-- The roadmap says "based on category membership", which could be read as
-- many-to-many, so this is a judgement call and it is recorded here rather
-- than made silently.
--
-- A join table (document_category_documents) would let a document sit in
-- several security categories at once, and a scoped user would see it if ANY
-- of its categories intersected their scope. That is more expressive. It is
-- also a different shape from the one thing this feature was asked to mirror,
-- and the cost lands in the worst possible place: canReadNormal runs on every
-- single read surface in the product (detail, list, history, claims, assets,
-- annotations, insights, export …), and a set-intersection there means a
-- correlated subquery per document instead of an integer comparison.
--
-- Single-valued was chosen because:
--
--   1. It is the shape brand DAC already uses, so the two gates compose
--      identically and there is ONE access-control idiom to reason about
--      rather than two that look alike and behave differently.
--   2. "A document belongs to a category" satisfies "category membership".
--   3. A many-to-many version can be introduced later WITHOUT changing the
--      user side or the scope contract — the column becomes a join table and
--      getCategoryScopeForUser is untouched. Going the other way, narrowing
--      many-to-many down to one, would be a data migration with losses.
--
-- The narrowing this gives up is real and worth naming: a document that is
-- both "Pre-Launch" and "Restricted-Oncology" has to pick one, or the tenant
-- has to model the combination as its own category. If tenants actually hit
-- that, the join table is the upgrade path and it is not blocked by anything
-- here.
-- ---------------------------------------------------------------------------


CREATE TABLE IF NOT EXISTS document_categories (
  id         integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id  integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name       text    NOT NULL,
  created_at timestamptz NOT NULL DEFAULT NOW(),

  -- Per-tenant uniqueness on the NAME, because the name is what an admin
  -- picks from and what a security rule is discussed in ("who can see
  -- Pre-Launch?"). Two categories with the same name would make the access
  -- decision unreviewable by the person responsible for it.
  UNIQUE (tenant_id, name)
);

CREATE INDEX IF NOT EXISTS idx_document_categories_tenant
  ON document_categories(tenant_id, name);


ALTER TABLE documents
  -- Nullable, and NULL is the overwhelmingly common state: every document that
  -- exists today has no category and keeps none.
  --
  -- NULL means "in no category", and that is NOT the same as "visible to
  -- everyone". An unscoped user (no category_ids in any of their role
  -- assignments) sees it, because their scope is null and the gate does not
  -- run at all. A CATEGORY-SCOPED user does not — exactly as a brand-scoped
  -- user cannot read a document with no brand today. That is the correct
  -- direction for a security feature: an uncategorised document has not been
  -- cleared for a restricted user, and defaulting the other way would make
  -- every document created before an admin classified it silently visible to
  -- the very people the category exists to restrict.
  --
  -- NO ON DELETE CASCADE. Deleting a category must never delete documents.
  -- ON DELETE SET NULL is also wrong here and is the more tempting mistake: it
  -- would quietly move every document in a deleted category into the
  -- "uncategorised" bucket, which is a silent change to who can read them.
  -- A plain reference means Postgres REFUSES to delete a category that still
  -- has documents, and the admin has to reclassify them deliberately — the
  -- same protection briefs (076) gives its resulting_document_id.
  ADD COLUMN IF NOT EXISTS category_id integer REFERENCES document_categories(id);

-- Partial index: the scoped-read predicate only ever looks at rows that HAVE a
-- category, and those are the minority, so indexing the NULLs would be mostly
-- dead weight.
CREATE INDEX IF NOT EXISTS idx_documents_category
  ON documents(tenant_id, category_id)
  WHERE category_id IS NOT NULL;


-- ---------------------------------------------------------------------------
-- What is deliberately NOT here
-- ---------------------------------------------------------------------------
-- No `user_category_access` table, although the roadmap sketch allowed one.
-- Brand scope is NOT stored in a user_brand_access table — it lives in
-- user_roles.scope_json, attached to a ROLE ASSIGNMENT rather than to the user
-- directly, which is what lets one person be brand-scoped through one role and
-- unrestricted through another. Categories reuse that column and that
-- semantics. A parallel per-user table would have been a second, subtly
-- different answer to "how is a user scoped" sitting next to the first.
--
-- No `is_active` / archive flag on a category. A category with no documents
-- can be deleted outright; a category with documents cannot be deleted at all
-- (the FK above). There is no state in between that anyone asked for, and an
-- inactive-but-still-restricting category would be a confusing thing to own.
--
-- No seeded categories. Unlike content_taxonomy's industry-standard subtypes,
-- there is no standard list of security categories — they encode one tenant's
-- own confidentiality policy. Shipping examples would invite tenants to apply
-- a policy they had not thought about.
