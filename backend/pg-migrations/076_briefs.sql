-- ---------------------------------------------------------------------------
-- 076 — Smart Brief Wizard (Roadmap #58)
--
-- "Guided multi-step brief creation adapted per content type. Audience,
--  messages, claims, creative direction, specs."
--
-- THIS IS THE FIRST PERSISTED BRIEF IN THE SYSTEM. It is worth being explicit
-- about that, because the product already has a screen called "Generate from
-- Brief" and it would be easy to assume a brief entity exists behind it. It
-- does not. Today's flow (frontend/src/pages/GenerateFromBrief.tsx ->
-- POST /api/ai/generate-from-brief -> services/briefGenerator.ts) posts a
-- single-page form straight into generation: brand, country, object type,
-- document type, a one-line free-text brief and a set of hand-picked approved
-- claim ids. Nothing is saved. Close the tab and the brief is gone; the only
-- durable artifact is the generated document.
--
-- That is fine for a one-liner and wrong for a real brief. A brief for a
-- multi-page brochure is assembled over days, by more than one person, and is
-- frequently handed to an agency or a designer INSTEAD of being generated —
-- which is a workflow the Agency Portal (059) already supports at the other
-- end and which had no input artifact until now.
--
-- So: a brief is a row, it has a draft state, and generation becomes one of
-- two things you can do with a finished one.
-- ---------------------------------------------------------------------------


-- ---------------------------------------------------------------------------
-- The brief
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS briefs (
  id                    integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id             integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,

  -- The Basics step. All four nullable, because a draft is saved from step 1
  -- onwards and a half-filled draft is the normal state of this table, not a
  -- corruption of it. They are required to SUBMIT, which is enforced in
  -- services/briefs.ts where the error can say which one is missing.
  --
  -- These four are also exactly the arguments generateFromBrief() already
  -- takes, and they are deliberately stored in its vocabulary — document_type_id
  -- is a content_taxonomy row id, country_code is the two-letter code — so the
  -- generate path is a pass-through rather than a translation.
  brand_id              integer REFERENCES brands(id),
  country_code          text,
  object_type_id        integer REFERENCES object_types(id),
  document_type_id      integer REFERENCES content_taxonomy(id),

  -- draft | submitted. Two states only, and no 'generated' third state:
  -- whether a submitted brief was generated from is answered by
  -- resulting_document_id being non-null, and inventing a status that
  -- duplicated that fact would create the possibility of the two disagreeing.
  status                text    NOT NULL DEFAULT 'draft',

  -- The guided steps. jsonb rather than columns because every one of these is
  -- shaped per content type by brief_type_guidance (075) — a video brief and
  -- an SMS brief genuinely do not collect the same specs — and a column per
  -- possible field would be a migration every time a tenant wanted a new one.
  --   audience     {"specialty": ..., "segment": ..., "geography": ...}
  --   key_messages {"primary": ..., "supporting": [...]}
  --   claim_ids    [12, 34]
  --   specs        {"format": ..., "dimensions": ..., "page_count": ..., ...}
  -- The field keys are the closed vocabulary in services/briefTypeGuidance.ts
  -- (BRIEF_FIELD_KEYS); the jsonb is a serialization of that vocabulary, not
  -- an invitation to put anything here.
  audience              jsonb   NOT NULL DEFAULT '{}'::jsonb,
  key_messages          jsonb   NOT NULL DEFAULT '{}'::jsonb,
  claim_ids             jsonb   NOT NULL DEFAULT '[]'::jsonb,
  creative_direction    text,
  specs                 jsonb   NOT NULL DEFAULT '{}'::jsonb,

  -- Set only on the "generate now" path. NULL on a submitted brief means the
  -- brief was handed to an agency or a designer to execute manually — a real
  -- and supported outcome, not an incomplete one.
  --
  -- NO ON DELETE CASCADE, and that is deliberate: if the generated document is
  -- later deleted, the brief that produced it must survive. ON DELETE SET NULL
  -- would be wrong too — it would silently convert a generated brief into one
  -- that looks like it was handed to an agency. So the reference is plain, and
  -- deleting a document that a brief points at is refused by the FK, which is
  -- the same protection text_asset_usages (073) gives its usage log.
  resulting_document_id integer REFERENCES documents(id),

  created_by            integer NOT NULL REFERENCES users(id),
  created_at            timestamptz NOT NULL DEFAULT NOW(),
  -- Not in the feature's column list, added because the feature's own premise
  -- requires it: "a real, savable, resumable draft" needs a last-touched time
  -- for the resume list to be orderable by anything meaningful. created_at
  -- would sort a brief edited this morning below one started last month.
  updated_at            timestamptz NOT NULL DEFAULT NOW(),
  submitted_at          timestamptz
);

CREATE INDEX IF NOT EXISTS idx_briefs_tenant_status
  ON briefs(tenant_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_briefs_creator
  ON briefs(tenant_id, created_by, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_briefs_document
  ON briefs(resulting_document_id);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'briefs_status_check') THEN
    ALTER TABLE briefs ADD CONSTRAINT briefs_status_check
      CHECK (status IN ('draft', 'submitted'));
  END IF;
  -- A draft has never been submitted and cannot have produced a document.
  -- Both halves of the lifecycle invariant, as one constraint, because they
  -- are one statement: only a submitted brief has an outcome.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'briefs_draft_has_no_outcome_check') THEN
    ALTER TABLE briefs ADD CONSTRAINT briefs_draft_has_no_outcome_check
      CHECK (status = 'submitted' OR (submitted_at IS NULL AND resulting_document_id IS NULL));
  END IF;
END $$;


-- ---------------------------------------------------------------------------
-- What is deliberately NOT here
-- ---------------------------------------------------------------------------
-- No `brief_text` column, although generateFromBrief() takes a one-line
-- free-text `brief` argument and the existing screen collects one.
--
-- Asking a wizard user for a structured primary message on step 3 and THEN
-- asking them to also write the same thing as a sentence would be asking the
-- same question twice. Instead services/briefs.ts composes that line
-- deterministically from the structured fields (composeBriefLine) at the
-- moment it calls generateFromBrief. The composition is derived data, so it
-- is not stored — storing it would let it drift from the fields it was
-- composed from the first time someone edited step 3.
--
-- No approval workflow, no stages, no review. A brief is an INPUT to the MLR
-- process, not a participant in it: what gets reviewed is the document the
-- brief produces. Giving briefs their own lifecycle would have created a
-- second, parallel approval concept in a system whose entire point is that
-- there is exactly one.
