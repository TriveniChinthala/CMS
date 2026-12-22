-- Annotations v2 — reply threads on annotations.
-- Replies are review-collaboration discussion: they hang off an annotation and
-- cascade away with it. Tenant-scoped.
CREATE TABLE IF NOT EXISTS annotation_replies (
  id            integer     GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     integer     NOT NULL REFERENCES tenants(id),
  annotation_id integer     NOT NULL REFERENCES annotations(id) ON DELETE CASCADE,
  author_id     integer     NOT NULL REFERENCES users(id),
  body          text        NOT NULL CHECK (length(body) > 0),
  created_at    timestamptz DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_annotation_replies_annotation ON annotation_replies(annotation_id);
CREATE INDEX IF NOT EXISTS idx_annotation_replies_tenant     ON annotation_replies(tenant_id);
