-- ---------------------------------------------------------------------------
-- 110 — Binder auto-filing rules, binder templates, planned document slots
--
-- AUTO-FILING (Veeva "Auto-Filing Documents in Binders"). A section (a binder
-- node) may carry one filing rule: a document type (NULL = any) plus field
-- criteria, an allow-auto-filing switch and a propagate-to-subsections switch.
-- Refreshing auto-filing is ALWAYS user-triggered; it files matching documents
-- the triggering user can view (origin 'auto') and removes previously
-- auto-filed ones that no longer match. Manually filed members, version-bound
-- members and anything inside a locked binder are never touched.
--
-- criteria_json only ever holds keys the service whitelists (fields that exist
-- on documents); unknown keys are rejected before anything is stored.
--
-- TEMPLATES (Veeva "Managing Binder Templates"). A template is a reusable
-- structure: nested sections with names, numbers, positions, filing rules and
-- planned document slots, plus context defaults. Creating a binder from a
-- template copies the structure into real binders; the template is never
-- linked to the copy afterwards.
--
-- PLANNED DOCUMENTS. A planned slot is a placeholder row, NOT an empty
-- document: nothing is created in the document library until an author uses
-- the slot's Create action, and the new document then fills the slot as a
-- manual member. This avoids hundreds of empty regulated records.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS binder_filing_rules (
  id                       integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id                integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  binder_id                integer NOT NULL REFERENCES document_binders(id) ON DELETE CASCADE,
  allow_auto_filing        boolean NOT NULL DEFAULT true,
  document_type_id         integer REFERENCES content_taxonomy(id) ON DELETE SET NULL,
  criteria_json            jsonb   NOT NULL DEFAULT '{}'::jsonb,
  propagate_to_subsections boolean NOT NULL DEFAULT false,
  created_by               integer NOT NULL REFERENCES users(id),
  created_at               timestamptz NOT NULL DEFAULT NOW(),
  updated_by               integer REFERENCES users(id),
  updated_at               timestamptz NOT NULL DEFAULT NOW(),
  UNIQUE (binder_id)
);

CREATE INDEX IF NOT EXISTS idx_binder_filing_rules_tenant
  ON binder_filing_rules(tenant_id, binder_id);

ALTER TABLE document_binder_members
  ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'manual';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'document_binder_members_origin_check') THEN
    ALTER TABLE document_binder_members
      ADD CONSTRAINT document_binder_members_origin_check CHECK (origin IN ('manual', 'auto'));
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_document_binder_members_auto
  ON document_binder_members(binder_id)
  WHERE origin = 'auto';

ALTER TABLE document_binders ADD COLUMN IF NOT EXISTS last_auto_filed_at timestamptz;
ALTER TABLE document_binders ADD COLUMN IF NOT EXISTS last_auto_filed_by integer REFERENCES users(id);

CREATE TABLE IF NOT EXISTS binder_templates (
  id              integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  label           text    NOT NULL,
  name            text    NOT NULL,
  status          text    NOT NULL DEFAULT 'active',
  structure_json  jsonb   NOT NULL DEFAULT '{"sections": []}'::jsonb,
  brand_id        integer REFERENCES brands(id) ON DELETE SET NULL,
  molecule_id     integer REFERENCES molecules(id) ON DELETE SET NULL,
  therapy_area_id integer REFERENCES therapy_areas(id) ON DELETE SET NULL,
  target_country  text,
  created_by      integer NOT NULL REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT NOW(),
  updated_by      integer REFERENCES users(id),
  updated_at      timestamptz NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, name)
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'binder_templates_status_check') THEN
    ALTER TABLE binder_templates
      ADD CONSTRAINT binder_templates_status_check CHECK (status IN ('active', 'disabled'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'binder_templates_label_length') THEN
    ALTER TABLE binder_templates
      ADD CONSTRAINT binder_templates_label_length CHECK (char_length(label) BETWEEN 1 AND 100);
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS binder_planned_documents (
  id                    integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id             integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  binder_id             integer NOT NULL REFERENCES document_binders(id) ON DELETE CASCADE,
  title                 text    NOT NULL,
  object_type_id        integer REFERENCES object_types(id) ON DELETE SET NULL,
  document_type_id      integer REFERENCES content_taxonomy(id) ON DELETE SET NULL,
  position              integer NOT NULL DEFAULT 0,
  resulting_document_id integer REFERENCES documents(id) ON DELETE SET NULL,
  filled_by             integer REFERENCES users(id),
  filled_at             timestamptz,
  created_by            integer NOT NULL REFERENCES users(id),
  created_at            timestamptz NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_binder_planned_documents_binder
  ON binder_planned_documents(tenant_id, binder_id);

-- The auto-filing refresh runs through the asynchronous bulk-job runner
-- (migration 106), as a whole-binder job with no up-front document list.
ALTER TABLE bulk_jobs DROP CONSTRAINT IF EXISTS bulk_jobs_action_check;
ALTER TABLE bulk_jobs
  ADD CONSTRAINT bulk_jobs_action_check
  CHECK (action IN ('transition', 'update', 'archive', 'binder_add', 'legal_hold',
                    'reassign', 'export', 'upload', 'cart_add', 'binder_autofile'));
