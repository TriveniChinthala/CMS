-- ---------------------------------------------------------------------------
-- 105 — Configurable retention policies (F16) + data classification (F17)
--
-- ===========================================================================
-- RETENTION NEVER DELETES ANYTHING
-- ===========================================================================
-- retention_action is stored, and the scheduled sweep reads it, but no value of
-- it destroys a record. 'archive' is a no-op on already-archived material,
-- 'review' queues the document for a human, and 'flag_for_deletion' FLAGS it —
-- it does not delete. In a GxP system the decision to destroy a record that an
-- inspector may ask for is a human one taken with a name against it; an
-- automated job that quietly removed approved promotional material past an
-- arbitrary date would be a compliance incident waiting to happen, not a
-- feature. The sweep's job is to tell somebody, not to act.
--
-- LEGAL HOLD ALWAYS WINS. The sweep excludes anything covered by an active hold
-- before it considers retention at all, so a held document is never flagged
-- however long its retention period has run. That precedence is not
-- configurable.
--
-- ===========================================================================
-- COUNTRY CODES ARE TWO LETTERS
-- ===========================================================================
-- Checked against the live data before these seeds were written: this schema
-- uses 2-letter ISO codes (documents.target_country holds VN, MM, IN, NP;
-- document_translations.target_country_code holds KH, MM, NP, VN). The original
-- draft for this feature assumed 3-letter codes (USA/DEU/IND), which would have
-- matched nothing.
--
-- ===========================================================================
-- CLASSIFICATION IS SUGGESTED, NEVER SET SILENTLY
-- ===========================================================================
-- documents.classification defaults to 'internal' — the same value every
-- existing row gets, so nothing is reclassified by this migration running.
-- services/retention.ts suggests a classification from the document's real
-- attributes, and an author or admin applies it. A promotional piece silently
-- marked 'public' by a heuristic is a disclosure risk; a suggestion the author
-- accepted is a decision.
-- ---------------------------------------------------------------------------

CREATE TABLE retention_policies (
  id                    integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id             integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name                  text    NOT NULL,
  description           text,
  scope_type            text    NOT NULL DEFAULT 'global',
  -- NOT NULL with an empty-string default, deliberately: Postgres treats NULLs
  -- as DISTINCT in a unique constraint, so a nullable scope_value would let the
  -- global policy be inserted twice and would make the ON CONFLICT clause below
  -- silently fail to dedupe on a re-run.
  scope_value           text    NOT NULL DEFAULT '',
  retention_period_days integer NOT NULL,
  retention_action      text    NOT NULL DEFAULT 'archive',
  applies_to            text    NOT NULL DEFAULT 'documents',
  is_active             boolean NOT NULL DEFAULT true,
  regulation_reference  text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, scope_type, scope_value, applies_to)
);

CREATE INDEX IF NOT EXISTS idx_retention_policies_tenant
  ON retention_policies (tenant_id, is_active, scope_type);

ALTER TABLE documents ADD COLUMN IF NOT EXISTS classification text NOT NULL DEFAULT 'internal';

-- A check constraint rather than a comment: classification is read by access
-- decisions and by the retention dashboard, and a typo'd value would silently
-- fall out of every filter. Added guardedly so the migration is re-runnable.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'documents_classification_check'
  ) THEN
    ALTER TABLE documents
      ADD CONSTRAINT documents_classification_check
      CHECK (classification IN ('public', 'internal', 'confidential', 'highly_confidential'));
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_documents_classification
  ON documents (tenant_id, classification);

-- Retention review queue. Separate from `documents` so a flag can be raised,
-- acknowledged and cleared without touching the document row — and so the
-- history of what was flagged and what a human decided survives.
CREATE TABLE retention_review_items (
  id             integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  document_id    integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  policy_id      integer REFERENCES retention_policies(id) ON DELETE SET NULL,
  retention_ends_at timestamptz,
  suggested_action  text NOT NULL,
  status         text NOT NULL DEFAULT 'open',
  resolution     text,
  resolved_by    integer REFERENCES users(id),
  resolved_at    timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, document_id, policy_id)
);

CREATE INDEX IF NOT EXISTS idx_retention_review_open
  ON retention_review_items (tenant_id, status, created_at DESC);

-- Seeds for every existing tenant. The global default is six years, which is the
-- period this codebase's own approval-code and re-review machinery is built
-- around; the country rows are examples using this system's REAL 2-letter codes,
-- and an administrator is expected to replace them with their own counsel's
-- advice. regulation_reference is descriptive text, not a legal citation this
-- migration is asserting to be correct.
INSERT INTO retention_policies
  (tenant_id, name, description, scope_type, scope_value, retention_period_days,
   retention_action, applies_to, regulation_reference)
SELECT t.id, p.name, p.description, p.scope_type, p.scope_value, p.retention_period_days,
       p.retention_action, p.applies_to, p.regulation_reference
  FROM tenants t
 CROSS JOIN (VALUES
    ('Global default',
     'Applies to any approved material with no more specific policy. Six years from approval.',
     'global', '', 2192, 'archive', 'documents',
     'Tenant default — replace with the retention period your own regulatory counsel requires.'),
    ('India',
     'Material approved for the Indian market.',
     'country', 'IN', 2192, 'review', 'documents',
     'Example country policy — confirm against local requirements before relying on it.'),
    ('Vietnam',
     'Material approved for the Vietnamese market.',
     'country', 'VN', 1826, 'review', 'documents',
     'Example country policy — confirm against local requirements before relying on it.')
 ) AS p(name, description, scope_type, scope_value, retention_period_days,
        retention_action, applies_to, regulation_reference)
 ON CONFLICT (tenant_id, scope_type, scope_value, applies_to) DO NOTHING;
