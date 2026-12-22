-- ---------------------------------------------------------------------------
-- 098 — Change type to review route mapping (F6)
--
-- `document_amendments.amendment_type` has always existed with eight values,
-- and `requires_full_review` has always been whatever the REQUESTER ticked in
-- the dialog. That is the wrong way round: whether a safety update may skip a
-- full re-review is a compliance policy, not a per-request preference. This
-- table is where the policy lives, per tenant.
--
-- WHAT IS DELIBERATELY NOT HERE
-- -----------------------------
-- `review_path` is recorded, but only the full_mlr / non-full_mlr distinction
-- is ENFORCED, because that is the only distinction this codebase's amendment
-- machinery can currently express: services/amendment.ts has exactly two paths
-- (restart the whole lifecycle via restartApprovalWorkflowTx, or open the minor
-- amendment window). medical_only / marketing_only / layout_only are stored so
-- the policy is stated and reportable, and all three currently resolve to the
-- minor-amendment window. Inventing three new lifecycles to make them distinct
-- would be a much larger change than the routing decision this feature is
-- about.
--
-- 'editorial' from the original spec is absent on purpose: it is not one of the
-- eight values services/amendment.ts accepts, and seeding a rule for a type the
-- validator rejects would be a row that can never be read.
-- ---------------------------------------------------------------------------

CREATE TABLE amendment_routing_rules (
  id                       integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id                integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  amendment_type           text    NOT NULL,
  review_path              text    NOT NULL,
  requires_esignature      boolean NOT NULL DEFAULT false,
  auto_requires_full_review boolean NOT NULL DEFAULT false,
  description              text,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, amendment_type)
);

CREATE INDEX IF NOT EXISTS idx_amendment_routing_tenant
  ON amendment_routing_rules (tenant_id, amendment_type);

-- Seeded for EVERY existing tenant, from the cross join below, so a tenant
-- created before this migration is not left with amendments that fall back to
-- client-supplied routing. ON CONFLICT DO NOTHING makes it re-runnable and
-- means a tenant that has already customised a rule keeps their version.
INSERT INTO amendment_routing_rules
  (tenant_id, amendment_type, review_path, requires_esignature, auto_requires_full_review, description)
SELECT t.id, r.amendment_type, r.review_path, r.requires_esignature, r.auto_requires_full_review, r.description
  FROM tenants t
 CROSS JOIN (VALUES
    ('minor_correction',  'medical_only',   false, false,
     'Typographical or wording correction with no change to meaning. Medical sign-off only.'),
    ('error_correction',  'medical_only',   false, false,
     'Correction of a factual error in already-approved material. Medical sign-off only.'),
    ('brand_update',      'layout_only',    false, false,
     'Branding, logo or layout refresh with no change to claims or safety content.'),
    ('expiry_renewal',    'none',           false, false,
     'Re-issue of unchanged material past its expiry date. No further review required.'),
    ('safety_update',     'full_mlr',       true,  true,
     'Any change to safety information. Always a full Medical/Legal/Regulatory review.'),
    ('labeling_change',   'full_mlr',       true,  true,
     'Change driven by approved labeling. Always a full Medical/Legal/Regulatory review.'),
    ('new_clinical_data', 'full_mlr',       true,  true,
     'Introduction of new clinical evidence. Always a full Medical/Legal/Regulatory review.'),
    ('regulatory_change', 'full_mlr',       true,  true,
     'Change driven by a regulatory requirement. Always a full Medical/Legal/Regulatory review.')
 ) AS r(amendment_type, review_path, requires_esignature, auto_requires_full_review, description)
 ON CONFLICT (tenant_id, amendment_type) DO NOTHING;
