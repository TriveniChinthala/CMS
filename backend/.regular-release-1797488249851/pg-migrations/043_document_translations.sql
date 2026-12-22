-- Translation Management: tracks a source document's translated versions
-- across target languages/countries, each with its own review cycle,
-- translator, and (once created) its own document.
--
-- Deliberately separate from `document_references` (which already models
-- generic "doc A relates to doc B" edges, including a `reference_type =
-- 'localization'` used by services/aiLocalization.ts): this table carries
-- translation-specific workflow state (status, translator, claims mapping,
-- regulatory diff, requires_update) that document_references has no room
-- for. When a translation's document is created, a document_references row
-- (reference_type = 'localization') is ALSO written, on purpose, so a
-- translated document participates in "Where Used" the same way an
-- AI-localized one already does — the two mechanisms describe the same
-- real-world relationship at different levels of detail, not competing ones.
--
-- target_country_code intentionally follows documents.target_country's real
-- convention (2-letter ISO codes, e.g. "VN") rather than the 3-letter codes
-- a first draft of this spec used — checked against real data before writing
-- this, not assumed.
CREATE TABLE IF NOT EXISTS document_translations (
  id                             integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id                      integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  source_document_id             integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  translated_document_id         integer REFERENCES documents(id) ON DELETE SET NULL,
  target_language_code           text NOT NULL,
  target_language_label          text NOT NULL,
  target_country_code            text NOT NULL,
  translation_status             text NOT NULL DEFAULT 'pending'
                                  CHECK (translation_status IN (
                                    'pending', 'assigned', 'in_translation', 'submitted',
                                    'under_review', 'approved', 'source_updated'
                                  )),
  translator_name                text,
  translator_email               text,
  reviewer_name                  text,
  assigned_at                    timestamptz,
  submitted_at                   timestamptz,
  reviewed_at                    timestamptz,
  completed_at                   timestamptz,
  source_version_at_translation  integer NOT NULL DEFAULT 1,
  requires_update                boolean NOT NULL DEFAULT false,
  update_reason                  text,
  claims_mapping                 jsonb NOT NULL DEFAULT '[]',
  regulatory_differences         jsonb NOT NULL DEFAULT '[]',
  created_by                     integer REFERENCES users(id),
  created_at                     timestamptz NOT NULL DEFAULT now(),
  updated_at                     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_document_id, target_language_code)
);
CREATE INDEX IF NOT EXISTS idx_doc_trans_source ON document_translations(source_document_id);
CREATE INDEX IF NOT EXISTS idx_doc_trans_translated ON document_translations(translated_document_id);
CREATE INDEX IF NOT EXISTS idx_doc_trans_tenant ON document_translations(tenant_id);

CREATE TABLE IF NOT EXISTS translation_comments (
  id             integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  translation_id integer NOT NULL REFERENCES document_translations(id) ON DELETE CASCADE,
  user_id        integer NOT NULL REFERENCES users(id),
  comment_text   text NOT NULL,
  comment_type   text NOT NULL DEFAULT 'general',
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_translation_comments_translation ON translation_comments(translation_id);
