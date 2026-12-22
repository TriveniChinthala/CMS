-- Phase 4 — visual template editor (Fabric.js canvas on the frontend) + PDF
-- generation. One row per saved template; canvas_json is the frontend's
-- fabric.Canvas#toJSON() output, rendered server-side into a PDF by
-- translating its objects into pdfmake absolute-positioned content (see
-- services/contentTemplates.ts) — reusing pdfmake rather than adding a new
-- PDF-generation library, since pdfmake is already this codebase's
-- established "generate a PDF from structured data" tool (services/adoptionPdf.ts).
CREATE TABLE IF NOT EXISTS content_templates (
  id             integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  brand_id       integer REFERENCES brands(id) ON DELETE SET NULL,
  name           text NOT NULL,
  canvas_width   integer NOT NULL DEFAULT 800,
  canvas_height  integer NOT NULL DEFAULT 1035,
  canvas_json    jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by     integer REFERENCES users(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz
);

CREATE INDEX IF NOT EXISTS idx_content_templates_tenant ON content_templates (tenant_id, updated_at DESC);
