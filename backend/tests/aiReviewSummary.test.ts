import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import type { Db } from "../src/db/pg/index.js";
import {
  seedInnovationFixture, resetDb, makeDocument, makeTransition, linkClaim, TENANT_ID,
  type InnovationFixture,
} from "./helpers/innovationFixture.js";
import { ensureBaselineTerminologyRules } from "../src/services/terminologyRules.js";
import { buildDocumentContext, summariseReviewRounds, renderContextForPrompt } from "../src/services/ai/document-context.js";
import {
  computeComplexity, complexityInputsFor, generateReviewSummary, getOrGenerateReviewSummary,
  getReviewSummary, isSummaryStale, refreshReviewSummarySafely,
  type SummaryPass, type ComplexityInputs,
} from "../src/services/ai/review-summary.js";
import { runSpellingGrammarCheck } from "../src/services/ai/spelling-grammar-agent.js";
import { isAiAvailable } from "../src/services/aiClient.js";

// ---------------------------------------------------------------------------
// AI Feature 5 — reviewer summary + complexity rating.
//
// The complexity score is the half that must be exactly right: it is what the
// My Tasks queue badges and triages by, it must be reproducible, and it has to
// keep working with no API key at all. It is therefore tested as a pure
// function, exhaustively.
//
// The previous-round context gets its own hard-edged tests. It reads
// document_transitions, which carries two kinds of row that are NOT what they
// look like — parallel-review sub-decisions (not stage moves at all) and
// emergency bypasses (real moves, but the stage was never reviewed). That is
// the same bug class already fixed in insights.ts / my-tasks.ts / expiry.ts.
//
// One opt-in real model call (RUN_REAL_LLM_TESTS=1) proves the live wiring.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb: Db = makeDb(pool);
let fx: InnovationFixture;
let tdb: TenantDb;

const REAL_LLM = process.env.RUN_REAL_LLM_TESTS === "1";

const summaryStub = (object: Record<string, unknown> | null, parsed = true): SummaryPass =>
  async () => ({ object, model: "stub-model", parsed });

const capturingSummaryPass = (sink: { system?: string; prompt?: string }): SummaryPass =>
  async ({ system, prompt }) => {
    sink.system = system; sink.prompt = prompt;
    return { object: { summary: "ok" }, model: "stub-model", parsed: true };
  };

const BASE: ComplexityInputs = {
  claimsCount: 0,
  comparativeClaimsCount: 0,
  countryCount: 1,
  contentTypeLabel: null,
  reviewRound: 1,
  precheckErrorCount: 0,
  productAgeYears: 10,
};

// ---------------------------------------------------------------------------
// Deterministic complexity scoring — pure, no DB, no model
// ---------------------------------------------------------------------------

describe("computeComplexity", () => {
  it("bands a trivial document as low, with the spec's time estimate", () => {
    const r = computeComplexity(BASE);
    assert.equal(r.rating, "low");
    assert.ok(r.score <= 33);
    assert.equal(r.estimated_review_minutes, 20);
  });

  it("maps the three bands to their time estimates at the exact boundaries", () => {
    // The banding is what a reviewer plans their day around, so the boundaries
    // are asserted directly. Content type is the dial: it is the one factor
    // with a known exact contribution for a given label, and BASE contributes
    // nothing else, so `score` is fully determined here.
    const scoreOf = (claims: number, comparative: number, countries: number) =>
      computeComplexity({
        ...BASE, contentTypeLabel: "Internal Training", // exactly 2 points
        claimsCount: claims, comparativeClaimsCount: comparative, countryCount: countries,
      });

    // 2 (content) + 20 (10 claims) + 10 (1 comparative) + 0 = 32 -> low
    const low = scoreOf(10, 1, 1);
    assert.equal(low.score, 32);
    assert.equal(low.rating, "low");
    assert.equal(low.estimated_review_minutes, 20);

    // 2 + 20 + 10 + 5 (2 markets) = 37 -> medium
    const medium = scoreOf(10, 1, 2);
    assert.equal(medium.score, 37);
    assert.equal(medium.rating, "medium");
    assert.equal(medium.estimated_review_minutes, 45);

    // 2 + 20 + 20 + 15 (4 markets) = 57, plus 15 pre-check errors = 72 -> high
    const high = computeComplexity({
      ...BASE, contentTypeLabel: "Internal Training",
      claimsCount: 10, comparativeClaimsCount: 2, countryCount: 4, precheckErrorCount: 5,
    });
    assert.equal(high.score, 72);
    assert.equal(high.rating, "high");
    assert.equal(high.estimated_review_minutes, 90);
  });

  it("caps every individual factor so no single input can dominate", () => {
    assert.equal(
      computeComplexity({ ...BASE, claimsCount: 500 }).factors.find((f) => f.factor === "claims_count")!.points,
      20,
    );
    assert.equal(
      computeComplexity({ ...BASE, comparativeClaimsCount: 50 }).factors.find((f) => f.factor === "comparative_claims")!.points,
      20,
    );
    assert.equal(
      computeComplexity({ ...BASE, countryCount: 40 }).factors.find((f) => f.factor === "country_count")!.points,
      15,
    );
    assert.equal(
      computeComplexity({ ...BASE, reviewRound: 12 }).factors.find((f) => f.factor === "review_round")!.points,
      15,
    );
    assert.equal(
      computeComplexity({ ...BASE, precheckErrorCount: 99 }).factors.find((f) => f.factor === "precheck_errors")!.points,
      15,
    );
  });

  it("caps the total at 100 when every factor is maxed", () => {
    const r = computeComplexity({
      claimsCount: 100,
      comparativeClaimsCount: 20,
      countryCount: 12,
      contentTypeLabel: "Journal Advertising",
      reviewRound: 6,
      precheckErrorCount: 30,
      productAgeYears: 0.2,
    });
    assert.equal(r.score, 100);
    assert.equal(r.rating, "high");
  });

  it("scores a single market at zero and each extra market at 5", () => {
    assert.equal(computeComplexity({ ...BASE, countryCount: 1 }).factors.some((f) => f.factor === "country_count"), false);
    assert.equal(
      computeComplexity({ ...BASE, countryCount: 3 }).factors.find((f) => f.factor === "country_count")!.points,
      10,
    );
  });

  it("weights content types by real regulatory scrutiny", () => {
    const pts = (label: string | null) =>
      computeComplexity({ ...BASE, contentTypeLabel: label }).factors.find((f) => f.factor === "content_type")!.points;
    assert.equal(pts("Journal Advertising"), 15);
    assert.equal(pts("Patient Brochure"), 12); // brochure -> HCP detailing bucket
    assert.equal(pts("Internal Training Deck"), 2);
    assert.equal(pts("Something Unclassified"), 5, "an unknown type still gets a baseline, not zero");
    assert.equal(pts(null), 5);
  });

  it("scores a brand-new product highest and an established one at zero", () => {
    const pts = (years: number | null) =>
      computeComplexity({ ...BASE, productAgeYears: years }).factors.find((f) => f.factor === "product_age")?.points ?? 0;
    assert.equal(pts(0.4), 15);
    assert.equal(pts(2), 8);
    assert.equal(pts(9), 0);
    assert.equal(pts(null), 0);
  });

  it("is reproducible — the same inputs always give the same score", () => {
    const inputs = { ...BASE, claimsCount: 7, comparativeClaimsCount: 1, countryCount: 3, reviewRound: 2 };
    const a = computeComplexity(inputs);
    const b = computeComplexity(inputs);
    assert.deepEqual(a, b);
  });

  it("orders factors by contribution so the UI can explain the score", () => {
    const r = computeComplexity({ ...BASE, claimsCount: 10, countryCount: 2, precheckErrorCount: 1 });
    const points = r.factors.map((f) => f.points);
    assert.deepEqual(points, [...points].sort((x, y) => y - x));
    assert.equal(r.score, points.reduce((a, b) => a + b, 0));
    for (const f of r.factors) assert.ok(f.detail.length > 0, `${f.factor} has no explanation`);
  });
});

// ---------------------------------------------------------------------------
// Previous-round context — the document_transitions filtering bug class
// ---------------------------------------------------------------------------

describe("summariseReviewRounds", () => {
  const move = (over: Partial<Parameters<typeof summariseReviewRounds>[0][number]>) => ({
    from_stage: "Draft", to_stage: "Medical Review",
    from_order: 0, to_order: 2, to_is_review: 1,
    performed_by: "Ann", performed_at: "2026-03-01 09:00:00",
    comment: null, is_emergency_bypass: false,
    ...over,
  });

  it("counts rounds from send-backs, not from every move", () => {
    const r = summariseReviewRounds([
      move({ from_stage: "Draft", to_stage: "Brand Review", from_order: 0, to_order: 1, to_is_review: 0 }),
      move({ from_stage: "Brand Review", to_stage: "Medical Review", from_order: 1, to_order: 2 }),
    ]);
    assert.equal(r.round, 1, "two forward moves is still round 1");
    assert.equal(r.send_backs.length, 0);
  });

  it("records each send-back with its reviewer comment", () => {
    const r = summariseReviewRounds([
      move({ from_stage: "Draft", to_stage: "Medical Review", from_order: 0, to_order: 2, performed_at: "2026-03-01 09:00:00" }),
      move({
        from_stage: "Medical Review", to_stage: "Draft", from_order: 2, to_order: 0, to_is_review: 0,
        performed_at: "2026-03-03 09:00:00", comment: "Fix the dosage table.", performed_by: "Dr. Mehta",
      }),
      move({ from_stage: "Draft", to_stage: "Medical Review", from_order: 0, to_order: 2, performed_at: "2026-03-05 09:00:00" }),
    ]);
    assert.equal(r.round, 2);
    assert.equal(r.send_backs.length, 1);
    assert.equal(r.send_backs[0]!.comment, "Fix the dosage table.");
    assert.equal(r.send_backs[0]!.by, "Dr. Mehta");
    assert.equal(r.send_backs[0]!.from_stage, "Medical Review");
  });

  it("averages only completed review-stage occupancies", () => {
    const r = summariseReviewRounds([
      // Enters Medical Review on the 1st, leaves on the 3rd -> 2 days.
      move({ performed_at: "2026-03-01 00:00:00" }),
      move({
        from_stage: "Medical Review", to_stage: "Regulatory Review",
        from_order: 2, to_order: 3, to_is_review: 1, performed_at: "2026-03-03 00:00:00",
      }),
      // Enters Regulatory Review on the 3rd, leaves on the 7th -> 4 days.
      move({
        from_stage: "Regulatory Review", to_stage: "Approved",
        from_order: 3, to_order: 4, to_is_review: 0, performed_at: "2026-03-07 00:00:00",
      }),
    ]);
    assert.equal(r.average_days_in_review_stage, 3, "(2 + 4) / 2");
    assert.equal(r.bypassed_occupancies, 0);
  });

  it("EXCLUDES an occupancy that ended in an emergency bypass from the average", () => {
    // A force-advanced stage was never reviewed. Counting its near-zero
    // occupancy would report a review speed nobody achieved — the same reason
    // velocity-engine.ts and sla-predictor.ts exclude bypasses from durations.
    const withBypass = summariseReviewRounds([
      move({ performed_at: "2026-03-01 00:00:00" }),
      move({
        from_stage: "Medical Review", to_stage: "Regulatory Review",
        from_order: 2, to_order: 3, to_is_review: 1,
        performed_at: "2026-03-01 00:10:00", is_emergency_bypass: true,
      }),
      move({
        from_stage: "Regulatory Review", to_stage: "Approved",
        from_order: 3, to_order: 4, to_is_review: 0, performed_at: "2026-03-05 00:00:00",
      }),
    ]);
    assert.equal(withBypass.bypassed_occupancies, 1);
    assert.equal(
      withBypass.average_days_in_review_stage, 4,
      "only the genuinely reviewed Regulatory Review occupancy should count",
    );

    // The bypass is still a REAL stage move: it is not erased from the record.
    assert.equal(withBypass.round, 1);
  });

  it("reports no average at all when every occupancy was bypassed", () => {
    const r = summariseReviewRounds([
      move({ performed_at: "2026-03-01 00:00:00" }),
      move({
        from_stage: "Medical Review", to_stage: "Approved",
        from_order: 2, to_order: 4, to_is_review: 0,
        performed_at: "2026-03-01 00:05:00", is_emergency_bypass: true,
      }),
    ]);
    assert.equal(r.average_days_in_review_stage, null, "a fabricated average is worse than none");
    assert.equal(r.bypassed_occupancies, 1);
  });

  it("does not count a still-open occupancy", () => {
    const r = summariseReviewRounds([move({ performed_at: "2026-03-01 00:00:00" })]);
    assert.equal(r.average_days_in_review_stage, null, "the document is still sitting in the stage");
  });
});

// ---------------------------------------------------------------------------
// DB-backed
// ---------------------------------------------------------------------------

describe("reviewer summary — context, generation, staleness and degradation", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    await resetDb(pool);
    fx = await seedInnovationFixture(appDb);
    await ensureBaselineTerminologyRules(appDb);
    tdb = getTenantDb(appDb, TENANT_ID);

    // The shared fixture builds its stages without the is_*_review flags (it
    // was written for features that do not read them). The review-round
    // duration logic keys off exactly those flags, so they are set here rather
    // than changing a fixture six other suites depend on.
    await tdb.run("UPDATE stages SET is_medical_review = 1 WHERE id = ?", [fx.stages.medicalReview]);
    await tdb.run("UPDATE stages SET is_regulatory_review = 1 WHERE id = ?", [fx.stages.regulatoryReview]);
  });

  after(async () => {
    await resetDb(pool);
    await pool.end();
  });

  it("EXCLUDES parallel-review sub-decisions from the document's round history", async () => {
    // A parallel sub-decision has from_stage_id = to_stage_id and a non-null
    // parallel_assignment_id. The document did NOT move. Counting one would
    // produce a phantom "Medical Review -> Medical Review" entry that a model
    // would then narrate as a real review round.
    const docId = await makeDocument(tdb, fx, {
      title: "Parallel review document",
      stageId: fx.stages.medicalReview,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
    });
    const assignmentId = Number((await tdb.run(
      `INSERT INTO parallel_review_assignments
         (document_id, stage_id, reviewer_role_id, reviewer_user_id, is_mandatory, status)
       VALUES (?, ?, ?, ?, true, 'approved')`,
      [docId, fx.stages.medicalReview, fx.roles.medical, fx.users.medical],
    )).lastInsertRowid);

    await makeTransition(tdb, {
      documentId: docId, transitionId: fx.transitions.draftToBrand,
      fromStageId: fx.stages.draft, toStageId: fx.stages.brandReview,
      performedBy: fx.users.author, performedAt: "2026-03-01 09:00:00",
    });
    // Two parallel sub-decisions recorded at the same stage — noise, not moves.
    for (const at of ["2026-03-02 09:00:00", "2026-03-02 10:00:00"]) {
      await makeTransition(tdb, {
        documentId: docId, transitionId: fx.transitions.brandToMedical,
        fromStageId: fx.stages.medicalReview, toStageId: fx.stages.medicalReview,
        performedBy: fx.users.medical, performedAt: at,
        parallelAssignmentId: assignmentId,
      });
    }

    const ctx = await buildDocumentContext(tdb, TENANT_ID, docId);
    assert.equal(ctx.workflow_history.length, 1, "only the one real stage move should appear");
    assert.equal(ctx.workflow_history[0]!.from_stage, "Draft");
    assert.equal(
      ctx.workflow_history.some((h) => h.from_stage === h.to_stage), false,
      "a parallel sub-decision leaked into the history a model reads",
    );
    assert.equal(ctx.review_rounds.round, 1, "parallel sub-decisions must not inflate the round count");
    assert.equal(ctx.review_rounds.send_backs.length, 0);

    // ...and it must not inflate the complexity score either.
    const inputs = await complexityInputsFor(tdb, ctx);
    assert.equal(inputs.reviewRound, 1);
  });

  it("counts a real send-back as a new round and feeds it into the complexity score", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "Sent back twice",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
    });
    await makeTransition(tdb, {
      documentId: docId, transitionId: fx.transitions.draftToBrand,
      fromStageId: fx.stages.draft, toStageId: fx.stages.brandReview,
      performedBy: fx.users.author, performedAt: "2026-03-01 09:00:00",
    });
    await makeTransition(tdb, {
      documentId: docId, transitionId: fx.transitions.brandToDraft,
      fromStageId: fx.stages.brandReview, toStageId: fx.stages.draft,
      performedBy: fx.users.brandManager, performedAt: "2026-03-02 09:00:00",
    });

    const ctx = await buildDocumentContext(tdb, TENANT_ID, docId);
    assert.equal(ctx.review_rounds.round, 2);
    assert.equal(ctx.review_rounds.send_backs.length, 1);
    assert.equal(ctx.workflow_history.some((h) => h.is_send_back), true);

    const inputs = await complexityInputsFor(tdb, ctx);
    assert.equal(inputs.reviewRound, 2);
    const scored = computeComplexity(inputs);
    assert.ok(
      scored.factors.some((f) => f.factor === "review_round" && f.points === 7),
      "a second round should add its 7 points",
    );
  });

  it("flags an emergency bypass in the history rather than hiding it", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "Force-advanced document",
      stageId: fx.stages.approved,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
    });
    await makeTransition(tdb, {
      documentId: docId, transitionId: fx.transitions.draftToBrand,
      fromStageId: fx.stages.draft, toStageId: fx.stages.medicalReview,
      performedBy: fx.users.author, performedAt: "2026-03-01 09:00:00",
    });
    await makeTransition(tdb, {
      documentId: docId, transitionId: fx.transitions.medicalToRegulatory,
      fromStageId: fx.stages.medicalReview, toStageId: fx.stages.regulatoryReview,
      performedBy: fx.users.admin, performedAt: "2026-03-01 09:20:00",
      isEmergencyBypass: true,
    });

    const ctx = await buildDocumentContext(tdb, TENANT_ID, docId);
    assert.equal(ctx.workflow_history.some((h) => h.is_emergency_bypass), true);
    assert.equal(ctx.review_rounds.bypassed_occupancies, 1);
    assert.equal(
      ctx.review_rounds.average_days_in_review_stage, null,
      "the bypassed occupancy must not become a 20-minute 'review'",
    );

    const block = renderContextForPrompt(ctx);
    assert.match(block, /EMERGENCY BYPASS — stage force-advanced, not reviewed/);
    assert.match(block, /excluded from that average/);
  });

  it("generates and upserts exactly one summary row per document", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "Alpha journal advertisement",
      stageId: fx.stages.medicalReview,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
      documentTypeId: fx.contentTypes.printAdvertising,
      targetCountry: "IN",
      countriesJson: JSON.stringify(["US"]),
    });
    await linkClaim(tdb, docId, fx.claims.efficacyAlpha, fx.users.author);
    await linkClaim(tdb, docId, fx.claims.differentiatorAlpha, fx.users.author);

    const first = await generateReviewSummary(appDb, TENANT_ID, docId, {
      summaryPass: summaryStub({
        summary: "An HCP journal advertisement for Alpha.",
        key_claims: [`Claim #${fx.claims.efficacyAlpha}: Alpha achieves high clinical cure rates.`],
        key_safety_points: ["Check the ISI placement."],
        compliance_concerns: ["A comparative claim is linked with no head-to-head citation."],
        reviewer_focus_areas: ["Substantiation of the differentiator claim"],
        previous_review_context: null,
        complexity_notes: "Most of the time will go on the comparative claim.",
      }),
    });

    assert.match(first.summary.summary_text, /HCP journal advertisement/);
    assert.match(first.summary.summary_text, /Most of the time will go on/, "complexity notes are appended");
    assert.equal(first.summary.key_claims.length, 1);
    assert.equal(first.summary.compliance_concerns.length, 1);
    assert.equal(first.summary.reviewer_focus_areas.length, 1);
    assert.equal(first.summary.model_used, "stub-model");
    assert.equal(first.summary.ai_unavailable, false);
    assert.ok(first.summary.tokens_used && first.summary.tokens_used > 0);

    // The deterministic half: a multi-country journal ad with a comparative claim.
    assert.equal(first.complexity.rating, first.summary.complexity_rating);
    assert.equal(first.complexity.score, first.summary.complexity_score);
    assert.ok(first.summary.complexity_factors.some((f) => f.factor === "comparative_claims"));
    assert.ok(first.summary.complexity_factors.some((f) => f.factor === "country_count"));
    assert.ok(first.summary.estimated_review_minutes! > 0);

    const second = await generateReviewSummary(appDb, TENANT_ID, docId, {
      summaryPass: summaryStub({ summary: "Regenerated." }),
    });
    assert.equal(second.summary.id, first.summary.id, "UNIQUE(document_id) — one row, upserted");
    assert.match(second.summary.summary_text, /Regenerated/);
    assert.equal(
      second.summary.complexity_score, first.summary.complexity_score,
      "the deterministic score is stable across regenerations",
    );

    const rowCount = await tdb.get<{ n: string | number }>(
      "SELECT COUNT(*) AS n FROM ai_review_summaries WHERE document_id = ?", [docId],
    );
    assert.equal(Number(rowCount!.n), 1);
  });

  it("sends the deterministic score to the model but does not let it be overwritten", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "Score authority",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
    });
    const sink: { system?: string; prompt?: string } = {};
    const captured = await generateReviewSummary(appDb, TENANT_ID, docId, {
      summaryPass: capturingSummaryPass(sink),
    });
    assert.match(sink.system!, new RegExp(`complexity score of ${captured.complexity.score}/100`));
    assert.match(sink.system!, /Do not restate or/);
    assert.match(sink.prompt!, /## PREVIOUS REVIEW ROUNDS/);

    // A model that returns its own complexity fields cannot move the number.
    const hijack = await generateReviewSummary(appDb, TENANT_ID, docId, {
      summaryPass: summaryStub({
        summary: "x",
        complexity_rating: "high",
        complexity_score: 99,
        estimated_review_minutes: 999,
      }),
    });
    assert.equal(hijack.summary.complexity_score, captured.complexity.score);
    assert.equal(hijack.summary.complexity_rating, captured.complexity.rating);
    assert.notEqual(hijack.summary.estimated_review_minutes, 999);
  });

  it("still produces a usable row with no API key — the deterministic half is real work", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "No key document",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
      documentTypeId: fx.contentTypes.printAdvertising,
    });
    await linkClaim(tdb, docId, fx.claims.efficacyAlpha, fx.users.author);

    const r = await generateReviewSummary(appDb, TENANT_ID, docId, { summaryPass: null });
    assert.equal(r.ai_unavailable, true);
    assert.equal(r.summary.ai_unavailable, true);
    assert.match(r.summary.summary_text, /AI features require API key configuration/);
    assert.equal(r.summary.model_used, null);
    assert.deepEqual(r.summary.key_claims, []);
    // The part that still works:
    assert.ok(r.summary.complexity_score > 0);
    assert.ok(["low", "medium", "high"].includes(r.summary.complexity_rating));
    assert.ok(r.summary.complexity_factors.length > 0);
    assert.ok(r.summary.estimated_review_minutes! > 0);
  });

  it("keeps the complexity rating when the model reply is unparseable", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "Unparseable reply",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
    });
    const r = await generateReviewSummary(appDb, TENANT_ID, docId, { summaryPass: summaryStub(null, false) });
    assert.equal(r.ai_unavailable, false);
    assert.match(r.summary.summary_text, /No written briefing could be generated/);
    assert.ok(r.summary.complexity_factors.length > 0);
  });

  it("keeps the complexity rating when the model call throws", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "Throwing model",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
    });
    const r = await generateReviewSummary(appDb, TENANT_ID, docId, {
      summaryPass: async () => { throw new Error("upstream 529"); },
    });
    assert.ok(r.summary.complexity_score >= 0);
    assert.match(r.summary.summary_text, /No written briefing could be generated/);
  });

  it("serves the cached briefing while it is fresh and regenerates once it is not", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "Cache behaviour",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
    });
    let calls = 0;
    const counting: SummaryPass = async () => {
      calls++;
      return { object: { summary: `generation ${calls}` }, model: "stub-model", parsed: true };
    };

    const a = await getOrGenerateReviewSummary(appDb, TENANT_ID, docId, { summaryPass: counting });
    assert.equal(a.regenerated, true);
    assert.equal(calls, 1);

    const b = await getOrGenerateReviewSummary(appDb, TENANT_ID, docId, { summaryPass: counting });
    assert.equal(b.regenerated, false, "an unchanged document must reuse the cached briefing");
    assert.equal(calls, 1);
    assert.equal(b.summary.complexity_score, a.summary.complexity_score);

    // Touching the document invalidates it.
    await tdb.run("UPDATE documents SET updated_at = ? WHERE id = ?", ["2027-01-01 00:00:00", docId]);
    const c = await getOrGenerateReviewSummary(appDb, TENANT_ID, docId, { summaryPass: counting });
    assert.equal(c.regenerated, true);
    assert.equal(calls, 2);
    assert.match(c.summary.summary_text, /generation 2/);

    // force always regenerates.
    const d = await getOrGenerateReviewSummary(appDb, TENANT_ID, docId, { summaryPass: counting, force: true });
    assert.equal(d.regenerated, true);
    assert.equal(calls, 3);
  });

  it("treats a briefing as stale when the document changed, or when it is old and touched since", () => {
    const fresh = { generated_at: "2026-09-15T10:00:00Z", document_updated_at: "2026-09-15 09:00:00" };
    assert.equal(isSummaryStale(fresh, "2026-09-15 09:00:00", new Date("2026-09-15T11:00:00Z")), false);
    assert.equal(
      isSummaryStale(fresh, "2026-09-15 09:30:00", new Date("2026-09-15T11:00:00Z")), true,
      "a changed document invalidates immediately",
    );
    // Over 24h old, and the document was modified after it was generated.
    assert.equal(
      isSummaryStale(
        { generated_at: "2026-09-10T10:00:00Z", document_updated_at: "2026-09-12 09:00:00" },
        "2026-09-12 09:00:00",
        new Date("2026-09-15T11:00:00Z"),
      ),
      true,
    );
    // Over 24h old but untouched since — still usable.
    assert.equal(
      isSummaryStale(
        { generated_at: "2026-09-14T10:00:00Z", document_updated_at: "2026-09-01 09:00:00" },
        "2026-09-01 09:00:00",
        new Date("2026-09-15T11:00:00Z"),
      ),
      false,
    );
  });

  it("feeds open error-level pre-check findings into the complexity score", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "The safe, guaranteed cure",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
    });
    // The deterministic terminology half only — no model call.
    await runSpellingGrammarCheck(appDb, TENANT_ID, docId, fx.users.author, {
      includeAssets: false, languagePass: null,
    });
    const ctx = await buildDocumentContext(tdb, TENANT_ID, docId);
    const inputs = await complexityInputsFor(tdb, ctx);
    assert.ok(inputs.precheckErrorCount >= 3, "safe/guaranteed/cure are error-level prohibited terms");
    const scored = computeComplexity(inputs);
    assert.ok(scored.factors.some((f) => f.factor === "precheck_errors" && f.points > 0));
  });

  it("surfaces the complexity rating on the My Tasks queue rows", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "Queued for medical review",
      stageId: fx.stages.medicalReview,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
      documentTypeId: fx.contentTypes.printAdvertising,
    });
    await generateReviewSummary(appDb, TENANT_ID, docId, { summaryPass: summaryStub({ summary: "x" }) });

    // The exact LEFT JOIN the my-tasks query uses, asserted here because there
    // is no route/HTTP test harness in this repo.
    const row = await tdb.get<{ complexity_rating: string | null; complexity_score: number | null; estimated_review_minutes: number | null }>(
      `SELECT ars.complexity_rating, ars.complexity_score, ars.estimated_review_minutes
         FROM documents d
         JOIN stages s ON s.id = d.current_stage_id
         LEFT JOIN ai_review_summaries ars ON ars.document_id = d.id
        WHERE d.id = ?`,
      [docId],
    );
    assert.ok(row);
    assert.ok(["low", "medium", "high"].includes(row!.complexity_rating!));
    assert.ok(row!.complexity_score! >= 0);
    assert.ok(row!.estimated_review_minutes! > 0);

    // A document with no summary yet must still come back from that join.
    const otherId = await makeDocument(tdb, fx, {
      title: "Never summarised",
      stageId: fx.stages.medicalReview,
      createdBy: fx.users.author,
    });
    const nullRow = await tdb.get<{ complexity_rating: string | null }>(
      `SELECT ars.complexity_rating
         FROM documents d
         LEFT JOIN ai_review_summaries ars ON ars.document_id = d.id
        WHERE d.id = ?`,
      [otherId],
    );
    assert.ok(nullRow, "the LEFT JOIN must not drop documents without a summary");
    assert.equal(nullRow!.complexity_rating, null);
  });

  it("only auto-refreshes the briefing on entry to a REVIEW stage", async () => {
    // The auto-refresh spends model tokens, so it must not fire on every hop.
    // With no API key configured it returns early regardless, so the assertion
    // that matters here is the stage gate: a non-review destination writes
    // nothing even when the refresh is invoked.
    const docId = await makeDocument(tdb, fx, {
      title: "Stage-gated refresh",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
    });
    await refreshReviewSummarySafely(appDb, TENANT_ID, docId, fx.stages.brandReview);
    assert.equal(
      await getReviewSummary(tdb, docId), undefined,
      "Brand Review is not flagged as a review stage — no briefing should have been generated",
    );
    // It must also never throw, whatever it decides.
    await refreshReviewSummarySafely(appDb, TENANT_ID, docId, 999_999);
    await refreshReviewSummarySafely(appDb, TENANT_ID, docId, fx.stages.medicalReview);
  });

  it("reads back a stored summary with its arrays and factors intact", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "Round trip",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
    });
    await generateReviewSummary(appDb, TENANT_ID, docId, {
      summaryPass: summaryStub({
        summary: "Round trip test.",
        key_claims: ['Claim #1: text with "quotes" and, a comma'],
        key_safety_points: ["a", "b"],
        compliance_concerns: [],
        reviewer_focus_areas: ["c"],
        previous_review_context: "Sent back once for dosage wording.",
      }),
    });
    const stored = await getReviewSummary(tdb, docId);
    assert.ok(stored);
    assert.deepEqual(stored!.key_claims, ['Claim #1: text with "quotes" and, a comma']);
    assert.deepEqual(stored!.key_safety_points, ["a", "b"]);
    assert.deepEqual(stored!.compliance_concerns, []);
    assert.deepEqual(stored!.reviewer_focus_areas, ["c"]);
    assert.equal(stored!.previous_review_context, "Sent back once for dosage wording.");
    assert.ok(Array.isArray(stored!.complexity_factors));
    assert.ok(stored!.complexity_factors.every((f) => typeof f.points === "number"));
  });
});

// ---------------------------------------------------------------------------
// REAL model call — opt-in, one per feature.
// ---------------------------------------------------------------------------
describe("AI reviewer summary — real end-to-end model call", { skip: !REAL_LLM }, () => {
  const realPool = new pg.Pool({ connectionString: TEST_URL, max: 2, connectionTimeoutMillis: 3000 });
  const realDb = makeDb(realPool);
  let realFx: InnovationFixture;
  let docId: number;

  before(async () => {
    await ensurePgMigrations(realPool);
    await resetDb(realPool);
    realFx = await seedInnovationFixture(realDb);
    await ensureBaselineTerminologyRules(realDb);
    const rtdb = getTenantDb(realDb, TENANT_ID);
    docId = await makeDocument(rtdb, realFx, {
      title: "Alpha journal advertisement",
      stageId: realFx.stages.medicalReview,
      createdBy: realFx.users.author,
      brandId: realFx.brands.alpha,
      documentTypeId: realFx.contentTypes.printAdvertising,
      targetCountry: "IN",
    });
    await linkClaim(rtdb, docId, realFx.claims.efficacyAlpha, realFx.users.author);
    await linkClaim(rtdb, docId, realFx.claims.differentiatorAlpha, realFx.users.author);
    await makeTransition(rtdb, {
      documentId: docId, transitionId: realFx.transitions.brandToDraft,
      fromStageId: realFx.stages.brandReview, toStageId: realFx.stages.draft,
      performedBy: realFx.users.brandManager, performedAt: "2026-03-02 09:00:00",
    });
  });

  after(async () => {
    await resetDb(realPool);
    await realPool.end();
  });

  it("produces a real briefing, grounded in the document, beside the deterministic rating", async () => {
    assert.equal(isAiAvailable(), true, "this test needs a real ANTHROPIC_API_KEY");
    const result = await generateReviewSummary(realDb, TENANT_ID, docId);

    assert.equal(result.ai_unavailable, false);
    assert.ok(result.summary.model_used, "no model was recorded on the summary");
    assert.ok(
      result.summary.summary_text.length > 40,
      `expected a real briefing, got: ${result.summary.summary_text}`,
    );
    assert.equal(
      /AI features require API key|No written briefing could be generated/.test(result.summary.summary_text),
      false,
      "the model call did not actually produce a briefing",
    );
    assert.ok(result.summary.key_claims.length > 0, "the briefing cited no claims");

    // Grounding: a cited claim must be one the document actually links.
    const realClaimIds = [realFx.claims.efficacyAlpha, realFx.claims.differentiatorAlpha].map(String);
    assert.ok(
      result.summary.key_claims.some((c) => realClaimIds.some((id) => c.includes(id))),
      `key_claims did not reference a real linked claim id: ${result.summary.key_claims.join(" | ")}`,
    );

    // The deterministic half is unaffected by whatever the model said.
    assert.ok(["low", "medium", "high"].includes(result.summary.complexity_rating));
    assert.equal(result.summary.complexity_score, result.complexity.score);
    assert.ok(result.summary.complexity_factors.length > 0);
    assert.ok(result.summary.estimated_review_minutes! > 0);
    // The document was sent back once, so it is round 2 and the model was told so.
    assert.ok(
      result.summary.complexity_factors.some((f) => f.factor === "review_round"),
      "the send-back should have contributed a review_round factor",
    );
  });
});
