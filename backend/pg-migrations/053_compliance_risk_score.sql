-- ---------------------------------------------------------------------------
-- 053 — Compliance Risk Score (Innovation Feature 1)
--
-- Every document carries an auto-computed 0-100 risk score predicting how
-- likely it is to hit compliance problems during MLR review. The score is a
-- weighted average of 8 factors; the per-factor detail is kept alongside it in
-- `compliance_risk_breakdown` so the UI can explain WHY a document scored what
-- it did (an unexplained number is not actionable for a reviewer).
--
-- The score is DENORMALISED onto documents rather than computed on read: the
-- 8 factors span claims, transitions, MLR results, brand age and author
-- history, so recomputing per row would make the documents list unusable.
-- Recompute is trigger-driven (creation / claims change / metadata change /
-- fair-balance / manual) — see services/analytics/risk-scorer.ts.
--
-- Weights are tenant-configurable (risk_score_config) because "how much does
-- country tier matter vs claim density" is a business judgement each tenant's
-- compliance team owns, not a constant.
-- ---------------------------------------------------------------------------

ALTER TABLE documents ADD COLUMN IF NOT EXISTS compliance_risk_score       integer;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS compliance_risk_breakdown   jsonb DEFAULT '{}'::jsonb;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS compliance_risk_computed_at timestamptz;

-- The documents list filters/sorts by risk band; this covers that access path.
CREATE INDEX IF NOT EXISTS idx_documents_risk_score
  ON documents(tenant_id, compliance_risk_score);

CREATE TABLE IF NOT EXISTS risk_score_config (
  id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  factor_name  text    NOT NULL,
  factor_code  text    NOT NULL,
  weight       real    NOT NULL DEFAULT 1.0,
  description  text,
  is_active    boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, factor_code)
);

CREATE INDEX IF NOT EXISTS idx_risk_score_config_tenant ON risk_score_config(tenant_id);

-- Seed the 8 factors with their default weights for every tenant that exists
-- now. Tenants created later are covered by ensureRiskScoreConfig(), called at
-- boot from index.ts — the same pattern ensureRenditionProfiles() uses for DAM.
INSERT INTO risk_score_config (tenant_id, factor_name, factor_code, weight, description)
SELECT t.id, f.name, f.code, f.weight, f.description
FROM tenants t
CROSS JOIN (VALUES
  ('Claims Density',            'claims_density',      15.0, 'How many claims the document carries, and whether any are comparative. More claims (and any head-to-head comparison) means more substantiation to verify.'),
  ('Content Type Risk',         'content_type',        10.0, 'Inherent regulatory exposure of the material type. A journal advertisement is scrutinised far more closely than an internal training deck.'),
  ('Country Regulatory Tier',   'country_tier',        15.0, 'Strictness of the target market''s promotional-advertising regime. Multi-country documents take the strictest market''s tier.'),
  ('Safety Content Ratio',      'safety_ratio',        20.0, 'Proportion of safety claims to efficacy claims on the document — the fair-balance proxy. Efficacy claims with little paired safety content are the highest-risk configuration.'),
  ('Historical Rejection Rate', 'historical_rejection', 15.0, 'Share of previously completed documents for the same brand + content type that were sent back at least once during review.'),
  ('New vs Existing Product',   'product_age',         10.0, 'Age of the brand/molecule. Newly launched products have less settled labelling and attract more reviewer challenge.'),
  ('Author Experience',         'author_experience',    5.0, 'How many documents this author has taken to approval in the last 12 months.'),
  ('MLR Checklist Failures',    'mlr_failures',        10.0, 'Count of failed items on the document''s existing MLR checklist results.')
) AS f(name, code, weight, description)
ON CONFLICT (tenant_id, factor_code) DO NOTHING;
