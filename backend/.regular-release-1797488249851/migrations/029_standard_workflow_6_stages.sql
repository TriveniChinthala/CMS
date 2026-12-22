-- Step 26: Restructure Hetero Standard Promo Workflow (lifecycle_id=1) from 4 to 6 stages.
-- Inserts 2 new stages (Marketing Lead Brief, Designer Iteration), renames the existing
-- "Therapy Lead Briefing" to "Marketing Lead Review", renumbers order_index, and updates
-- transitions accordingly. Idempotent — re-running this migration is a no-op.
--
-- IMPORTANT — document_transitions are NOT remapped because stage IDs are preserved:
--   stage id 1 stays "Job Intake"
--   stage id 2 was "Therapy Lead Briefing" → now "Marketing Lead Review" (same conceptual
--     surface — the marketing lead's review step)
--   stage id 3 stays "Medical Content Approval"
--   stage id 4 stays "Final Approval"
--   NEW stage ids (next AUTOINCREMENT) added for "Marketing Lead Brief" (order 1) and
--     "Designer Iteration" (order 2)
-- Existing documents at stage 2 (formerly Therapy Lead Briefing) thus correctly land in
-- "Marketing Lead Review" (per spec: "Old stage 2 → New stage 4") — no UPDATE needed.
--
-- NOTE — the templates/promovault-hetero-demo-dataset.json file is NOT updated by this
-- migration; new tenants seeded from that template would currently still get the 4-stage
-- shape. Future TODO when a non-Sciagen tenant is added.

-- 1. Rename existing stage 2 + push it to order_index 3
UPDATE stages
   SET name = 'Marketing Lead Review',
       slug = 'marketing-lead-review',
       order_index = 3,
       sla_days = 3
 WHERE tenant_id = 1 AND lifecycle_id = 1 AND slug = 'therapy-lead-briefing';

-- 2. Push trailing stages
UPDATE stages SET order_index = 4
 WHERE tenant_id = 1 AND lifecycle_id = 1 AND slug = 'medical-content-approval';

UPDATE stages SET order_index = 5
 WHERE tenant_id = 1 AND lifecycle_id = 1 AND slug = 'final-approval';

-- 3. Insert new Marketing Lead Brief stage (order_index 1, therapy-lead-marketing role)
INSERT INTO stages (
  tenant_id, lifecycle_id, slug, name, order_index, owner_role_id, sla_days,
  is_medical_review, issues_approval_code, applies_watermark, requires_esignature,
  requires_assets_before_entry, requires_claims_before_entry
)
SELECT 1, 1, 'marketing-lead-brief', 'Marketing Lead Brief', 1,
       (SELECT id FROM roles WHERE tenant_id = 1 AND slug = 'therapy-lead-marketing'),
       5, 0, 0, 0, 0, 0, 0
 WHERE NOT EXISTS (
   SELECT 1 FROM stages WHERE tenant_id = 1 AND lifecycle_id = 1 AND slug = 'marketing-lead-brief'
 );

-- 4. Insert new Designer Iteration stage (order_index 2, designer role)
INSERT INTO stages (
  tenant_id, lifecycle_id, slug, name, order_index, owner_role_id, sla_days,
  is_medical_review, issues_approval_code, applies_watermark, requires_esignature,
  requires_assets_before_entry, requires_claims_before_entry
)
SELECT 1, 1, 'designer-iteration', 'Designer Iteration', 2,
       (SELECT id FROM roles WHERE tenant_id = 1 AND slug = 'designer'),
       6, 0, 0, 0, 0, 0, 0
 WHERE NOT EXISTS (
   SELECT 1 FROM stages WHERE tenant_id = 1 AND lifecycle_id = 1 AND slug = 'designer-iteration'
 );

-- 5. Update existing transitions
-- 5a. "Submit" (1 → 2) becomes "Submit Brief" (1 → marketing-lead-brief)
UPDATE transitions
   SET to_stage_id = (SELECT id FROM stages WHERE tenant_id = 1 AND lifecycle_id = 1 AND slug = 'marketing-lead-brief'),
       action_label = 'Submit Brief'
 WHERE tenant_id = 1 AND lifecycle_id = 1
   AND from_stage_id = 1
   AND action_label IN ('Submit', 'Submit Brief');

-- 5b. "Send Back" (3 → 2) becomes "Send Back to Marketing"
UPDATE transitions
   SET action_label = 'Send Back to Marketing'
 WHERE tenant_id = 1 AND lifecycle_id = 1
   AND from_stage_id = 3 AND to_stage_id = 2
   AND action_label IN ('Send Back', 'Send Back to Marketing');

-- 5c. "Approve" (3 → 4) becomes "Approve for Final Sign-off"
UPDATE transitions
   SET action_label = 'Approve for Final Sign-off'
 WHERE tenant_id = 1 AND lifecycle_id = 1
   AND from_stage_id = 3 AND to_stage_id = 4
   AND action_label IN ('Approve', 'Approve for Final Sign-off');

-- 5d. "Reject" (4 → 2) now targets stage 3 (Medical Content Approval per spec "Stage 6 → Stage 5")
UPDATE transitions
   SET to_stage_id = 3
 WHERE tenant_id = 1 AND lifecycle_id = 1
   AND from_stage_id = 4 AND action_label = 'Reject';

-- 6. New transitions (NOT EXISTS guards for idempotence)
-- 6a. Marketing Lead Brief → Designer Iteration: "Send to Designer" (forward, therapy-lead-marketing)
INSERT INTO transitions (
  tenant_id, lifecycle_id, from_stage_id, to_stage_id, action_label, action_type,
  required_role_id, require_comment, require_esignature
)
SELECT 1, 1,
       (SELECT id FROM stages WHERE tenant_id = 1 AND lifecycle_id = 1 AND slug = 'marketing-lead-brief'),
       (SELECT id FROM stages WHERE tenant_id = 1 AND lifecycle_id = 1 AND slug = 'designer-iteration'),
       'Send to Designer', 'forward',
       (SELECT id FROM roles WHERE tenant_id = 1 AND slug = 'therapy-lead-marketing'),
       1, 0
 WHERE NOT EXISTS (
   SELECT 1 FROM transitions
    WHERE tenant_id = 1 AND lifecycle_id = 1 AND action_label = 'Send to Designer'
      AND from_stage_id = (SELECT id FROM stages WHERE tenant_id = 1 AND lifecycle_id = 1 AND slug = 'marketing-lead-brief')
 );

-- 6b. Designer Iteration → Marketing Lead Review (stage 2): "Send for Marketing Review" (forward, designer)
INSERT INTO transitions (
  tenant_id, lifecycle_id, from_stage_id, to_stage_id, action_label, action_type,
  required_role_id, require_comment, require_esignature
)
SELECT 1, 1,
       (SELECT id FROM stages WHERE tenant_id = 1 AND lifecycle_id = 1 AND slug = 'designer-iteration'),
       2,
       'Send for Marketing Review', 'forward',
       (SELECT id FROM roles WHERE tenant_id = 1 AND slug = 'designer'),
       1, 0
 WHERE NOT EXISTS (
   SELECT 1 FROM transitions
    WHERE tenant_id = 1 AND lifecycle_id = 1 AND action_label = 'Send for Marketing Review'
      AND to_stage_id = 2
 );

-- 6c. Marketing Lead Review (2) → Designer Iteration: "Send Back to Designer" (send_back, therapy-lead-marketing)
INSERT INTO transitions (
  tenant_id, lifecycle_id, from_stage_id, to_stage_id, action_label, action_type,
  required_role_id, require_comment, require_esignature
)
SELECT 1, 1,
       2,
       (SELECT id FROM stages WHERE tenant_id = 1 AND lifecycle_id = 1 AND slug = 'designer-iteration'),
       'Send Back to Designer', 'send_back',
       (SELECT id FROM roles WHERE tenant_id = 1 AND slug = 'therapy-lead-marketing'),
       1, 0
 WHERE NOT EXISTS (
   SELECT 1 FROM transitions
    WHERE tenant_id = 1 AND lifecycle_id = 1 AND action_label = 'Send Back to Designer'
      AND from_stage_id = 2
 );

-- 6d. Medical Content Approval (3) → Designer Iteration: "Send Back to Designer (Design issue)"
INSERT INTO transitions (
  tenant_id, lifecycle_id, from_stage_id, to_stage_id, action_label, action_type,
  required_role_id, require_comment, require_esignature
)
SELECT 1, 1,
       3,
       (SELECT id FROM stages WHERE tenant_id = 1 AND lifecycle_id = 1 AND slug = 'designer-iteration'),
       'Send Back to Designer (Design issue)', 'send_back',
       (SELECT id FROM roles WHERE tenant_id = 1 AND slug = 'medical-reviewer'),
       1, 0
 WHERE NOT EXISTS (
   SELECT 1 FROM transitions
    WHERE tenant_id = 1 AND lifecycle_id = 1 AND action_label = 'Send Back to Designer (Design issue)'
      AND from_stage_id = 3
 );
