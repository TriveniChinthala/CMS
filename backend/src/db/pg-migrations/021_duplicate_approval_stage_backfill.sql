-- CMS-144: an approval code may only ever be issued on a transition that
-- also captures an e-signature (see performTransition's hard guard) -- but
-- nothing previously stopped TWO stages in the same forward path from both
-- being marked issues_approval_code/requires_esignature. Found live: a
-- "Regulatory Approval" stage minted a code and demanded a signature just to
-- receive a document from Medical Review, before the document ever reached
-- the real terminal "Approver" stage, which minted a second code again.
-- A stage that forwards into another approval-code stage is never correct --
-- it means the code/signature gate landed on a review handoff, not the real
-- approval. Backfill: strip the gate from the earlier stage in any such
-- pair, move it back to "In Review", and make sure the later (real
-- terminal) stage carries the watermark the pair was splitting between them.

-- Step 1 must run before step 2: it reads a.issues_approval_code, which
-- step 2 clears.

-- Step 1: the later stage in each such pair is the real terminal gate --
-- make sure it actually applies the watermark (the pair was often split
-- with the watermark left on the wrong one).
UPDATE stages b
   SET applies_watermark = 1
  FROM transitions t
  JOIN stages a ON a.id = t.from_stage_id
 WHERE t.to_stage_id = b.id
   AND t.action_type = 'forward'
   AND b.issues_approval_code = 1
   AND b.applies_watermark = 0
   AND a.issues_approval_code = 1
   AND a.id <> b.id;

-- Step 2: demote every stage that forwards into another approval-code stage
-- -- it's a review handoff, not the actual approval. Scalar subqueries (not
-- joins) for anything keyed off the target row itself -- Postgres won't let
-- UPDATE ... FROM chain a JOIN ON back to the table being updated.
UPDATE stages a
   SET issues_approval_code = 0,
       requires_esignature = 0,
       esign_meaning_required = 0,
       applies_watermark = 0,
       triggers_re_review = 0,
       document_state_id = (
         SELECT id FROM document_states WHERE tenant_id = a.tenant_id AND slug = 'in-review'
       )
  FROM transitions t
  JOIN stages b ON b.id = t.to_stage_id
 WHERE t.from_stage_id = a.id
   AND t.action_type = 'forward'
   AND a.issues_approval_code = 1
   AND b.issues_approval_code = 1
   AND a.id <> b.id
   AND a.document_state_id IN (
     SELECT id FROM document_states WHERE tenant_id = a.tenant_id AND slug = 'approved'
   );
