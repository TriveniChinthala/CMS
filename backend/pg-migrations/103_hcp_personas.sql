-- ---------------------------------------------------------------------------
-- 103 — HCP personas (F2, F10)
--
-- Before this, "audience" reached the AI prompt as a bare string: whatever the
-- author typed into a text box, inserted verbatim. A model told "Endocrinologist"
-- has to guess what that implies about clinical depth, tone and terminology, and
-- it guesses differently every time. A persona row states it once, per tenant,
-- as configuration an MLR team can review.
--
-- WHAT ai_instructions IS AND IS NOT
-- ----------------------------------
-- It is PROMPT-ENGINEERING GUIDANCE about how to COMMUNICATE with an audience —
-- how much mechanism-of-action detail to assume, whether to lead with outcomes
-- or with tolerability, how formal to be. It is explicitly NOT a place for
-- claims, efficacy statements or safety information: those come from the
-- approved claims library and are inserted verbatim by the generation surfaces,
-- never paraphrased from here. The seeds below stay strictly on communication
-- style for that reason, and name no trial, product or numeric result.
--
-- The seeded personas are generic specialty archetypes, seeded for every
-- existing tenant, with ON CONFLICT DO NOTHING so a tenant that has already
-- customised one keeps their version.
-- ---------------------------------------------------------------------------

CREATE TABLE hcp_personas (
  id                  integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id           integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  persona_code        text    NOT NULL,
  persona_name        text    NOT NULL,
  specialty           text    NOT NULL,
  sub_specialty       text,
  practice_setting    text,
  clinical_depth      text    NOT NULL DEFAULT 'standard',
  preferred_tone      text    NOT NULL DEFAULT 'clinical',
  terminology_level   text    NOT NULL DEFAULT 'specialist',
  content_preferences jsonb   NOT NULL DEFAULT '{}',
  ai_instructions     text,
  is_active           boolean NOT NULL DEFAULT true,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, persona_code)
);

CREATE INDEX IF NOT EXISTS idx_hcp_personas_tenant_active
  ON hcp_personas (tenant_id, is_active, persona_code);

INSERT INTO hcp_personas
  (tenant_id, persona_code, persona_name, specialty, practice_setting,
   clinical_depth, preferred_tone, terminology_level, content_preferences, ai_instructions)
SELECT t.id, p.persona_code, p.persona_name, p.specialty, p.practice_setting,
       p.clinical_depth, p.preferred_tone, p.terminology_level,
       p.content_preferences::jsonb, p.ai_instructions
  FROM tenants t
 CROSS JOIN (VALUES
    ('endocrinologist',
     'Endocrinologist',
     'Endocrinology',
     'Hospital / specialist clinic',
     'deep',
     'clinical',
     'specialist',
     '{"formats":["clinical data slides","reprint carrier","congress material"],"prefers":"mechanistic detail and full study design"}',
     'Write for a specialist who reads primary literature. Assume fluency with mechanism of action, pharmacokinetics, endpoint hierarchies and statistical terms such as hazard ratio and confidence interval — define none of them. Lead with the clinical question, then the evidence, then practical use; do not open with a marketing hook. Use full generic names and standard units. Where the approved source material gives study design, population and endpoint definitions, present them rather than summarising them away. Keep the register neutral and peer-to-peer: no superlatives, no exclamation marks, no second-person selling.'),

    ('primary_care',
     'Primary Care Physician',
     'General / Family Medicine',
     'Community practice',
     'standard',
     'practical',
     'general',
     '{"formats":["leave-behind","one-page summary","patient conversation aid"],"prefers":"who to treat and how, quickly"}',
     'Write for a generalist seeing a broad case mix under time pressure. Lead with the practical question — which patient, what to do, what to watch for. Keep sentences short and put the actionable point first in each section. Expand specialist abbreviations on first use and prefer plain descriptions of mechanism over pathway detail. Reference guidelines by name where the approved source does. Avoid deep trial methodology; state what the evidence supports and move on. Do not condescend: this is a clinician who wants density without jargon, not a simplified version.'),

    ('cardiologist',
     'Cardiologist',
     'Cardiology',
     'Hospital / specialist clinic',
     'deep',
     'clinical',
     'specialist',
     '{"formats":["clinical data slides","outcomes summary","congress material"],"prefers":"outcome endpoints and event-driven data"}',
     'Write for a specialist whose decisions are driven by hard outcome endpoints and event rates. Lead with outcomes and risk, then mechanism, then practical use. Assume fluency with composite endpoints, event-driven trial design, NYHA and similar functional classifications, and interpretation of absolute versus relative risk — never explain these. Present comparator and background therapy explicitly wherever the approved source material states them, because in this specialty the comparator IS the message. Neutral, peer-to-peer register throughout.'),

    ('pharmacist',
     'Pharmacist',
     'Pharmacy',
     'Hospital / retail pharmacy',
     'standard',
     'technical',
     'specialist',
     '{"formats":["formulary dossier","dispensing guide","interaction summary"],"prefers":"formulation, handling and interaction detail"}',
     'Write for a medicines expert whose questions are about the product as a product. Prioritise formulation, available strengths, route and frequency, storage and stability, reconstitution or handling steps, drug-drug and drug-food interactions, renal and hepatic dose adjustment, and counselling points to pass to the patient. Efficacy belongs in one short paragraph, not the opening. Use precise pharmaceutical terminology and exact units. Structure as scannable labelled sections rather than prose, because this content is consulted rather than read through.'),

    ('patient',
     'Patient / Caregiver',
     'Lay audience',
     'Home / community',
     'basic',
     'supportive',
     'lay',
     '{"formats":["patient leaflet","treatment guide","adherence support"],"prefers":"plain language and what to expect"}',
     'Write for a person living with a condition, or caring for someone who is — not for a clinician. Use everyday words and short sentences; replace clinical terms with plain descriptions, and where a clinical term must appear, give it in brackets after the plain one. Address the reader directly as "you". Be calm, respectful and encouraging without minimising the condition or over-promising a result. Never imply a guaranteed outcome, never compare products, and always keep the instruction to speak to their own doctor or pharmacist about their treatment. Only state what the approved source material states; this audience has the least ability to spot an overstatement, which is why the constraint is tightest here.')
 ) AS p(persona_code, persona_name, specialty, practice_setting,
        clinical_depth, preferred_tone, terminology_level,
        content_preferences, ai_instructions)
 ON CONFLICT (tenant_id, persona_code) DO NOTHING;
