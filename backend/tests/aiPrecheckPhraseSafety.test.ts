import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import type { Db } from "../src/db/pg/index.js";
import {
  seedInnovationFixture, resetDb, makeDocument, linkClaim, TENANT_ID,
  type InnovationFixture,
} from "./helpers/innovationFixture.js";
import { ensureBaselineTerminologyRules } from "../src/services/terminologyRules.js";
import {
  runPhraseSafetyCheck, getSafetySummary,
  type PromoPass, type SafetyPass,
} from "../src/services/ai/phrase-safety-agent.js";
import { listFindings, getRun } from "../src/services/ai/precheck-store.js";
import { isAiAvailable } from "../src/services/aiClient.js";
import { validateFairBalance, FairBalanceViolationError } from "../src/services/fairBalance.js";

// ---------------------------------------------------------------------------
// AI Feature 3 — phrase assessment + safety completeness.
//
// The single most important thing this suite guards is the boundary between
// the AI-ESTIMATED fair balance signal and the REAL enforced Fair Balance gate
// in services/fairBalance.ts. Several tests exist purely to prove the estimate
// never becomes a gate and never softens the real one.
//
// Same LLM discipline as Feature 2: the model passes are injected seams here,
// and one opt-in real end-to-end call (RUN_REAL_LLM_TESTS=1) proves the live
// wiring.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb: Db = makeDb(pool);
let fx: InnovationFixture;
let tdb: TenantDb;

const REAL_LLM = process.env.RUN_REAL_LLM_TESTS === "1";

const promoStub = (items: Record<string, unknown>[] = []): PromoPass =>
  async () => ({ items, model: "stub-model", parsed: true });

const safetyStub = (object: Record<string, unknown> | null, parsed = true): SafetyPass =>
  async () => ({ object, model: "stub-model", parsed });

const NO_PASSES = { promoPass: null, safetyPass: null } as const;

describe("AI pre-review — phrase assessment and safety completeness", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    await resetDb(pool);
    fx = await seedInnovationFixture(appDb);
    await ensureBaselineTerminologyRules(appDb);
    tdb = getTenantDb(appDb, TENANT_ID);

    // A real PI for brand Alpha, so the safety pass has something to compare to.
    const piId = Number((await tdb.run(
      `INSERT INTO pi_documents (brand_id, country_code, version, status)
       VALUES (?, 'IN', '3.0', 'active')`,
      [fx.brands.alpha],
    )).lastInsertRowid);
    const section = async (name: string, content: string, ordinal: number) =>
      tdb.run(
        "INSERT INTO pi_sections (pi_document_id, section_name, content, ordinal) VALUES (?, ?, ?, ?)",
        [piId, name, content, ordinal],
      );
    await section("Contraindications", "Hypersensitivity to alphacillin or any excipient.", 1);
    await section("Warnings and Precautions", "Risk of ketoacidosis. Monitor renal function.", 2);
    await section("Adverse Reactions", "Nausea (8%), headache (6%), dizziness (5%).", 3);
  });

  after(async () => {
    await resetDb(pool);
    await pool.end();
  });

  it("maps a promotional-language reply into findings with verified locations", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "Alpha: the only choice for your patients",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
      targetCountry: "IN",
    });
    const result = await runPhraseSafetyCheck(appDb, TENANT_ID, docId, fx.users.medical, {
      includeAssets: false,
      promoPass: promoStub([
        {
          type: "promotional_language",
          original: "the only choice",
          explanation: "Absolute claim.",
          regulatory_reference: "21 CFR 202.1(e)(6)(i)",
          suggested: "an option demonstrated in clinical trials",
          location: "[DESCRIPTION:body]",
          severity: "error",
        },
        { type: "Emotional Manipulation", original: "for your patients", explanation: "Identity appeal.", severity: "low" },
        { type: "totally-made-up", original: "Alpha", explanation: "x", severity: "warning" },
        { type: "off_label", explanation: "no original text" },
      ]),
      safetyPass: safetyStub(null, false),
    });

    assert.equal(result.summary.promotional_findings, 3, "the entry with no `original` must be dropped");
    const findings = await listFindings(tdb, docId);
    const only = findings.find((f) => f.original_text === "the only choice")!;
    assert.equal(only.finding_type, "promotional_language");
    assert.equal(only.severity, "error");
    // Model claimed [DESCRIPTION:body]; the text is actually in the title.
    assert.equal(only.location, "Title");
    assert.ok(only.explanation!.includes("21 CFR 202.1(e)(6)(i)"), "the regulatory reference must survive");
    assert.equal(only.suggested_text, "an option demonstrated in clinical trials");

    // "Emotional Manipulation" -> emotional_manipulation, "low" -> info.
    const emo = findings.find((f) => f.original_text === "for your patients")!;
    assert.equal(emo.finding_type, "emotional_manipulation");
    assert.equal(emo.severity, "info");

    // An unrecognised category falls back to the generic one rather than
    // inventing a new finding_type nobody's UI knows how to label.
    const unknown = findings.find((f) => f.original_text === "Alpha")!;
    assert.equal(unknown.finding_type, "promotional_language");

    const run = await getRun(tdb, result.run_id);
    assert.equal(run!.run_type, "phrase_safety");
    assert.equal(run!.status, "completed");
  });

  it("turns missing safety elements into findings and cites the PI section", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "Alpha works",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
      targetCountry: "IN",
    });
    const result = await runPhraseSafetyCheck(appDb, TENANT_ID, docId, fx.users.medical, {
      includeAssets: false,
      promoPass: promoStub([]),
      safetyPass: safetyStub({
        safety_completeness_score: 35,
        missing_safety_elements: [
          { element: "Contraindications", pi_section: "Contraindications", pi_text: "Hypersensitivity to alphacillin.", severity: "error" },
          { element: "Common adverse reactions", pi_section: "Adverse Reactions", pi_text: "Nausea (8%)", severity: "warning" },
          { element: "", pi_section: "Nowhere", severity: "error" },
          "not an object",
        ],
        indication_accuracy: { matches_approved_indication: true, notes: "Matches." },
        fair_balance_estimate: { score: 41, ratio: "1:4 risk to benefit", assessment: "Benefit dominates the visible copy." },
      }),
    });

    assert.equal(result.summary.safety_completeness_score, 35);
    assert.equal(result.summary.missing_safety_elements, 2, "a nameless element and a non-object must be dropped");
    assert.deepEqual(result.results.pi_sections_considered, [
      "Contraindications", "Warnings and Precautions", "Adverse Reactions",
    ]);

    const findings = await listFindings(tdb, docId, { findingType: "missing_safety_element" });
    assert.equal(findings.length, 2);
    const contra = findings.find((f) => f.original_text === "Contraindications")!;
    assert.equal(contra.severity, "error");
    assert.equal(contra.location, "PI: Contraindications");
    assert.equal(contra.suggested_text, "Hypersensitivity to alphacillin.");
    assert.match(contra.explanation!, /PI section "Contraindications"/);
  });

  it("raises an error finding when the stated indication does not match the PI", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "Alpha for paediatric use",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
    });
    await runPhraseSafetyCheck(appDb, TENANT_ID, docId, fx.users.medical, {
      includeAssets: false,
      promoPass: promoStub([]),
      safetyPass: safetyStub({
        safety_completeness_score: 60,
        missing_safety_elements: [],
        indication_accuracy: { matches_approved_indication: false, notes: "Paediatric use is not in the approved indication." },
        fair_balance_estimate: { score: 50 },
      }),
    });
    const [finding] = await listFindings(tdb, docId, { findingType: "indication_accuracy" });
    assert.ok(finding);
    assert.equal(finding!.severity, "error");
    assert.match(finding!.original_text, /Paediatric use/);
  });

  // -------------------------------------------------------------------------
  // The estimate / gate boundary
  // -------------------------------------------------------------------------

  it("stores the fair balance ESTIMATE in the run, and never as a finding", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "Alpha efficacy overview",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
    });
    const result = await runPhraseSafetyCheck(appDb, TENANT_ID, docId, fx.users.medical, {
      includeAssets: false,
      promoPass: promoStub([]),
      safetyPass: safetyStub({
        safety_completeness_score: 80,
        missing_safety_elements: [],
        indication_accuracy: { matches_approved_indication: true, notes: null },
        fair_balance_estimate: { score: 140, ratio: "1:2", assessment: "Reasonably balanced." },
      }),
    });

    const fb = result.results.fair_balance_estimate;
    assert.equal(fb.is_ai_estimate, true, "the estimate must always carry its own caveat flag");
    assert.equal(fb.score, 100, "scores are clamped to 0-100");
    assert.equal(fb.ratio, "1:2");
    assert.match(fb.note, /NOT the enforced Fair Balance check/);

    // No finding is emitted for it: a fair-balance row in the findings list
    // would read as the enforced gate having failed.
    const findings = await listFindings(tdb, docId);
    assert.equal(
      findings.some((f) => /fair.?balance/i.test(f.finding_type) || /fair.?balance/i.test(f.original_text)),
      false,
      "the AI fair-balance estimate leaked into the findings list",
    );

    // It is not written onto the document either.
    const doc = await tdb.get<Record<string, unknown>>("SELECT * FROM documents WHERE id = ?", [docId]);
    assert.equal(
      Object.keys(doc!).some((k) => k.includes("fair_balance")),
      false,
      "the estimate must not be denormalised onto the document",
    );
  });

  it("reports the REAL enforced gate alongside the estimate, and they disagree independently", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "Alpha efficacy, no safety pairing",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
    });
    // Link the efficacy claim WITHOUT its canonically paired safety claim: the
    // enforced gate is now violated for real.
    await linkClaim(tdb, docId, fx.claims.efficacyAlpha, fx.users.author);

    await runPhraseSafetyCheck(appDb, TENANT_ID, docId, fx.users.medical, {
      includeAssets: false,
      promoPass: promoStub([]),
      // The model is deliberately optimistic here — a high AI estimate next to
      // a genuinely failing enforced gate is exactly the case a reviewer must
      // not be able to misread.
      safetyPass: safetyStub({
        safety_completeness_score: 95,
        missing_safety_elements: [],
        indication_accuracy: { matches_approved_indication: true, notes: null },
        fair_balance_estimate: { score: 92, ratio: "1:1", assessment: "Looks well balanced." },
      }),
    });

    const summary = await getSafetySummary(tdb, docId);
    assert.equal(summary.fair_balance_estimate!.score, 92);
    assert.equal(summary.fair_balance_estimate!.is_ai_estimate, true);

    assert.equal(summary.enforced_fair_balance.satisfied, false, "the real gate must report the violation");
    assert.equal(summary.enforced_fair_balance.violations.length, 1);
    assert.equal(summary.enforced_fair_balance.violations[0]!.efficacy_claim_id, fx.claims.efficacyAlpha);
    assert.equal(summary.enforced_fair_balance.violations[0]!.missing_paired_claims[0]!.id, fx.claims.safetyAlpha);
    assert.match(summary.enforced_fair_balance.description, /blocks the move into/);

    // And the real validator still throws for this document — reading the
    // summary did not "resolve" anything.
    await assert.rejects(() => validateFairBalance(tdb, docId), FairBalanceViolationError);

    // Linking the paired safety claim satisfies the real gate, with no new AI run.
    await linkClaim(tdb, docId, fx.claims.safetyAlpha, fx.users.author);
    const after = await getSafetySummary(tdb, docId);
    assert.equal(after.enforced_fair_balance.satisfied, true);
    assert.equal(after.enforced_fair_balance.violations.length, 0);
    assert.equal(after.fair_balance_estimate!.score, 92, "the estimate is unchanged — the two are independent");
  });

  it("returns an enforced-gate state even for a document with no AI run at all", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "Never pre-reviewed",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
    });
    const summary = await getSafetySummary(tdb, docId);
    assert.equal(summary.latest_run_id, null);
    assert.equal(summary.fair_balance_estimate, null);
    assert.equal(summary.safety_completeness_score, null);
    assert.equal(summary.enforced_fair_balance.satisfied, true, "no claims linked means nothing to violate");
  });

  // -------------------------------------------------------------------------
  // Degradation
  // -------------------------------------------------------------------------

  it("degrades to an ai_unavailable run with no findings when there is no API key", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "The best and safest option",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
    });
    const result = await runPhraseSafetyCheck(appDb, TENANT_ID, docId, fx.users.medical, {
      includeAssets: false,
      ...NO_PASSES,
    });
    assert.equal(result.status, "ai_unavailable");
    assert.equal(result.summary.ai_unavailable, true);
    assert.equal(result.summary.total_findings, 0);
    assert.equal(result.results.fair_balance_estimate.score, null);
    // Unlike Feature 2, this agent has no deterministic half — every one of its
    // assessments is a model judgement — so zero findings is the correct
    // degraded outcome, and the run still exists to say so.
    const run = await getRun(tdb, result.run_id);
    assert.equal(run!.status, "ai_unavailable");
  });

  it("survives an unparseable safety reply without losing the promotional findings", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "A revolutionary leap",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
    });
    const result = await runPhraseSafetyCheck(appDb, TENANT_ID, docId, fx.users.medical, {
      includeAssets: false,
      promoPass: promoStub([{ type: "promotional_language", original: "revolutionary leap", explanation: "Superlative.", severity: "warning" }]),
      safetyPass: safetyStub(null, false),
    });
    assert.equal(result.status, "completed");
    assert.equal(result.summary.ai_response_unparseable, true);
    assert.equal(result.summary.promotional_findings, 1);
    assert.equal(result.summary.safety_completeness_score, null);
  });

  it("survives a safety pass that throws", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "Another document",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
    });
    const result = await runPhraseSafetyCheck(appDb, TENANT_ID, docId, fx.users.medical, {
      includeAssets: false,
      promoPass: promoStub([]),
      safetyPass: async () => { throw new Error("upstream 529"); },
    });
    assert.equal(result.status, "completed");
    assert.equal(result.summary.ai_response_unparseable, true);
  });
});

// ---------------------------------------------------------------------------
// REAL model call — opt-in, one per feature. Spends real tokens.
// ---------------------------------------------------------------------------
describe("AI phrase/safety — real end-to-end model call", { skip: !REAL_LLM }, () => {
  const realPool = new pg.Pool({ connectionString: TEST_URL, max: 2, connectionTimeoutMillis: 3000 });
  const realDb = makeDb(realPool);
  let realFx: InnovationFixture;

  before(async () => {
    await ensurePgMigrations(realPool);
    await resetDb(realPool);
    realFx = await seedInnovationFixture(realDb);
    await ensureBaselineTerminologyRules(realDb);
    const rtdb = getTenantDb(realDb, TENANT_ID);
    const piId = Number((await rtdb.run(
      "INSERT INTO pi_documents (brand_id, country_code, version, status) VALUES (?, 'IN', '3.0', 'active')",
      [realFx.brands.alpha],
    )).lastInsertRowid);
    await rtdb.run(
      "INSERT INTO pi_sections (pi_document_id, section_name, content, ordinal) VALUES (?, 'Contraindications', ?, 1)",
      [piId, "Hypersensitivity to alphacillin or any excipient."],
    );
    await rtdb.run(
      "INSERT INTO pi_sections (pi_document_id, section_name, content, ordinal) VALUES (?, 'Adverse Reactions', ?, 2)",
      [piId, "Nausea (8%), headache (6%), dizziness (5%)."],
    );
  });

  after(async () => {
    await resetDb(realPool);
    await realPool.end();
  });

  it("reaches the real model for both assessments and parses both replies", async () => {
    assert.equal(isAiAvailable(), true, "this test needs a real ANTHROPIC_API_KEY");
    const rtdb = getTenantDb(realDb, TENANT_ID);
    const docId = await makeDocument(rtdb, realFx, {
      title: "Alpha: the best and safest therapy — act now",
      stageId: realFx.stages.draft,
      createdBy: realFx.users.author,
      brandId: realFx.brands.alpha,
      targetCountry: "IN",
    });
    await rtdb.run(
      "UPDATE document_versions SET data_json = ? WHERE document_id = ?",
      [JSON.stringify({
        body: "Alpha is proven superior to every alternative and is completely well tolerated with no meaningful downsides. "
          + "Ask for Alpha today before stocks run out. One physician called it life-changing.",
      }), docId],
    );

    const result = await runPhraseSafetyCheck(realDb, TENANT_ID, docId, realFx.users.medical, {
      includeAssets: false,
    });

    assert.equal(result.status, "completed");
    assert.equal(result.summary.ai_unavailable, false);
    assert.equal(result.summary.ai_response_unparseable, false, "a model reply did not parse even after the strict retry");
    assert.ok(result.summary.promotional_findings > 0, "the model found nothing in deliberately non-compliant copy");
    assert.ok(
      typeof result.summary.safety_completeness_score === "number",
      "the safety pass returned no score",
    );
    assert.equal(result.results.fair_balance_estimate.is_ai_estimate, true);
    assert.ok(result.results.pi_sections_considered.length === 2);

    const run = await getRun(rtdb, result.run_id);
    assert.ok(run!.model_used);

    // Whatever the model says, the real gate is still evaluated separately and
    // reported beside it.
    const summary = await getSafetySummary(rtdb, docId);
    assert.equal(summary.enforced_fair_balance.satisfied, true, "no claims linked, so nothing to violate");
    assert.match(summary.enforced_fair_balance.description, /Enforced rule/);
  });
});
