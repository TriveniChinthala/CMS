-- Migration 168: email layouts — the Standard Template Library's visual email builder
-- (docs/approved-email-builder-and-mlr-plan.md, Phases 2-3).
--
-- An email layout is a block design (rows -> columns -> blocks, stored as JSON) that the server compiles into
-- email-safe table HTML (services/emailDesign/). It lives beside the zone-based design_templates but in its own
-- tables: zones are absolutely positioned print rectangles, an email is a flowed 600 px stack, and the two models
-- must not be mixed (see services/emailBuilder.ts's header).
--
-- Versioning: a layout has at most one open draft version (the highest version number, status 'draft'), which
-- autosave updates (revision guards against two tabs). Publishing compiles and freezes that version — a published
-- version is never changed again — and the next edit clones it into a new draft. CRM email templates will copy a
-- published version into their draft (Phase 4), so later library edits never change a template in review.

CREATE TABLE IF NOT EXISTS email_layouts (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  -- NULL = usable with every brand.
  brand_id INTEGER REFERENCES brands(id) ON DELETE SET NULL,
  language TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'retired')),
  current_version_id INTEGER,
  created_by INTEGER,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS email_layout_versions (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  layout_id INTEGER NOT NULL REFERENCES email_layouts(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'retired')),
  design_json TEXT NOT NULL,
  -- Filled when the version is published: the exact compiled artefact, frozen.
  compiled_html TEXT,
  compiled_text TEXT,
  compiler_version TEXT,
  content_hash TEXT,
  -- Autosave concurrency: a save carries the revision it was based on; a stale save is refused (409).
  revision INTEGER NOT NULL DEFAULT 0,
  published_by INTEGER,
  published_at timestamptz,
  created_by INTEGER,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, layout_id, version)
);
CREATE INDEX IF NOT EXISTS idx_email_layout_versions_layout ON email_layout_versions(tenant_id, layout_id);
