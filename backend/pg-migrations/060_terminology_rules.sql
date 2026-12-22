-- ---------------------------------------------------------------------------
-- 060 — Terminology Rules (AI Feature 1: Allowed / Prohibited Terms)
--
-- RECONCILIATION, NOT A THIRD SYSTEM.
--
-- Two overlapping "manage word lists" mechanisms already exist in this
-- codebase. `terminology_rules` is a genuine superset of both (per-brand /
-- per-country / per-language scoping, severity, category, preferred
-- alternative, audit fields), so the risk here is not missing capability —
-- it is ending up with three disconnected places an admin has to keep in
-- sync. This migration is explicit about how the three relate:
--
--   1. `compliance_screening_terms` (migration 040) — a flat per-tenant list
--      of flagged words (id, tenant_id, term). It is read live by
--      services/complianceScreen.ts, which backs the MCP
--      check_claim_compliance tool, the AI content generator, localization,
--      repurposing and brand-voice scoring. It is LEFT COMPLETELY ALONE:
--      same table, same service, same admin route
--      (/api/admin/compliance-terms), same enforcement role. It is NOT
--      migrated-and-deleted, and terminology_rules does NOT take it over.
--
--      What this migration does do is a ONE-TIME CARRY-FORWARD: every row in
--      compliance_screening_terms that is not already covered by a seeded
--      terminology rule is copied in as term_type='prohibited',
--      category='compliance_screening', tenant-wide scope. Without this, an
--      admin who has spent time curating that list would find the new, richer
--      scan in Feature 2 silently ignoring every word they added. The copy is
--      a snapshot, not a sync — the two lists diverge from here, which is
--      correct, because they answer different questions ("is this claim text
--      screenable?" vs "does this document's copy violate a scoped
--      terminology rule?").
--
--   2. `brand_voice_guidelines.preferred_terms` / `.prohibited_terms`
--      (migration 035, JSONB arrays per brand) — per-brand vocabulary used to
--      GUIDE AI content generation (briefGenerator, brandVoiceScoring,
--      aiContentGenerator). These are NOT copied here. They are per-brand
--      free-text arrays with no severity, no reason and no alternative, and
--      copying them would duplicate live data that brand managers edit on the
--      Brand Guidelines screen. Instead, Feature 2's scan LOADS THEM AT SCAN
--      TIME alongside terminology_rules and merges the two (see
--      services/terminologyRules.ts loadEffectiveTerminology), so the new scan
--      can never contradict an already-established brand voice preference.
--      A brand-voice term produces a finding with a synthetic rule id of null
--      and severity 'warning' (prohibited) / 'info' (preferred).
--
-- COUNTRY CODES: this codebase stores ALPHA-2 ('IN', 'US', 'UK') — see
-- countries_in_scope, regulatory_rules and migration 056's note. The feature
-- spec writes the India-scoped seed as "IND"; it is seeded as 'IN' here so it
-- lands in the same bucket as everything else. Read-time matching goes through
-- normalizeCountry() (services/analytics/risk-scorer.ts), so either spelling
-- entered by an admin still matches.
--
-- created_by is NULLABLE here, deviating from the spec's `INT NOT NULL`:
-- these seeded rows have no human author, and a tenant may legitimately have
-- no users at seed time. NULL means "system-seeded default".
--
-- The seed list below is BASELINE CONFIGURABLE DEMO/PRODUCT DATA for a
-- compliance checklist — not legal advice. An administrator should review
-- every term, its reason and its severity against the regulations in force in
-- their own markets. It is editable from Admin -> Terminology precisely so it
-- can be kept current without a deploy.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS terminology_rules (
  id                    integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id             integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  term                  text NOT NULL,
  -- prohibited : must never appear.
  -- deprecated : still appears in older copy; should be replaced. Scanned
  --              exactly like prohibited but at the rule's own severity.
  -- preferred  : `term` is the NON-preferred form; preferred_alternative is
  --              what should be used instead (matches the spec's seed shape,
  --              e.g. term='side effect', alternative='adverse reaction').
  -- allowed    : explicitly approved vocabulary. Never flagged; fed to the
  --              spelling/grammar agent as "this is not a spelling error".
  term_type             text NOT NULL CHECK (term_type IN ('prohibited', 'preferred', 'allowed', 'deprecated')),
  preferred_alternative text,
  category              text,
  scope_brand_id        integer REFERENCES brands(id) ON DELETE CASCADE,
  scope_country_code    text,
  scope_language        text DEFAULT 'en',
  reason                text,
  severity              text NOT NULL DEFAULT 'error' CHECK (severity IN ('error', 'warning', 'info')),
  is_active             boolean NOT NULL DEFAULT true,
  created_by            integer REFERENCES users(id) ON DELETE SET NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_term_rules_tenant ON terminology_rules(tenant_id);
CREATE INDEX IF NOT EXISTS idx_term_rules_type   ON terminology_rules(term_type);
CREATE INDEX IF NOT EXISTS idx_term_rules_brand  ON terminology_rules(scope_brand_id);
-- Duplicate detection is "same term in the same scope", where any scope column
-- may be NULL. A UNIQUE constraint over nullable columns does not express that
-- (NULLs are distinct), so uniqueness is enforced in
-- services/terminologyRules.ts and this index just makes that lookup cheap.
CREATE INDEX IF NOT EXISTS idx_term_rules_dupe
  ON terminology_rules(tenant_id, lower(term), term_type);

CREATE TABLE IF NOT EXISTS term_scan_results (
  id              integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  document_id     integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  rule_id         integer NOT NULL REFERENCES terminology_rules(id) ON DELETE CASCADE,
  found_text      text NOT NULL,
  context_snippet text,
  location        text,
  status          text NOT NULL DEFAULT 'flagged'
                  CHECK (status IN ('flagged', 'resolved', 'ignored', 'false_positive')),
  resolved_by     integer REFERENCES users(id) ON DELETE SET NULL,
  resolved_at     timestamptz,
  resolution_note text,
  scan_run_id     text,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_term_scan_doc ON term_scan_results(document_id);
CREATE INDEX IF NOT EXISTS idx_term_scan_run ON term_scan_results(tenant_id, scan_run_id);

-- ---------------------------------------------------------------------------
-- Seed: universal default terminology rules, per tenant.
-- ---------------------------------------------------------------------------
INSERT INTO terminology_rules
  (tenant_id, term, term_type, preferred_alternative, category, reason, severity)
SELECT t.id, d.term, d.term_type, d.alt, d.category, d.reason, d.severity
FROM tenants t
CROSS JOIN (VALUES
  ('cure',            'prohibited', NULL,                        'promotional', '''Cure'' implies guaranteed outcome — use ''treat'' or ''manage''', 'error'),
  ('miracle',         'prohibited', NULL,                        'promotional', 'Unsubstantiable superlative', 'error'),
  ('breakthrough',    'prohibited', NULL,                        'promotional', 'Superlative without substantiation — use ''novel'' or ''innovative''', 'warning'),
  ('safe',            'prohibited', 'well-tolerated',            'safety',      '''Safe'' implies no risk — use ''well-tolerated'' or ''favorable safety profile''', 'error'),
  ('no side effects', 'prohibited', 'generally well-tolerated',  'safety',      'No drug has zero side effects', 'error'),
  ('best',            'prohibited', NULL,                        'promotional', 'Superlative requires head-to-head superiority data', 'error'),
  ('most effective',  'prohibited', NULL,                        'promotional', 'Superlative — use ''demonstrated efficacy'' with data', 'error'),
  ('guaranteed',      'prohibited', NULL,                        'promotional', 'No treatment outcome can be guaranteed', 'error'),
  ('risk-free',       'prohibited', NULL,                        'safety',      'All medications carry risk', 'error'),
  ('first-line',      'prohibited', NULL,                        'claim',       'Only if explicitly in approved labeling — verify before use', 'warning'),
  ('superior',        'prohibited', NULL,                        'claim',       'Requires head-to-head clinical trial data — comparative claim', 'warning'),
  ('proven',          'prohibited', 'demonstrated',              'promotional', '''Proven'' is absolute — use ''demonstrated in clinical trials''', 'warning'),
  ('100%',            'prohibited', NULL,                        'claim',       'No treatment is 100% effective/safe', 'error'),
  ('drug',            'prohibited', 'medicine',                  'medical',     'Patient-facing: ''drug'' has negative connotation — use ''medicine'' or ''medication''', 'info'),
  ('side effect',     'preferred',  'adverse reaction',          'medical',     'Regulatory-approved term is ''adverse reaction''', 'info'),
  ('heart attack',    'preferred',  'myocardial infarction',     'medical',     'Use medical term in HCP materials', 'info'),
  ('blood thinner',   'preferred',  'anticoagulant',             'medical',     'Use precise pharmacological term', 'info'),
  ('sugar',           'preferred',  'glucose',                   'medical',     'Clinical precision — ''blood sugar'' → ''blood glucose''', 'info')
) AS d(term, term_type, alt, category, reason, severity)
WHERE NOT EXISTS (
  SELECT 1 FROM terminology_rules r
   WHERE r.tenant_id = t.id AND lower(r.term) = lower(d.term) AND r.term_type = d.term_type
     AND r.scope_brand_id IS NULL AND r.scope_country_code IS NULL
);

-- ---------------------------------------------------------------------------
-- Seed: competitor brand names, scoped to the first brand found per tenant.
-- (A tenant with no brands gets them tenant-wide, which is the safer default.)
-- ---------------------------------------------------------------------------
INSERT INTO terminology_rules
  (tenant_id, term, term_type, category, scope_brand_id, reason, severity)
SELECT t.id, d.term, 'prohibited', 'competitor',
       (SELECT b.id FROM brands b WHERE b.tenant_id = t.id ORDER BY b.id LIMIT 1),
       'Competitor brand name — never mention in promotional materials', 'error'
FROM tenants t
CROSS JOIN (VALUES ('Jardiance'), ('Farxiga'), ('Invokana')) AS d(term)
WHERE NOT EXISTS (
  SELECT 1 FROM terminology_rules r
   WHERE r.tenant_id = t.id AND lower(r.term) = lower(d.term) AND r.term_type = 'prohibited'
);

-- ---------------------------------------------------------------------------
-- Seed: country-specific rule. Alpha-3 'IND', matching the codebase's
-- write-side convention (frontend/src/lib/iso-countries.ts's toAlpha3()).
-- ---------------------------------------------------------------------------
INSERT INTO terminology_rules
  (tenant_id, term, term_type, preferred_alternative, category, scope_country_code, reason, severity)
SELECT t.id, 'tablet', 'preferred', 'film-coated tablet', 'medical', 'IND',
       'Indian labeling requires specific dosage form', 'warning'
FROM tenants t
WHERE NOT EXISTS (
  SELECT 1 FROM terminology_rules r
   WHERE r.tenant_id = t.id AND lower(r.term) = 'tablet' AND r.term_type = 'preferred'
);

-- ---------------------------------------------------------------------------
-- ONE-TIME CARRY-FORWARD from compliance_screening_terms (see header).
-- `compliance_screening_terms` itself is untouched and keeps running.
-- ---------------------------------------------------------------------------
INSERT INTO terminology_rules
  (tenant_id, term, term_type, category, reason, severity)
SELECT cst.tenant_id, cst.term, 'prohibited', 'compliance_screening',
       'Carried forward from this tenant''s compliance screening term list (Admin → Compliance Terms). That list is still the live real-time screening gate; this copy makes the same word visible to the AI pre-review terminology scan.',
       'error'
FROM compliance_screening_terms cst
WHERE NOT EXISTS (
  SELECT 1 FROM terminology_rules r
   WHERE r.tenant_id = cst.tenant_id
     AND lower(r.term) = lower(cst.term)
     AND r.term_type IN ('prohibited', 'deprecated')
);
