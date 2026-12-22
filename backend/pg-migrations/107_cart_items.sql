-- ---------------------------------------------------------------------------
-- 107 — Personal document cart (Veeva "Using Cart" parity)
--
-- A cart is a private, persistent, ad-hoc set of documents belonging to ONE
-- user: nobody else can see it, it survives sign-out, and it grants nothing.
-- Membership is re-checked against the document read rules every time the
-- cart is read, and rows for documents the owner can no longer see (access
-- removed, or the document archived) are dropped at that moment.
--
-- It is not Favorites and not a binder: a binder is shared filing visible to
-- everyone who can read it; a cart is one person's working set for bulk
-- actions and downloads.
--
-- Capacity (1,000 documents per user) is enforced by the service, matching
-- the bulk-action ceiling.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS cart_items (
  id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    integer NOT NULL REFERENCES tenants(id)   ON DELETE CASCADE,
  user_id      integer NOT NULL REFERENCES users(id)     ON DELETE CASCADE,
  document_id  integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  added_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, document_id)
);

CREATE INDEX IF NOT EXISTS idx_cart_items_owner
  ON cart_items (tenant_id, user_id, added_at DESC);
