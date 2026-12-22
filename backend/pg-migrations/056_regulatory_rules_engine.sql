-- ---------------------------------------------------------------------------
-- 056 — Country Regulatory Rules Engine (Innovation Feature 4)
--
-- RECONCILIATION, NOT A REBUILD.
--
-- `regulatory_rules` already exists (migration 035) with seven columns —
-- id, tenant_id, country_code, rule_key, rule_text, severity, created_at — and
-- nine seeded rows, and is read live by five features today: the MCP
-- get_regulatory_rules and check_claim_compliance tools, the AI content
-- generator, AI localization, AI repurposing, and brand-voice scoring. Every
-- one of them does `SELECT rule_key, rule_text, severity ... WHERE
-- country_code = ?`.
--
-- So this migration ADDS columns with ALTER TABLE ... ADD COLUMN IF NOT EXISTS
-- rather than creating a table that would silently no-op against the existing
-- one. Existing rows and existing call sites are untouched:
--
--   * `severity` KEEPS its must / should / info vocabulary and its CHECK
--     constraint. The feature spec's required / recommended / informational
--     names map onto those one-to-one and are presented at the API/UI layer
--     (see services/compliance/regulatory-engine.ts SEVERITY_LABELS). Widening
--     the CHECK would have meant rewriting nine live rows and five consumers
--     for a pure renaming.
--
--   * `rule_text` stays NOT NULL and is populated from the new
--     `rule_description` for every seeded rule, so the five existing readers
--     keep getting usable prose.
--
--   * `rule_key` stays the slug those readers use, and is set to the
--     lower-cased `rule_code` for the new rules, satisfying both the existing
--     `^[a-z][a-z0-9_]{1,63}$` validator in services/regulatoryRules.ts and
--     the existing UNIQUE (tenant_id, country_code, rule_key).
--
--   * `country_code` is seeded here in ALPHA-2 ('IN', 'US', 'UK') to match the
--     existing rows at the time this migration was written. CMS-241 migration
--     106 (which runs after this one) converts all of it — these rows
--     included — to alpha-3, matching the codebase's actual write-side
--     convention (frontend/src/pages/admin/reference/countries.tsx's
--     ISO_ALPHA3_OPTIONS + toAlpha3()). The engine normalises both spellings
--     regardless (normalizeCountry in services/analytics/risk-scorer.ts) when
--     matching a document's country to a rule's, so either works at read
--     time — the alpha-2 literals below are simply pre-106 seed history.
--
-- The seed below is BASELINE CONFIGURABLE DATA for a compliance checklist, not
-- legal advice. An administrator should review every rule, its wording and its
-- regulation reference against the current regulations in force for their own
-- markets before relying on it. Regulations change; this table is editable
-- from Admin -> Regulatory Rules precisely so that it can be kept current
-- without a deploy.
-- ---------------------------------------------------------------------------

ALTER TABLE regulatory_rules ADD COLUMN IF NOT EXISTS rule_code              text;
ALTER TABLE regulatory_rules ADD COLUMN IF NOT EXISTS rule_name              text;
ALTER TABLE regulatory_rules ADD COLUMN IF NOT EXISTS rule_description       text;
-- required_element | prohibited_element | disclosure_rule | format_rule |
-- filing_rule | language_rule
ALTER TABLE regulatory_rules ADD COLUMN IF NOT EXISTS rule_type              text NOT NULL DEFAULT 'required_element';
-- manual | automated_text | automated_metadata
ALTER TABLE regulatory_rules ADD COLUMN IF NOT EXISTS check_method           text NOT NULL DEFAULT 'manual';
ALTER TABLE regulatory_rules ADD COLUMN IF NOT EXISTS regulation_reference   text;
ALTER TABLE regulatory_rules ADD COLUMN IF NOT EXISTS guidance_text          text;
-- automated_text:      { "search_terms": ["…"], "match": "any" | "all" }
-- automated_metadata:  { "metadata_field": "fair_balance_status", "expected_value": "compliant" }
ALTER TABLE regulatory_rules ADD COLUMN IF NOT EXISTS automated_check_config jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE regulatory_rules ADD COLUMN IF NOT EXISTS is_active              integer NOT NULL DEFAULT 1;
ALTER TABLE regulatory_rules ADD COLUMN IF NOT EXISTS sort_order             integer NOT NULL DEFAULT 0;

-- Backfill the descriptive columns for the nine pre-existing rows so the new
-- checklist UI never shows a blank name for them.
UPDATE regulatory_rules
   SET rule_code = UPPER(country_code || '_' || rule_key)
 WHERE rule_code IS NULL;
UPDATE regulatory_rules
   SET rule_name = INITCAP(REPLACE(rule_key, '_', ' '))
 WHERE rule_name IS NULL;
UPDATE regulatory_rules
   SET rule_description = rule_text
 WHERE rule_description IS NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'regulatory_rules_rule_type_check') THEN
    ALTER TABLE regulatory_rules ADD CONSTRAINT regulatory_rules_rule_type_check
      CHECK (rule_type IN ('required_element', 'prohibited_element', 'disclosure_rule',
                           'format_rule', 'filing_rule', 'language_rule'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'regulatory_rules_check_method_check') THEN
    ALTER TABLE regulatory_rules ADD CONSTRAINT regulatory_rules_check_method_check
      CHECK (check_method IN ('manual', 'automated_text', 'automated_metadata'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'regulatory_rules_is_active_check') THEN
    ALTER TABLE regulatory_rules ADD CONSTRAINT regulatory_rules_is_active_check
      CHECK (is_active IN (0, 1));
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_regulatory_rules_tenant_code
  ON regulatory_rules (tenant_id, rule_code);

-- ---------------------------------------------------------------------------
-- Per-document checklist results
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS document_regulatory_checks (
  id                integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id         integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  document_id       integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  rule_id           integer NOT NULL REFERENCES regulatory_rules(id) ON DELETE CASCADE,
  -- not_checked | pass | fail | not_applicable | reviewed
  status            text NOT NULL DEFAULT 'not_checked',
  -- manual | automated_text | automated_metadata — how THIS result was reached,
  -- which can differ from the rule's configured method (an automated check with
  -- no usable text falls back to a manual record).
  checked_method    text,
  checked_by        integer REFERENCES users(id) ON DELETE SET NULL,
  checked_at        timestamptz,
  notes             text,
  auto_check_result jsonb,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, rule_id)
);

CREATE INDEX IF NOT EXISTS idx_doc_reg_checks_doc ON document_regulatory_checks(document_id);
CREATE INDEX IF NOT EXISTS idx_doc_reg_checks_tenant ON document_regulatory_checks(tenant_id, status);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'document_regulatory_checks_status_check') THEN
    ALTER TABLE document_regulatory_checks ADD CONSTRAINT document_regulatory_checks_status_check
      CHECK (status IN ('not_checked', 'pass', 'fail', 'not_applicable', 'reviewed'));
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Baseline rule set — 35 rules across 5 markets.
--
-- {{molecule_inn}} and {{brand_name}} inside search_terms are substituted with
-- the document's own molecule INN / brand name at check time (see
-- regulatory-engine.ts). Without that, a rule like "the generic name must
-- appear" could not be expressed as a fixed search term at all.
--
-- rule_key is the lower-cased rule_code so the pre-existing slug validator and
-- the pre-existing UNIQUE (tenant_id, country_code, rule_key) both hold.
-- ---------------------------------------------------------------------------

INSERT INTO regulatory_rules
  (tenant_id, country_code, rule_key, rule_text, severity,
   rule_code, rule_name, rule_description, rule_type, check_method,
   regulation_reference, guidance_text, automated_check_config, is_active, sort_order)
SELECT t.id, r.country_code, LOWER(r.rule_code), r.rule_description, r.severity,
       r.rule_code, r.rule_name, r.rule_description, r.rule_type, r.check_method,
       r.regulation_reference, r.guidance_text, r.automated_check_config::jsonb, 1, r.sort_order
FROM tenants t
CROSS JOIN (VALUES
  -- ===================== INDIA (alpha-3 'IND', migrated from 'IN') ========
  ('IND', 'IND_UCPMP_GENERIC', 'Generic Name Prominence',
   'The generic (INN) name of the active ingredient must appear with at least the same prominence as the brand name wherever the brand name is used.',
   'required_element', 'automated_text', 'must', 'UCPMP 2024, Clause 4',
   'Check that the INN appears adjacent to the brand name on the front/first panel, in type no smaller than the brand name.',
   '{"search_terms": ["{{molecule_inn}}"], "match": "any"}', 1),

  ('IND', 'IND_UCPMP_DISCLAIMER', 'UCPMP Audience Disclaimer',
   'Promotional material for prescription medicines must carry the statement restricting it to registered medical practitioners, hospitals and laboratories.',
   'disclosure_rule', 'automated_text', 'must', 'UCPMP 2024, Clause 4.3',
   'Typical wording: "For the use of a Registered Medical Practitioner, Hospital or Laboratory only."',
   '{"search_terms": ["registered medical practitioner", "for the use of a registered medical practitioner", "hospital or laboratory"], "match": "any"}', 2),

  ('IND', 'IND_PRICE', 'Maximum Retail Price Disclosure',
   'Where a price is stated, the Maximum Retail Price must be disclosed in the form and manner required for the pack presentation concerned.',
   'disclosure_rule', 'manual', 'must', 'Drugs (Prices Control) Order, 2013',
   'Confirm the MRP shown matches the currently notified ceiling price for every SKU referenced in the material.',
   '{}', 3),

  ('IND', 'IND_SAFETY', 'Safety Information Present',
   'Material making an efficacy claim must also carry the corresponding safety information — contraindications, precautions and significant adverse reactions.',
   'required_element', 'automated_text', 'must', 'Drugs and Cosmetics Act, 1940',
   'Safety text must be legible and in the same piece, not only in a linked document.',
   '{"search_terms": ["adverse", "side effect", "contraindication", "precaution", "warning"], "match": "any"}', 4),

  ('IND', 'IND_REFERENCES', 'Reference Citations',
   'Every claim drawn from published data must carry a complete, verifiable citation, and the cited source must be available on request.',
   'required_element', 'manual', 'must', 'UCPMP 2024, Clause 4.6',
   'Check each citation resolves to the study that actually supports the claim as worded, not merely to a related paper.',
   '{}', 5),

  ('IND', 'IND_LANGUAGE', 'Language Requirements',
   'Material should be produced in a language the intended audience can be expected to read, and any translation must carry the same meaning as the approved source text.',
   'language_rule', 'manual', 'should', 'UCPMP 2024',
   'Where a regional-language version exists, confirm it was reviewed against the approved English source, not translated independently.',
   '{}', 6),

  ('IND', 'IND_SCHEDULE_H', 'Schedule H Warning',
   'Material for a Schedule H / H1 drug must carry the prescription-only warning in the prescribed form.',
   'required_element', 'automated_text', 'must', 'Drugs and Cosmetics Rules, 1945 — Schedule H',
   'Typical wording: "Schedule H — To be sold by retail on the prescription of a Registered Medical Practitioner only." The Rx symbol alone is not sufficient.',
   '{"search_terms": ["schedule h", "to be sold by retail on the prescription", "prescription of a registered medical practitioner"], "match": "any"}', 7),

  ('IND', 'IND_ETHICS', 'Ethical Promotion',
   'Material must not offer or depict gifts, pecuniary advantages or hospitality to healthcare professionals, and must not disparage other products or companies.',
   'prohibited_element', 'manual', 'must', 'UCPMP 2024',
   'Review imagery as well as text — a depicted gift is a breach even where the copy is silent.',
   '{}', 8),

  -- ================ UNITED STATES (alpha-3 'USA', migrated from 'US') =====
  ('USA', 'USA_FAIR_BALANCE', 'Fair Balance',
   'Risk information must be presented with a prominence and readability comparable to the benefit claims in the same piece.',
   'required_element', 'automated_metadata', 'must', '21 CFR 202.1(e)',
   'Fair balance is judged on the piece as a whole: net impression, placement, type size and reading level, not merely word count.',
   '{"metadata_field": "fair_balance_status", "expected_value": "compliant"}', 1),

  ('USA', 'USA_ISI', 'Important Safety Information',
   'Promotional material must carry the Important Safety Information section drawn from the approved labeling.',
   'required_element', 'automated_text', 'must', '21 CFR 202.1(e)(1)',
   'ISI must be complete for the claims made; selectively omitting risks that undercut the claim is a violation even if the omitted text appears elsewhere.',
   '{"search_terms": ["important safety information"], "match": "any"}', 2),

  ('USA', 'USA_BOXED_WARNING', 'Boxed Warning',
   'Where the approved labeling carries a boxed warning, promotional material must reproduce it.',
   'required_element', 'manual', 'must', '21 CFR 201.57(c)(1)',
   'Confirm the boxed warning text matches the current labeling verbatim and is presented in a box, not as running body copy.',
   '{}', 3),

  ('USA', 'USA_INDICATION', 'Approved Indication Statement',
   'The material must state the indication as approved, in full, and must not imply a broader population or use.',
   'required_element', 'automated_text', 'must', '21 CFR 202.1(e)(4)',
   'Check the indication wording against the current Highlights section, including any limitations of use.',
   '{"search_terms": ["is indicated for", "indicated for", "indication"], "match": "any"}', 4),

  ('USA', 'USA_DISCLAIMER', 'Prescribing Information Referral',
   'Material must direct the reader to the full Prescribing Information.',
   'disclosure_rule', 'automated_text', 'must', '21 CFR 202.1(e)',
   'Typical wording: "Please see full Prescribing Information, including Boxed Warning."',
   '{"search_terms": ["please see full prescribing information", "see accompanying full prescribing information", "full prescribing information"], "match": "any"}', 5),

  ('USA', 'USA_2253', 'Form FDA 2253 Submission',
   'Promotional material must be submitted to the FDA on Form FDA 2253 at the time of its first use.',
   'filing_rule', 'manual', 'must', 'FD&C Act Section 2253; Form FDA 2253',
   'Record the 2253 submission date and the material identifier before first dissemination — this is a filing obligation, not a content one.',
   '{}', 6),

  ('USA', 'USA_OFFLABEL', 'No Off-Label Promotion',
   'Material must not promote a use, patient population, dose or route outside the approved labeling.',
   'prohibited_element', 'manual', 'must', '21 CFR 202.1(e)(4)(i)',
   'Look for implied off-label messaging in imagery, patient profiles and study selection, not only in explicit claims.',
   '{}', 7),

  ('USA', 'USA_ADVERSE', 'Adverse Reaction Information',
   'Material must present the adverse reactions associated with the product as described in the approved labeling.',
   'required_element', 'automated_text', 'must', '21 CFR 202.1(e)',
   'Frequency figures quoted must match the labeling table they are drawn from.',
   '{"search_terms": ["adverse reaction", "adverse event", "side effect"], "match": "any"}', 8),

  ('USA', 'USA_PI_REFERENCE', 'Prescribing Information Reference',
   'Claims referencing efficacy, safety or dosing must be traceable to the approved Prescribing Information.',
   'required_element', 'automated_text', 'must', '21 CFR 202.1(e)(1)',
   'Confirm the PI version referenced is the current one; a superseded PI reference is a finding in its own right.',
   '{"search_terms": ["prescribing information", "full prescribing information"], "match": "any"}', 9),

  ('USA', 'USA_SUPERLATIVE', 'No Unsubstantiated Superlatives',
   'Superlative or absolute claims are not permitted unless supported by substantial evidence and consistent with the approved labeling.',
   'prohibited_element', 'automated_text', 'must', '21 CFR 202.1(e)(6)',
   'Flagged terms are not automatically violations — each hit needs a reviewer decision on whether substantial evidence supports it.',
   '{"search_terms": ["best", "safest", "most effective", "#1", "number one", "unsurpassed", "no side effects", "breakthrough", "miracle", "guaranteed"], "match": "any"}', 10),

  -- ============= UNITED KINGDOM (alpha-3 'GBR', migrated from 'UK') ======
  ('GBR', 'GBR_ABPI_PI', 'Prescribing Information',
   'Promotional material must include the abbreviated Prescribing Information in the form the Code requires.',
   'required_element', 'automated_text', 'must', 'ABPI Code 4.1',
   'The Prescribing Information must be a clear, legible and integral part of the material, not a separate insert.',
   '{"search_terms": ["prescribing information"], "match": "any"}', 1),

  ('GBR', 'GBR_ABPI_DATE', 'Date of Preparation and Job Code',
   'Material must show the date of preparation or last revision, together with its job code.',
   'required_element', 'automated_text', 'must', 'ABPI Code 4.9',
   'The date must be the date the material was last certified, not the date of the underlying data.',
   '{"search_terms": ["date of preparation", "date of revision", "job bag", "job code"], "match": "any"}', 2),

  ('GBR', 'GBR_ADVERSE', 'Adverse Event Reporting Statement',
   'Material must carry the prominent adverse-event reporting statement directing readers to the Yellow Card scheme.',
   'required_element', 'automated_text', 'must', 'ABPI Code 4.10',
   'Typical wording: "Adverse events should be reported. Reporting forms and information can be found at yellowcard.mhra.gov.uk."',
   '{"search_terms": ["adverse events should be reported", "yellow card", "yellowcard.mhra.gov.uk"], "match": "any"}', 3),

  ('GBR', 'GBR_COST', 'Cost Information',
   'Where the Code requires it, the cost of the product should be stated in the prescribing information.',
   'disclosure_rule', 'manual', 'should', 'ABPI Code 4.5',
   'Check the cost stated matches the current list price for the pack presentation referenced.',
   '{}', 4),

  ('GBR', 'GBR_HOSPITALITY', 'Hospitality and Inducements',
   'Material must not offer or depict inducements, gifts or inappropriate hospitality to health professionals.',
   'prohibited_element', 'manual', 'must', 'ABPI Code 10',
   'Includes meeting invitations: check the hospitality described is subordinate to the scientific content.',
   '{}', 5),

  ('GBR', 'GBR_MISLEADING', 'No Misleading Claims',
   'Claims must be accurate, balanced, fair and capable of substantiation, and must not mislead by ambiguity, exaggeration or omission.',
   'prohibited_element', 'manual', 'must', 'ABPI Code 7.2',
   'Judge the net impression of the whole piece, including graphs, axes and imagery — a technically true claim can still mislead.',
   '{}', 6),

  ('GBR', 'GBR_BLACK_TRIANGLE', 'Black Triangle Symbol',
   'Material for a product under additional monitoring must display the inverted black triangle symbol.',
   'required_element', 'manual', 'must', 'ABPI Code 4.10; MHRA Black Triangle scheme',
   'The symbol is a graphic and cannot be detected in extracted text — confirm it visually on every page carrying product claims.',
   '{}', 7),

  -- =================== GERMANY (alpha-3 'DEU', migrated from 'DE') =======
  ('DEU', 'DEU_HWG', 'HWG Compliance',
   'Material must comply with the Heilmittelwerbegesetz, including the mandatory particulars required for advertising a medicinal product.',
   'format_rule', 'manual', 'must', 'Heilmittelwerbegesetz (HWG) §4',
   'Check the mandatory particulars are present, complete and set out in the required order.',
   '{}', 1),

  ('DEU', 'DEU_FACHINFORMATION', 'Fachinformation Reference',
   'Material aimed at healthcare professionals must reference the current Fachinformation (Summary of Product Characteristics).',
   'required_element', 'automated_text', 'must', 'HWG §4; AMG §11a',
   'Confirm the Fachinformation version cited is the one currently in force.',
   '{"search_terms": ["fachinformation", "fachinfo", "summary of product characteristics"], "match": "any"}', 2),

  ('DEU', 'DEU_SIDEEFFECTS', 'Side Effects Statement',
   'Material must carry the statutory statement on risks and side effects.',
   'required_element', 'automated_text', 'must', 'HWG §4 Abs. 3',
   'Typical wording: "Zu Risiken und Nebenwirkungen lesen Sie die Packungsbeilage und fragen Sie Ihren Arzt oder Apotheker."',
   '{"search_terms": ["nebenwirkungen", "zu risiken und nebenwirkungen", "side effects"], "match": "any"}', 3),

  ('DEU', 'DEU_PRICE', 'Price Information',
   'Where a price is stated it should comply with the medicinal products pricing regulation for the presentation concerned.',
   'disclosure_rule', 'manual', 'should', 'Arzneimittelpreisverordnung (AMPreisV)',
   'Check the stated price against the current Lauer-Taxe entry for the pack.',
   '{}', 4),

  ('DEU', 'DEU_DISCLAIMER', 'Professional Audience Disclaimer',
   'Material for prescription-only medicines must be marked as restricted to healthcare professionals.',
   'disclosure_rule', 'automated_text', 'must', 'HWG §4',
   'Typical wording: "Verschreibungspflichtig" together with a Fachkreise restriction.',
   '{"search_terms": ["verschreibungspflichtig", "fachkreise", "nur für fachkreise"], "match": "any"}', 5),

  -- =================== VIETNAM (alpha-3 'VNM', migrated from 'VN') =======
  ('VNM', 'VNM_MOH_REG', 'MOH Advertising Confirmation Number',
   'Advertising material must display the Ministry of Health advertising confirmation number issued for it.',
   'required_element', 'automated_text', 'must', 'Circular 07/2018/TT-BYT',
   'The confirmation number is issued per material; a number from a different piece does not satisfy the rule.',
   '{"search_terms": ["xnqc", "giấy xác nhận", "moh confirmation", "advertising confirmation number"], "match": "any"}', 1),

  ('VNM', 'VNM_VIETNAMESE', 'Vietnamese Language Requirement',
   'Advertising material distributed in Vietnam must be in Vietnamese, with any foreign-language text accompanied by a Vietnamese translation.',
   'language_rule', 'manual', 'must', 'Decree 54/2017/ND-CP',
   'Confirm the Vietnamese text is the certified translation of the approved source, and is at least as prominent as any foreign-language text.',
   '{}', 2),

  ('VNM', 'VNM_SAFETY', 'Safety and Contraindication Information',
   'Material must carry the contraindications and undesirable effects information from the approved registration dossier.',
   'required_element', 'automated_text', 'must', 'Circular 07/2018/TT-BYT',
   'Safety text must correspond to the dossier as registered in Vietnam, which may differ from other markets.',
   '{"search_terms": ["chống chỉ định", "tác dụng không mong muốn", "contraindication", "adverse"], "match": "any"}', 3),

  ('VNM', 'VNM_APPROVAL', 'Pre-Approval Before Use',
   'Advertising material must be approved by the competent authority before it is disseminated.',
   'filing_rule', 'manual', 'must', 'Decree 54/2017/ND-CP',
   'Record the approval reference and its validity period; re-approval is required when the material or the registration changes.',
   '{}', 4),

  ('VNM', 'VNM_TRADITIONAL', 'Traditional Medicine Claims',
   'Claims for traditional or herbal medicinal products should be confined to those accepted in the product registration.',
   'format_rule', 'manual', 'should', 'Circular 07/2018/TT-BYT',
   'Applies only to traditional/herbal presentations — mark not applicable for conventional products.',
   '{}', 5)
) AS r(country_code, rule_code, rule_name, rule_description, rule_type, check_method,
       severity, regulation_reference, guidance_text, automated_check_config, sort_order)
ON CONFLICT (tenant_id, country_code, rule_key) DO NOTHING;
