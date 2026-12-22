-- ---------------------------------------------------------------------------
-- 075 — Structured per-content-type brief guidance (Roadmap #59)
--
-- "Per-content-type guidance: required/optional/hidden fields, channel
--  guidance, compliance reminders, format defaults."
--
-- PART OF THIS ALREADY EXISTS, in frontend/src/lib/briefGuidance.ts:
-- BRIEF_GUIDANCE, a hardcoded 12-entry record of { overview, tips } keyed by
-- content_taxonomy.type_code, already rendered by GenerateFromBrief.tsx. That
-- is Roadmap #59's "In Progress" half and it is deliberately left in place —
-- see the fallback note at the bottom of this file.
--
-- What it CANNOT do is the other half of the roadmap line. It is prose only:
-- nothing in it drives whether a field is shown, whether it must be filled in
-- before the author can continue, or what a sensible default page count for a
-- brochure is. Those are data, they differ per content type, and — the reason
-- this is a table and not a bigger constant — they are exactly the kind of
-- per-type configuration this codebase has consistently made admin-editable
-- rather than hardcoded: mlr_checklist_profiles (039), compliance_screening_
-- terms (040), controlled_vocabularies (069), terminology_rules (060) and
-- regulatory_rules (035/056) are all the same shape — a tenant admin governs
-- the rules, the application enforces them.
--
-- Roadmap #58's Smart Brief Wizard is the only consumer of the structured
-- half. It is built directly on top of this table: required_fields gate
-- advancing a step, hidden_fields remove one, format_defaults pre-populate the
-- specs step.
-- ---------------------------------------------------------------------------


-- ---------------------------------------------------------------------------
-- The table
-- ---------------------------------------------------------------------------
-- `content_type_code` is content_taxonomy.type_code — the same string
-- design_templates.subtype_code matches against and the same key BRIEF_GUIDANCE
-- is already keyed by. It is deliberately NOT a foreign key to
-- content_taxonomy(id):
--
--   * the existing BRIEF_GUIDANCE constant is keyed by CODE, and seeding this
--     table from it (below) has to match on the same thing or the carry-forward
--     silently drops rows in any tenant whose taxonomy ids differ;
--   * content_taxonomy rows are per-tenant, so an id-based key would make the
--     seed a per-tenant lookup rather than a flat CROSS JOIN;
--   * a guidance row for a content type the tenant has not enabled is harmless
--     — it is simply never read — whereas an FK would make seeding order
--     load-bearing.
--
-- The UNIQUE (tenant_id, content_type_code) key is what makes the lookup a
-- single indexed get, and what makes the seed below re-runnable.
CREATE TABLE IF NOT EXISTS brief_type_guidance (
  id                   integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id            integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  content_type_code    text    NOT NULL,

  -- Three disjoint lists of brief FIELD KEYS. The vocabulary is fixed and is
  -- declared in services/briefTypeGuidance.ts (BRIEF_FIELD_KEYS) — twelve keys
  -- covering the wizard's audience, key-message, claims, creative-direction
  -- and specs steps.
  --
  -- The Basics step (brand / country / object type / document type) is NOT in
  -- that vocabulary and is not configurable. Those four are what SELECT the
  -- guidance row in the first place, so making them hideable or optional would
  -- be circular: a wizard cannot use per-type configuration to decide whether
  -- to ask which type it is.
  --
  -- Stored as jsonb arrays rather than a child table. A child table would be
  -- the right call if anything ever needed to query "which types require
  -- creative_direction" — nothing does. Every read of this data is "give me
  -- the whole configuration for ONE content type", which is one row, and the
  -- lists are short, closed and always rewritten wholesale by the admin editor.
  required_fields      jsonb   NOT NULL DEFAULT '[]'::jsonb,
  optional_fields      jsonb   NOT NULL DEFAULT '[]'::jsonb,
  hidden_fields        jsonb   NOT NULL DEFAULT '[]'::jsonb,

  -- Pre-populated, editable values for the wizard's Specs step. Keys are the
  -- spec_* field keys without their prefix ("format", "dimensions",
  -- "page_count", "duration_seconds", "channel"); values are whatever that
  -- spec is (a string, a number). Free-form on purpose: a spec sheet is the
  -- part of a brief most likely to grow a new line, and a tenant adding
  -- "bleed_mm" should not need a migration.
  format_defaults      jsonb   NOT NULL DEFAULT '{}'::jsonb,

  -- Prose, both nullable. channel_guidance is "how this channel works and what
  -- makes a good brief for it"; compliance_reminders is "what Medical/Legal/
  -- Regulatory will look for in this format". Split rather than one blob
  -- because the two are read at different moments and by different people.
  channel_guidance     text,
  compliance_reminders text,

  created_at           timestamptz NOT NULL DEFAULT NOW(),
  updated_at           timestamptz NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, content_type_code)
);

CREATE INDEX IF NOT EXISTS idx_brief_type_guidance_tenant
  ON brief_type_guidance(tenant_id, content_type_code);

-- No CHECK enforcing that the three field lists are disjoint, and none
-- enforcing that their members are in BRIEF_FIELD_KEYS.
--
-- Both rules are real and both ARE enforced — in services/briefTypeGuidance.ts,
-- on every write. They live there for the same reason the nine-variations-per-
-- claim ceiling lives in services/claimLibrary.ts rather than in 071: doing it
-- in SQL needs a jsonb-array-to-set gymnastics expression that can only ever
-- raise a generic constraint violation, where the API contract wants to say
-- which key was duplicated and which list it was already in. A constraint that
-- cannot name the offending value is worse than an application check that can.


-- ---------------------------------------------------------------------------
-- Seed — carried forward from the existing BRIEF_GUIDANCE constant
-- ---------------------------------------------------------------------------
-- One row per content type BRIEF_GUIDANCE already covers, so nothing a user is
-- shown today regresses when the wizard starts reading this table instead.
--
-- The carry-forward is a REWRITE, not a copy. `overview` and `tips` are one
-- undifferentiated bundle of channel craft and compliance obligation; the new
-- shape separates them, so each existing entry was re-expressed as prose that
-- reads naturally under its new heading. Where a tip was really a field rule
-- ("Pick exactly one claim. If the brief needs 'and', it's two posts.") it is
-- now ALSO expressed structurally — social_media hides supporting_messages —
-- which is the entire point of the roadmap item.
--
-- CROSS JOIN over tenants + ON CONFLICT DO NOTHING is the established shape for
-- baseline seed data here (see 053, 056, 060). Tenants created after this
-- migration runs are covered by ensureBriefTypeGuidance() in
-- services/briefTypeGuidance.ts, called at boot from index.ts, which re-execs
-- this file — which is why every statement above is IF NOT EXISTS and this one
-- is ON CONFLICT DO NOTHING.
INSERT INTO brief_type_guidance
  (tenant_id, content_type_code, required_fields, optional_fields, hidden_fields,
   format_defaults, channel_guidance, compliance_reminders)
SELECT t.id, g.content_type_code, g.required_fields::jsonb, g.optional_fields::jsonb,
       g.hidden_fields::jsonb, g.format_defaults::jsonb, g.channel_guidance, g.compliance_reminders
FROM tenants t
CROSS JOIN (VALUES

-- === Electronic Detail Aid (eDetail / CLM) ==================================
('electronic_detail_aid',
 '["audience_specialty","primary_message","claim_ids","creative_direction","spec_page_count"]',
 '["audience_segment","audience_geography","supporting_messages","spec_format","spec_dimensions","spec_channel"]',
 '["spec_duration_seconds"]',
 '{"format":"Interactive HTML5 (CLM)","dimensions":"2048 x 1536 px (landscape tablet)","page_count":6,"channel":"Rep-delivered tablet detail"}',
 $g$An Electronic Detail Aid is an interactive presentation a representative walks a healthcare professional through on a tablet, so the brief has to describe a narrative rather than a page. Plan the arc across several slides: brand and indication first, efficacy and evidence in the middle, safety information on the last slide. Name the physician specialty — it sets the clinical depth and the terminology level for every slide that follows. Two to four approved claims that build a single argument work far better than an exhaustive list, and the brief line itself can stay to one sentence, because the claims and their PI references carry the substance.$g$,
 $c$Every slide is reviewed as part of one piece, so fair balance is assessed across the whole deck rather than slide by slide — a safety slide at the end only satisfies it if the efficacy slides do not overstate in isolation. Each efficacy claim needs its paired safety claim available, and each claim needs its PI section reference, since a reviewer will check the detail aid against the Prescribing Information as approved for the target country.$c$),

-- === Approved Email =========================================================
('email',
 '["audience_specialty","primary_message","claim_ids"]',
 '["audience_segment","audience_geography","supporting_messages","creative_direction","spec_format","spec_channel"]',
 '["spec_dimensions","spec_page_count","spec_duration_seconds"]',
 '{"format":"Responsive HTML email","channel":"Approved email (HCP)"}',
 $g$Approved emails are short, single-message HTML sends to healthcare professionals or patients. One idea, one call to action: the subject line and the first line decide whether anything below the fold is read at all. Build the email around ONE primary claim — a second message dilutes the call to action rather than reinforcing it — and keep the brief focused on the single action you want the reader to take.$g$,
 $c$Safety information has to travel with the message in the email body itself; a link to it elsewhere does not discharge fair balance. Because the format is short, the ratio is unforgiving — one efficacy claim plus its paired safety claim is usually the whole email. Confirm the send list is consented and correctly targeted for the market before the piece goes to review.$c$),

-- === Brochure ===============================================================
('brochure',
 '["audience_specialty","primary_message","supporting_messages","claim_ids","creative_direction","spec_page_count"]',
 '["audience_segment","audience_geography","spec_format","spec_dimensions","spec_channel"]',
 '["spec_duration_seconds"]',
 '{"format":"Print brochure, 4-colour","dimensions":"A4 (210 x 297 mm)","page_count":4,"channel":"Leave-behind / detail aid"}',
 $g$A brochure is a multi-page piece with a hierarchical message structure: one primary message, a few supporting ones, each backed by a claim. Every page should earn its place. Select claims in priority order — the first one becomes the lead message — and for a short brochure two to four claims with one clear safety pairing reads far better than a long list.$g$,
 $c$A multi-page piece must carry its safety information with the same prominence as its efficacy messages, not relegated to a final panel in smaller type. Check that the page count in the specs still leaves room for the safety block and any required brief summary once the creative is laid out; discovering the ISI does not fit after design is the most common cause of a re-review here.$c$),

-- === Promotional / Visual Aid ==============================================
('promotional_aid',
 '["audience_specialty","primary_message","claim_ids","creative_direction"]',
 '["audience_segment","audience_geography","supporting_messages","spec_format","spec_dimensions","spec_page_count","spec_channel"]',
 '["spec_duration_seconds"]',
 '{"format":"Print visual aid","dimensions":"A4 (210 x 297 mm)","page_count":2}',
 $g$A visual aid is a leave-behind or in-office reference — dense enough to substantiate a conversation, clean enough to scan in a few minutes. Favour claims with a strong visual hook, such as a chart-worthy statistic, over dense narrative text, because the piece is read standing up and out of sequence.$g$,
 $c$A leave-behind is used without a representative present to add context, so it has to stand on its own: the safety information and the PI reference must both be on the piece. Any figure or chart has to be traceable to the approved source data a reviewer can check.$c$),

-- === Presentation / Slide Deck =============================================
('presentation',
 '["audience_specialty","primary_message","claim_ids","spec_page_count"]',
 '["audience_segment","audience_geography","supporting_messages","creative_direction","spec_format","spec_dimensions","spec_channel"]',
 '["spec_duration_seconds"]',
 '{"format":"Slide deck (16:9)","dimensions":"1920 x 1080 px","page_count":10,"channel":"Congress / speaker programme"}',
 $g$A slide deck for congresses, speaker programmes or internal training. Each slide should carry one message a viewer could take from a three-second glance. Name the audience — an HCP specialty audience and an internal one need very different clinical depth on-slide — and spread three to five claims across an efficacy, safety and summary arc rather than crowding one dense slide.$g$,
 $c$Decks are frequently reused and re-cut, so each slide needs to be defensible on its own, with its claim and its reference on the slide rather than in a preceding one. Speaker-programme material may carry additional disclosure obligations in the target market; confirm which apply before review. Internal-only training decks are still reviewed, but under the non-promotional content rules.$c$),

-- === Social Media ===========================================================
('social_media',
 '["audience_segment","primary_message","claim_ids","creative_direction"]',
 '["audience_specialty","audience_geography","spec_format","spec_dimensions","spec_channel"]',
 '["supporting_messages","spec_page_count","spec_duration_seconds"]',
 '{"format":"Single static post","dimensions":"1080 x 1080 px","channel":"Corporate social channel"}',
 $g$Social posts are the most compressed format here: one message, a striking visual, and safety information that must appear in the post text itself rather than only in the image. Pick exactly one claim — if the brief needs the word "and", it is two posts, which is why this type does not collect supporting messages at all.$g$,
 $c$Fair balance applies to the post TEXT, not to the creative or to a linked page, so a safety or dosing statement has to sit alongside the efficacy message in the copy a reader sees without clicking. Plan for adverse-event reporting wording and for how comments on the post will be monitored and handled; both are part of what is reviewed.$c$),

-- === Print Advertising ======================================================
('print_advertising',
 '["audience_specialty","primary_message","claim_ids","creative_direction","spec_dimensions"]',
 '["audience_segment","audience_geography","supporting_messages","spec_format","spec_page_count","spec_channel"]',
 '["spec_duration_seconds"]',
 '{"format":"Full-page journal advertisement","dimensions":"A4 (210 x 297 mm), bleed 3 mm","page_count":1}',
 $g$A journal advertisement balances compelling creative against the Important Safety Information or brief summary, which typically takes 40 to 60 per cent of the available space. Design the creative to work with that block rather than against it, and choose claims that read clearly next to it — dense efficacy copy competes for exactly the same space.$g$,
 $c$The safety block is not negotiable space: size the creative around it from the specs step rather than trying to recover the room later. Confirm the exact dimensions and any bleed with the publication before review, because a late resize changes the safety-to-creative ratio the reviewer signed off on.$c$),

-- === Video ==================================================================
('video',
 '["audience_specialty","primary_message","claim_ids","creative_direction","spec_duration_seconds"]',
 '["audience_segment","audience_geography","supporting_messages","spec_format","spec_dimensions","spec_channel"]',
 '["spec_page_count"]',
 '{"format":"MP4, H.264","dimensions":"1920 x 1080 px","duration_seconds":60,"channel":"Owned channel / congress loop"}',
 $g$A video brief is really a storyboard brief, so think in scenes rather than pages. The first five seconds decide whether the message lands at all: state the single takeaway the opening scene must deliver, and let everything after it support that one thing. The running time is a required spec here because it determines how many scenes, and therefore how many messages, the piece can carry.$g$,
 $c$Safety information needs enough on-screen time to be read at normal viewing speed, and superimposed text has to be legible at the delivery resolution — both are judged from the storyboard, so build them into the scene plan rather than adding them at the end. Any voiceover script is reviewed as copy in its own right.$c$),

-- === Direct Mail Letter =====================================================
('mailing_letter',
 '["audience_specialty","primary_message","claim_ids"]',
 '["audience_segment","audience_geography","creative_direction","spec_format","spec_dimensions","spec_page_count","spec_channel"]',
 '["supporting_messages","spec_duration_seconds"]',
 '{"format":"Single-sheet direct mail letter","dimensions":"A4 (210 x 297 mm)","page_count":1,"channel":"Direct mail"}',
 $g$A direct mail letter should feel personal and give one clear next step — visit a site, call a representative, request a sample. One claim and one call to action: a mailer with two asks usually gets neither, which is why this type does not collect supporting messages.$g$,
 $c$A letter is a promotional piece however personal the tone, so it carries the same safety information and PI reference obligations as any other promotional format. Confirm the mailing list basis and any opt-out wording required in the target market before the piece goes to review.$c$),

-- === Press Release ==========================================================
('press_release',
 '["audience_segment","primary_message","claim_ids"]',
 '["audience_specialty","audience_geography","supporting_messages","creative_direction","spec_format","spec_page_count","spec_channel"]',
 '["spec_dimensions","spec_duration_seconds"]',
 '{"format":"Press release, 1-2 pages","page_count":1,"channel":"Media / corporate newsroom"}',
 $g$A press release leads with the newsworthy fact and then substantiates it, so structure the brief the same way. Lead with the claim that is genuinely newsworthy — a new indication, new data — rather than the most detailed one, and name the audience segment, because a release aimed at trade media reads very differently from one aimed at the general press.$g$,
 $c$A release reaches a non-specialist audience, which changes what may be said and how: material aimed beyond healthcare professionals is subject to the market's rules on advertising prescription medicines to the public. Corporate communications and Regulatory both normally review a release, and any data cited needs its source and its approval status stated.$c$),

-- === SMS / Text Communication ==============================================
('text_communication',
 '["audience_segment","primary_message"]',
 '["audience_specialty","audience_geography","claim_ids","spec_format","spec_channel"]',
 '["supporting_messages","creative_direction","spec_dimensions","spec_page_count","spec_duration_seconds"]',
 '{"format":"SMS, 160 characters maximum","channel":"SMS"}',
 $g$SMS is capped at 160 characters. There is no room for a clinical claim, so the message exists to drive a click through to approved content rather than to communicate anything substantive itself. Keep the brief to the single action you want — a link to click — not to a message you want to deliver. Claims are optional here for exactly that reason, and this is the one content type where a brief can legitimately carry none.$g$,
 $c$Because a claim rarely fits, the safest SMS makes no product assertion at all and simply points to approved content that carries its own safety information. If a claim IS included, its paired safety information has to be in the same message, which in practice exhausts the character budget. Confirm consent for the number list and include the opt-out wording the market requires.$c$),

-- === Website ================================================================
('website',
 '["audience_specialty","primary_message","claim_ids","creative_direction"]',
 '["audience_segment","audience_geography","supporting_messages","spec_format","spec_page_count","spec_channel"]',
 '["spec_dimensions","spec_duration_seconds"]',
 '{"format":"Responsive web page","channel":"Brand website (HCP)","page_count":1}',
 $g$Web content should scale from a scannable summary down to on-click detail, and has to work on both desktop and mobile. Pick a primary claim for the page headline and let the supporting messages carry the detail further down, where a reader who wants it will go looking.$g$,
 $c$Safety information must be reachable without depending on a click — content hidden behind an accordion or a tab is generally not treated as presented. Check the page at mobile width as well as desktop, since a layout that keeps the safety block visible on a wide screen frequently pushes it far below the fold on a phone. Any gate separating HCP content from public content has to work before the piece is released.$c$)

) AS g(content_type_code, required_fields, optional_fields, hidden_fields,
       format_defaults, channel_guidance, compliance_reminders)
ON CONFLICT (tenant_id, content_type_code) DO NOTHING;


-- ---------------------------------------------------------------------------
-- What is deliberately NOT changed
-- ---------------------------------------------------------------------------
-- frontend/src/lib/briefGuidance.ts stays exactly as it is and stays wired
-- into GenerateFromBrief.tsx.
--
-- It is now the DEFAULT layer rather than the only layer: a content type with
-- no row here — a tenant's own custom subtype, or one added to the taxonomy
-- after this seed ran — still gets its overview and tips, and the existing
-- single-page Generate from Brief flow renders unchanged for every user. The
-- structured half of this table is additive, and nothing reads it until the
-- Smart Brief Wizard (Roadmap #58) does.
