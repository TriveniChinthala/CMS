import { agentKeys } from "../queryKeys";
import { it } from "node:test";
import assert from "node:assert/strict";
import {
  claimEligible,
  findProposals,
  importAllowed,
  importBody,
  importOutcome,
  initialRows,
  piProposalReviewable,
  type Proposal,
} from "./importModel";
import { pollInterval, type Job, type Result } from "../types";
const source = {
  claim_id: "source-id-42",
  import_eligibility: "eligible",
  blocking_reasons: [],
  pending_reasons: [],
  draft: {
    claimText: "Original",
    claimType: "safety",
    piLinks: [{ pi_section_id: 4, page_reference: "p2" }],
    pairedClaimIds: [5],
  },
};
const p: Proposal = {
  kind: "claims",
  path: ["dynamic", "formatted"],
  value: {
    status: "draft_payload_only",
    import_executed: false,
    overall_eligibility: "eligible",
    drafts: [source],
  },
};
const caps = {
  manage: false,
  run: true,
  approve: false,
  import_claims: true,
  import_pi_sections: true,
};
it("discovers nested shapes independently of workflow/tool names", () => {
  assert.deepEqual(
    findProposals({ dynamic: { formatted: p.value } }).map((v) => v.path),
    [["dynamic", "formatted"]],
  );
});
it("preserves claim source identity, checksum and exact result path", () => {
  const rows = initialRows(p);
  rows[0]!.selected = true;
  rows[0]!.text = "Reviewed";
  const b = importBody(p, rows, "a".repeat(64)) as any;
  assert.equal(b.items[0].client_id, "source-id-42");
  // Policy C3: no edits before import; the draft text is sent as proposed.
  assert.equal(b.items[0].claim_text, "Original");
  assert.equal(b.items[0].claim_type, "safety");
  assert.deepEqual(b.items[0].paired_with_client_ids, []);
  assert.equal(b.items[0].submit, undefined);
  assert.deepEqual(b.items[0].pi_section_links, source.draft.piLinks);
  assert.deepEqual(b.result_path, p.path);
  assert.equal(b.confirm_count, 1);
});
it("requires explicit nonempty selection", () =>
  assert.throws(() => importBody(p, initialRows(p), "a".repeat(64)), /Select/));
it("rejects blocked/pending and duplicate claim identities", () => {
  assert.equal(
    claimEligible({ ...source, pending_reasons: ["approval"] }, [source]),
    false,
  );
  assert.equal(claimEligible(source, [source, source]), false);
  const rows = initialRows(p);
  rows[0]!.selected = true;
  assert.throws(
    () =>
      importBody(
        { ...p, value: { ...p.value, overall_eligibility: "blocked" } },
        rows,
        "a".repeat(64),
      ),
    /blocked/,
  );
});
it("preserves original PI indices despite selected-row order and edits", () => {
  const pi: Proposal = {
    path: ["sections_output"],
    kind: "pi-sections",
    value: {
      overall_eligibility: "eligible",
      sections: [0, 1, 2].map((i) => ({
        section_id: `s${i}`,
        title: `Section ${i}`,
        content: `Original ${i}`,
      })),
    },
  };
  const rows = initialRows(pi).reverse();
  rows[0]!.selected = true;
  rows[0]!.text = "Reviewed PI";
  const b = importBody(pi, rows, "a".repeat(64), 12) as any;
  assert.deepEqual(b.source_indices, [2]);
  // Policy C3: the extracted content is imported unchanged.
  assert.equal(b.sections[0].content, "Original 2");
  assert.equal(b.sections[0].section_name, "Section 2");
  assert.equal(b.confirm_count, 1);
  assert.equal(b.pi_document_id, 12);
});
it("blocks import while waiting approval, after replay, without permission or checksum", () => {
  const job = { status: "COMPLETED" } as Job;
  const result = {
    outcome: "COMPLETED",
    import_status: "pending",
    result_sha256: "a".repeat(64),
  } as Result;
  assert.equal(importAllowed(job, result, caps, "claims"), true);
  for (const status of ["WAITING_APPROVAL", "RUNNING", "FAILED"])
    assert.equal(
      importAllowed({ ...job, status }, result, caps, "claims"),
      false,
    );
  assert.equal(
    importAllowed(
      job,
      { ...result, import_status: "imported" },
      caps,
      "claims",
    ),
    false,
  );
  assert.equal(
    importAllowed(job, result, { ...caps, import_claims: false }, "claims"),
    false,
  );
  assert.equal(
    importAllowed(job, { ...result, result_sha256: null }, caps, "claims"),
    false,
  );
  assert.equal(
    importAllowed({ ...job, status: "DONE" }, result, caps, "claims"),
    true,
  );
});
it("does not allow pairing with unselected proposals", () => {
  const rows = initialRows(p);
  rows[0]!.selected = true;
  rows[0]!.batch = ["not-selected"];
  assert.throws(() => importBody(p, rows, "a".repeat(64)), /selected claim/);
});
it("stops polling at every terminal state and continues during approval/resume", () => {
  for (const s of [
    "COMPLETED",
    "DONE",
    "FAILED",
    "REJECTED",
    "EXPIRED",
    "CANCELLED",
  ])
    assert.equal(pollInterval(s), false);
  for (const s of ["PENDING", "RUNNING", "WAITING_APPROVAL", "RESUMING"])
    assert.equal(pollInterval(s), 5000);
});

it("separates shared query caches by tenant and authenticated user", () => {
  assert.notDeepEqual(
    agentKeys.job({ tenantId: 1, userId: 1 }, "same-job"),
    agentKeys.job({ tenantId: 2, userId: 1 }, "same-job"),
  );
  assert.notDeepEqual(
    agentKeys.approvals({ tenantId: 1, userId: 1 }),
    agentKeys.approvals({ tenantId: 1, userId: 2 }),
  );
});

it("discovers proposals inside array-valued outputs with exact index paths", () =>
  assert.deepEqual(
    findProposals({ outputs: [{ formatted: p.value }] }).map((v) => v.path),
    [["outputs", "0", "formatted"]],
  ));

it("admits a validated pending PI result for per-section review only (C7)", () => {
  const sections = [{ section_id: "s0", title: "Posology", content: "Take one." }];
  const pending = (validated: boolean): Proposal => ({
    path: [],
    kind: "pi-sections",
    value: {
      overall_eligibility: "pending",
      pi_validation: { validated, review_required: true },
      sections,
    },
  });
  assert.equal(piProposalReviewable(pending(true).value), true);
  assert.equal(piProposalReviewable(pending(false).value), false);
  assert.equal(
    piProposalReviewable({ overall_eligibility: "blocked", pi_validation: { validated: true, review_required: true } }),
    false,
  );
  const rows = initialRows(pending(true));
  rows[0]!.selected = true;
  const body = importBody(pending(true), rows, "a".repeat(64), 3) as any;
  assert.deepEqual(body.sections, [{ section_name: "Posology", section_code: null, content: "Take one." }]);
  assert.throws(() => importBody(pending(false), rows, "a".repeat(64), 3), /blocked or pending/);
  // Claims never use the PI exception.
  assert.throws(
    () => importBody({ ...p, value: { ...p.value, overall_eligibility: "pending", pi_validation: { validated: true, review_required: true } } }, (() => { const r = initialRows(p); r[0]!.selected = true; return r; })(), "a".repeat(64)),
    /blocked or pending/,
  );
});
it("summarises a confirmed import, including PI sections skipped as existing", () => {
  assert.equal(
    importOutcome({ requested: 2, created: [{ id: 9 }], skipped: [{ section_name: "Posology", reason: "already_exists" }] }),
    "1 section created; 1 skipped because a section with that name already exists.",
  );
  assert.equal(
    importOutcome({ requested: 2, created: [], skipped: [{ reason: "duplicate_in_request" }, { reason: "already_exists" }] }),
    "0 sections created; 1 skipped because a section with that name already exists; 1 skipped as repeated in this import.",
  );
  assert.equal(importOutcome({ requested: 3, results: [{ ok: true }, { ok: true }, { ok: true }] }), "3 claim drafts created.");
  assert.equal(importOutcome(null), "Import recorded.");
});
