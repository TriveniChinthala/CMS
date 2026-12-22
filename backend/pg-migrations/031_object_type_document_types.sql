-- CMS-210: which Document Types (content_taxonomy) an admin may pick for a
-- given Content Type (object_types) on the New Document form. Replaces the
-- old binary content_type_flag match, which silently allowed every Document
-- Type through for any Content Type an admin hadn't classified.
CREATE TABLE IF NOT EXISTS object_type_document_types (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id integer NOT NULL REFERENCES tenants(id),
  object_type_id integer NOT NULL REFERENCES object_types(id) ON DELETE CASCADE,
  document_type_id integer NOT NULL REFERENCES content_taxonomy(id) ON DELETE CASCADE,
  created_at text NOT NULL DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE (tenant_id, object_type_id, document_type_id)
);

CREATE INDEX IF NOT EXISTS idx_object_type_document_types_object
  ON object_type_document_types (object_type_id, tenant_id);

CREATE INDEX IF NOT EXISTS idx_object_type_document_types_document
  ON object_type_document_types (document_type_id, tenant_id);

-- Seed rows that reproduce today's flag-derived behaviour, so nothing
-- regresses on deploy: a Content Type with a classified flag only links to
-- Document Types sharing that flag (falling back to 'promotional' when a
-- Document Type has no flag, matching routes/documents.ts's derivation).
INSERT INTO object_type_document_types (tenant_id, object_type_id, document_type_id)
SELECT ot.tenant_id, ot.id, ct.id
FROM object_types ot
JOIN content_taxonomy ct ON ct.tenant_id = ot.tenant_id
WHERE ot.content_type_flag IS NOT NULL
  AND COALESCE(ct.content_type_flag, 'promotional') = ot.content_type_flag
ON CONFLICT DO NOTHING;

-- A Content Type with no flag set was previously unrestricted (matched
-- everything) — carry that forward so unclassified types don't go blank.
INSERT INTO object_type_document_types (tenant_id, object_type_id, document_type_id)
SELECT ot.tenant_id, ot.id, ct.id
FROM object_types ot
JOIN content_taxonomy ct ON ct.tenant_id = ot.tenant_id
WHERE ot.content_type_flag IS NULL
ON CONFLICT DO NOTHING;
