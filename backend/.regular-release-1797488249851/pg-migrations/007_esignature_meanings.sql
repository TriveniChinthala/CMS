-- Configurable e-signature meanings.
-- Intents (approve/reject/acknowledge) remain FIXED workflow semantics — only
-- their display labels are configurable (intent_labels). Meaning statements
-- become tenant-managed rows (esignature_meanings) and stages can declare
-- which meanings appear when signing into them (stage_esignature_meanings).

CREATE TABLE IF NOT EXISTS esignature_meanings (
  id             integer     GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      integer     NOT NULL REFERENCES tenants(id),
  slug           text        NOT NULL CHECK (length(slug) > 0),
  label          text        NOT NULL CHECK (length(label) > 0),
  statement_text text        NOT NULL CHECK (length(statement_text) > 0),
  sort_order     integer     NOT NULL DEFAULT 0,
  active         integer     NOT NULL DEFAULT 1,
  created_at     timestamptz DEFAULT now(),
  UNIQUE (tenant_id, slug)
);
CREATE INDEX IF NOT EXISTS idx_esignature_meanings_tenant ON esignature_meanings(tenant_id);

CREATE TABLE IF NOT EXISTS stage_esignature_meanings (
  id         integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id  integer NOT NULL REFERENCES tenants(id),
  stage_id   integer NOT NULL REFERENCES stages(id)               ON DELETE CASCADE,
  meaning_id integer NOT NULL REFERENCES esignature_meanings(id)  ON DELETE CASCADE,
  sort_order integer NOT NULL DEFAULT 0,
  UNIQUE (stage_id, meaning_id)
);
CREATE INDEX IF NOT EXISTS idx_stage_esig_meanings_stage  ON stage_esignature_meanings(stage_id);
CREATE INDEX IF NOT EXISTS idx_stage_esig_meanings_tenant ON stage_esignature_meanings(tenant_id);

CREATE TABLE IF NOT EXISTS intent_labels (
  id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     integer NOT NULL REFERENCES tenants(id),
  intent_key    text    NOT NULL CHECK (intent_key IN ('approve','reject','acknowledge')),
  display_label text    NOT NULL CHECK (length(display_label) > 0),
  UNIQUE (tenant_id, intent_key)
);
CREATE INDEX IF NOT EXISTS idx_intent_labels_tenant ON intent_labels(tenant_id);

-- Seed default meanings for every existing tenant (idempotent via ON CONFLICT).
INSERT INTO esignature_meanings (tenant_id, slug, label, statement_text, sort_order)
SELECT t.id, 'medical_approval', 'Medical Approval',
       'I have reviewed and approve this content for medical accuracy', 1
FROM tenants t
ON CONFLICT (tenant_id, slug) DO NOTHING;

INSERT INTO esignature_meanings (tenant_id, slug, label, statement_text, sort_order)
SELECT t.id, 'legal_approval', 'Legal Approval',
       'I have reviewed and approve for legal compliance', 2
FROM tenants t
ON CONFLICT (tenant_id, slug) DO NOTHING;

INSERT INTO esignature_meanings (tenant_id, slug, label, statement_text, sort_order)
SELECT t.id, 'regulatory_approval', 'Regulatory Approval',
       'I have reviewed and approve for regulatory compliance', 3
FROM tenants t
ON CONFLICT (tenant_id, slug) DO NOTHING;

INSERT INTO esignature_meanings (tenant_id, slug, label, statement_text, sort_order)
SELECT t.id, 'general', 'General Approval',
       'I approve this transition', 4
FROM tenants t
ON CONFLICT (tenant_id, slug) DO NOTHING;

INSERT INTO intent_labels (tenant_id, intent_key, display_label)
SELECT t.id, 'approve', 'Approve' FROM tenants t
ON CONFLICT (tenant_id, intent_key) DO NOTHING;

INSERT INTO intent_labels (tenant_id, intent_key, display_label)
SELECT t.id, 'reject', 'Reject' FROM tenants t
ON CONFLICT (tenant_id, intent_key) DO NOTHING;

INSERT INTO intent_labels (tenant_id, intent_key, display_label)
SELECT t.id, 'acknowledge', 'Acknowledge' FROM tenants t
ON CONFLICT (tenant_id, intent_key) DO NOTHING;
