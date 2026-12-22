-- ---------------------------------------------------------------------------
-- 099 — A worked example of runtime routing conditions (F7), Hetero only
--
-- WHAT THE DATABASE ACTUALLY LOOKS LIKE, checked before this was written:
-- the Hetero tenant has ONE active lifecycle ("Standard", id 30 on the
-- development database) with two stages, Draft and Approved, and exactly ONE
-- transition between them. There is no "Medical Approval" or "Regulatory
-- Approval" stage to hang a conditional route off, so this seeds an ADDITIONAL
-- transition rather than putting a condition on the only path a document has.
--
-- That choice is the whole point: attaching a condition to the single existing
-- Draft -> Approved edge would mean any document that did not match could never
-- be approved at all. The seeded edge is purely additive — it appears in the
-- action list only for documents that satisfy its conditions, and the
-- unconditional "Approve" is untouched.
--
-- Conditions used (evaluated by services/workflow/condition-evaluator.ts):
--   content_type            is non_promotional
--   has_comparative_claims  is false
--
-- Both are AND-ed. A promotional piece, or anything carrying a comparative
-- claim, simply does not see this action — which is the behaviour to observe
-- when verifying that conditions_json is read at runtime.
--
-- Scoped by tenant slug rather than a literal id, and guarded by NOT EXISTS on
-- the action label so re-running changes nothing.
-- ---------------------------------------------------------------------------

INSERT INTO transitions
  (tenant_id, lifecycle_id, from_stage_id, to_stage_id,
   action_label, action_type, required_role_id,
   require_comment, require_esignature, conditions_json)
SELECT
  l.tenant_id,
  l.id,
  draft.id,
  approved.id,
  'Approve (Expedited — non-promotional, no comparative claims)',
  'forward',
  -- Same required role as the existing Draft -> Approved edge, so the expedited
  -- route is not accidentally open to people the normal one is closed to.
  (SELECT b.required_role_id FROM transitions b
    WHERE b.lifecycle_id = l.id AND b.from_stage_id = draft.id AND b.to_stage_id = approved.id
    ORDER BY b.id ASC LIMIT 1),
  0,
  -- The destination stage issues an approval code, so this edge must capture an
  -- e-signature. The lifecycle admin API refuses to save a transition that does
  -- not, and performTransition hard-rejects one at runtime; matching that here
  -- keeps the seeded row consistent with what the UI could have produced.
  1,
  '[{"field":"content_type","operator":"equals","value":"non_promotional"},{"field":"has_comparative_claims","operator":"is_false"}]'
FROM lifecycles l
JOIN tenants t      ON t.id = l.tenant_id AND t.slug = 'hetero'
JOIN stages draft   ON draft.lifecycle_id = l.id AND draft.slug = 'draft'
JOIN stages approved ON approved.lifecycle_id = l.id AND approved.slug = 'approved'
WHERE l.is_active = 1
  AND EXISTS (
    SELECT 1 FROM transitions b
     WHERE b.lifecycle_id = l.id AND b.from_stage_id = draft.id AND b.to_stage_id = approved.id
  )
  AND NOT EXISTS (
    SELECT 1 FROM transitions x
     WHERE x.lifecycle_id = l.id
       AND x.action_label = 'Approve (Expedited — non-promotional, no comparative claims)'
  );
