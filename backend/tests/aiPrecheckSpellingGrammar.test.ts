import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import type { Db } from "../src/db/pg/index.js";
import {
  seedInnovationFixture,
  resetDb,
  makeDocument,
  linkClaim,
  TENANT_ID,
  type InnovationFixture,
} from "./helpers/innovationFixture.js";
import { ensureBaselineTerminologyRules } from "../src/services/terminologyRules.js";
import { runSpellingGrammarCheck, type LanguagePass } from "../src/services/ai/spelling-grammar-agent.js";
import { isAutoPrecheckEnabled } from "../src/services/ai/precheck-trigger.js";
import { isAiAvailable } from "../src/services/aiClient.js";
import {
  listRuns, latestRun, listFindings, updateFindingStatus, getRun,
} from "../src/services/ai/precheck-store.js";
import {
  stripFences, tryParseJsonArray, tryParseJsonObject, asSeverity, asScore, asStringArray,
} from "../src/services/ai/llm-json.js";
import { gatherDocumentText, segmentAt, contextSnippet } from "../src/services/ai/document-content.js";
import { TEMPLATE_REGISTRY } from "../src/services/notifications.js";
import { TEMPLATE_TOKENS, DEFAULT_EDIT_TEMPLATES, sampleContext, isKnownEventType } from "../src/services/emailTemplates.js";

// ---------------------------------------------------------------------------
// AI Feature 2 — pre-review agent (spelling, grammar, terminology).
//
// LLM DISCIPLINE (matches the existing aiContentGenerator / aiLocalization
// tests): the deterministic half of this agent — text gathering with source
// markers, the terminology pass, run/finding persistence, response coercion,
// the notification wiring — is covered exhaustively here without a single
// model call. The model call path itself is covered by ONE opt-in real
// end-to-end test, gated on RUN_REAL_LLM_TESTS=1, because every run of it
// costs real money against a real account.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb: Db = makeDb(pool);
let fx: InnovationFixture;
let tdb: TenantDb;

const REAL_LLM = process.env.RUN_REAL_LLM_TESTS === "1";

/**
 * Canned model reply. Every non-real-LLM test injects one of these so that
 * `pnpm test` never spends tokens — this environment DOES have a working
 * ANTHROPIC_API_KEY, so without the seam each of these cases would make a live
 * billable call.
 */
const stubPass = (items: Record<string, unknown>[] = [], parsed = true): LanguagePass =>
  async () => ({ items, model: parsed ? "stub-model" : null, parsed });

/** Stands in for a model that returned prose the parser could not salvage. */
const unparseablePass: LanguagePass = async () => ({ items: [], model: "stub-model", parsed: false });

/** Stands in for a transport/API failure mid-run. */
const throwingPass: LanguagePass = async () => { throw new Error("upstream 529"); };

describe("llm-json coercion helpers", () => {
  it("strips markdown fences the model adds despite being told not to", () => {
    assert.equal(stripFences('```json\n[{"a":1}]\n```'), '[{"a":1}]');
    assert.equal(stripFences("```\n[]\n```"), "[]");
    assert.equal(stripFences('  [{"a":1}]  '), '[{"a":1}]');
  });

  it("parses a JSON array out of fences or surrounding prose", () => {
    assert.deepEqual(tryParseJsonArray('```json\n[{"type":"spelling"}]\n```'), [{ type: "spelling" }]);
    assert.deepEqual(tryParseJsonArray('Here you go:\n[{"type":"grammar"}]\nHope that helps'), [{ type: "grammar" }]);
    assert.deepEqual(tryParseJsonArray("[]"), []);
  });

  it("drops non-object array members rather than choking on them", () => {
    assert.deepEqual(tryParseJsonArray('[{"a":1}, "junk", 7, null]'), [{ a: 1 }]);
  });

  it("returns null (not a throw) for something that is not a JSON array", () => {
    assert.equal(tryParseJsonArray("I could not find any errors."), null);
    assert.equal(tryParseJsonArray('{"not":"an array"}'), null);
  });

  it("parses a JSON object out of fences or prose", () => {
    assert.deepEqual(tryParseJsonObject('```json\n{"score":80}\n```'), { score: 80 });
    assert.equal(tryParseJsonObject("[1,2,3]"), null);
  });

  it("maps the severity synonyms models actually reach for", () => {
    assert.equal(asSeverity("error"), "error");
    assert.equal(asSeverity("CRITICAL"), "error");
    assert.equal(asSeverity("moderate"), "warning");
    assert.equal(asSeverity("minor"), "info");
    assert.equal(asSeverity(undefined, "info"), "info");
    assert.equal(asSeverity("nonsense"), "warning");
  });

  it("clamps scores and tolerates string numbers", () => {
    assert.equal(asScore(140), 100);
    assert.equal(asScore(-3), 0);
    assert.equal(asScore("72.6"), 73);
    assert.equal(asScore("not a number"), null);
  });

  it("normalises a string array, including objects with a text field", () => {
    assert.deepEqual(asStringArray(["a", "  b  ", "", 5, { text: "c" }]), ["a", "b", "c"]);
    assert.deepEqual(asStringArray("not an array"), []);
  });
});

describe("AI pre-review — spelling, grammar and terminology", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    await resetDb(pool);
    fx = await seedInnovationFixture(appDb);
    await ensureBaselineTerminologyRules(appDb);
    tdb = getTenantDb(appDb, TENANT_ID);
  });

  after(async () => {
    await resetDb(pool);
    await pool.end();
  });

  it("gathers document text with verifiable source markers", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "Alpha in cardiology",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
    });
    await tdb.run(
      "UPDATE document_versions SET data_json = ? WHERE document_id = ?",
      [JSON.stringify({ headline: "Once daily dosing", pages: 4, empty: "  ", body: "Backed by phase 3 data." }), docId],
    );
    await linkClaim(tdb, docId, fx.claims.efficacyAlpha, fx.users.author);

    const dt = await gatherDocumentText(tdb, TENANT_ID, docId, { includeAssets: false });
    assert.ok(dt.combined.includes("[TITLE]"));
    assert.ok(dt.combined.includes("[DESCRIPTION:headline]"));
    assert.ok(dt.combined.includes(`[CLAIM:${fx.claims.efficacyAlpha}]`));
    // Numbers and blank strings are not text and contribute no segment.
    assert.equal(dt.combined.includes("[DESCRIPTION:pages]"), false);
    assert.equal(dt.combined.includes("[DESCRIPTION:empty]"), false);

    const at = dt.combined.indexOf("Once daily dosing");
    assert.equal(segmentAt(dt, at)?.location, 'Field "headline"');
    assert.equal(segmentAt(dt, dt.combined.indexOf("Alpha in cardiology"))?.location, "Title");
    const claimSeg = dt.segments.find((s) => s.source === "claim")!;
    assert.equal(claimSeg.claimId, fx.claims.efficacyAlpha);

    const snippet = contextSnippet(dt.combined, at, at + 17);
    assert.ok(snippet.includes("Once daily dosing"));
  });

  it("runs the deterministic terminology half with no API key and records the run", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "The safe, guaranteed cure",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
      targetCountry: "IN",
    });

    // `languagePass: null` is exactly the state a deployment with no
    // ANTHROPIC_API_KEY is in. (Deleting the env var would not work: the config
    // module reads it once at import, and aiClient memoises its client — which
    // is also why this test env, where a real key IS configured, would
    // otherwise make a live billable call here.)
    const result = await runSpellingGrammarCheck(appDb, TENANT_ID, docId, fx.users.author, {
      includeAssets: false,
      languagePass: null,
    });

    // Degrades, never throws: the run is recorded, the deterministic half still
    // produced every finding, and the caller is told the model did not run.
    assert.equal(result.status, "ai_unavailable");
    assert.equal(result.summary.ai_unavailable, true);
    assert.equal(result.summary.spelling_errors, 0);
    assert.equal(result.summary.grammar_errors, 0);
    assert.ok(result.summary.prohibited_terms >= 3, "safe/guaranteed/cure should all be flagged");

    const findings = await listFindings(tdb, docId);
    const prohibited = findings.filter((f) => f.finding_type === "prohibited_term");
    const flagged = new Set(prohibited.map((f) => f.original_text.toLowerCase()));
    assert.ok(flagged.has("safe"));
    assert.ok(flagged.has("guaranteed"));
    assert.ok(flagged.has("cure"));
    // Every terminology finding carries the rule that produced it, its reason
    // and its location — that is what makes it auditable.
    for (const f of prohibited) {
      assert.ok(f.terminology_rule_id != null, `${f.original_text} has no rule id`);
      assert.ok(f.explanation && f.explanation.length > 0);
      assert.equal(f.location, "Title");
      assert.equal(f.status, "open");
    }
    const safeFinding = prohibited.find((f) => f.original_text.toLowerCase() === "safe")!;
    assert.equal(safeFinding.suggested_text, "well-tolerated");

    const run = await getRun(tdb, result.run_id);
    assert.equal(run!.run_type, "spelling_grammar");
    assert.equal(run!.document_id, docId);
    assert.equal(run!.triggered_by, "manual");
    assert.equal(run!.status, "ai_unavailable");
    assert.ok((run!.duration_ms ?? 0) >= 0);
    assert.ok((run!.summary as Record<string, unknown>).total_findings);
  });

  it("turns a model reply into findings with a VERIFIED location, not the model's claim about one", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "Alpha in cardiology",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
    });
    await tdb.run(
      "UPDATE document_versions SET data_json = ? WHERE document_id = ?",
      [JSON.stringify({ body: "Patients recieve once-daily dosing." }), docId],
    );

    const result = await runSpellingGrammarCheck(appDb, TENANT_ID, docId, fx.users.author, {
      includeAssets: false,
      languagePass: stubPass([
        { type: "spelling", original: "recieve", suggested: "receive", explanation: "Misspelling.", location: "[TITLE]", severity: "critical" },
        { type: "not-a-real-type", original: "Patients recieve", suggested: "Patients receive", severity: "moderate" },
        { type: "spelling", suggested: "nothing" },                 // no `original` — unusable, dropped
        { type: "grammar", original: "nowhere in the document", suggested: "x" },
      ]),
    });

    assert.equal(result.status, "completed");
    assert.equal(result.summary.spelling_errors, 1, "the entry with no `original` must be dropped");
    assert.equal(result.summary.grammar_errors, 2, "an unknown type falls back to grammar");

    const findings = await listFindings(tdb, docId);
    const recieve = findings.find((f) => f.original_text === "recieve")!;
    // The model SAID [TITLE]; the text actually lives in the body field, and
    // the agent trusts the text it can find over the model's assertion.
    assert.equal(recieve.location, 'Field "body"');
    assert.equal(recieve.severity, "error", "'critical' should map to 'error'");
    assert.equal(recieve.suggested_text, "receive");
    assert.ok(recieve.context_snippet?.includes("recieve"));
    assert.equal(recieve.terminology_rule_id, null);

    // Text the model quoted that does not exist in the document keeps no
    // fabricated location and no snippet, rather than pointing somewhere wrong.
    const phantom = findings.find((f) => f.original_text === "nowhere in the document")!;
    assert.equal(phantom.location, null);
    assert.equal(phantom.context_snippet, null);

    const run = await getRun(tdb, result.run_id);
    assert.equal(run!.model_used, "stub-model");
  });

  it("keeps the terminology findings when the model reply cannot be parsed", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "A guaranteed cure",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
    });
    const result = await runSpellingGrammarCheck(appDb, TENANT_ID, docId, fx.users.author, {
      includeAssets: false,
      languagePass: unparseablePass,
    });
    assert.equal(result.status, "completed");
    assert.equal(result.summary.ai_response_unparseable, true);
    assert.ok(result.summary.prohibited_terms >= 2);
    assert.ok((await listFindings(tdb, docId)).length >= 2);
  });

  it("keeps the terminology findings when the model call throws outright", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "A miracle cure",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
    });
    const result = await runSpellingGrammarCheck(appDb, TENANT_ID, docId, fx.users.author, {
      includeAssets: false,
      languagePass: throwingPass,
    });
    assert.equal(result.status, "completed", "a transport failure must not lose the deterministic work");
    assert.equal(result.summary.ai_response_unparseable, true);
    assert.ok(result.summary.prohibited_terms >= 2);
  });

  it("honours brand_voice_guidelines prohibited terms in the same scan", async () => {
    await tdb.run(
      `INSERT INTO brand_voice_guidelines (brand_id, tone, preferred_terms, prohibited_terms)
       VALUES (?, 'clinical', CAST(? AS jsonb), CAST(? AS jsonb))`,
      [fx.brands.beta, JSON.stringify(["betazolam"]), JSON.stringify(["game-changer"])],
    );
    const docId = await makeDocument(tdb, fx, {
      title: "A game-changer for patients",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.beta,
    });
    const result = await runSpellingGrammarCheck(appDb, TENANT_ID, docId, fx.users.author, { includeAssets: false, languagePass: stubPass() });
    const findings = await listFindings(tdb, docId);
    const bv = findings.find((f) => f.original_text.toLowerCase() === "game-changer");
    assert.ok(bv, "a brand-voice prohibited term was not scanned");
    assert.equal(bv!.terminology_rule_id, null, "a brand-voice term has no terminology_rules row");
    assert.equal(bv!.severity, "warning");
    assert.match(bv!.explanation!, /voice guidelines/);
    assert.ok(result.summary.terminology_sources.brand_voice_guidelines >= 2);
    await tdb.run("DELETE FROM brand_voice_guidelines WHERE brand_id = ?", [fx.brands.beta]);
  });

  it("does not flag a word that only appears inside a longer word", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "A favorable safety profile in bestowed care",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
    });
    await runSpellingGrammarCheck(appDb, TENANT_ID, docId, fx.users.author, { includeAssets: false, languagePass: stubPass() });
    const findings = await listFindings(tdb, docId);
    assert.equal(
      findings.some((f) => ["safe", "best"].includes(f.original_text.toLowerCase())),
      false,
      `false positive: ${findings.map((f) => f.original_text).join(", ")}`,
    );
  });

  it("keeps run history and exposes the latest completed run", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "A miracle product",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
    });
    await runSpellingGrammarCheck(appDb, TENANT_ID, docId, fx.users.author, { includeAssets: false, languagePass: stubPass() });
    await runSpellingGrammarCheck(appDb, TENANT_ID, docId, fx.users.medical, { includeAssets: false, languagePass: stubPass() });

    const runs = await listRuns(tdb, docId, { runType: "spelling_grammar" });
    assert.equal(runs.length, 2);
    assert.ok(runs[0]!.id > runs[1]!.id, "runs come back newest first");
    const latest = await latestRun(tdb, docId, "spelling_grammar");
    assert.equal(latest?.id, runs[0]!.id);
    assert.equal(latest?.run_by, fx.users.medical);
  });

  it("lets a reviewer accept, reject or mark a finding fixed", async () => {
    const docId = await makeDocument(tdb, fx, {
      title: "The best option",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
    });
    await runSpellingGrammarCheck(appDb, TENANT_ID, docId, fx.users.author, { includeAssets: false, languagePass: stubPass() });
    const [finding] = await listFindings(tdb, docId, { findingType: "prohibited_term" });
    assert.ok(finding);

    const rejected = await updateFindingStatus(tdb, docId, finding!.id, "rejected", fx.users.medical);
    assert.equal(rejected!.status, "rejected");
    assert.equal(rejected!.resolved_by, fx.users.medical);
    assert.ok(rejected!.resolved_at);

    assert.equal(
      await updateFindingStatus(tdb, docId, 999_999, "accepted", fx.users.medical),
      undefined,
      "an unknown finding id must not silently succeed",
    );
    const open = await listFindings(tdb, docId, { status: "open" });
    assert.equal(open.some((f) => f.id === finding!.id), false);
  });

  it("keeps the automatic trigger OFF until a tenant opts in", async () => {
    assert.equal(
      await isAutoPrecheckEnabled(appDb, TENANT_ID), false,
      "with no tenant_settings row at all the trigger must read as off",
    );
    try {
      await tdb.run("INSERT INTO tenant_settings (restrict_source_download) VALUES (1) ON CONFLICT DO NOTHING");
      assert.equal(await isAutoPrecheckEnabled(appDb, TENANT_ID), false, "a fresh settings row defaults to off");
      await tdb.run("UPDATE tenant_settings SET ai_precheck_auto_trigger = 1");
      assert.equal(await isAutoPrecheckEnabled(appDb, TENANT_ID), true);
      await tdb.run("UPDATE tenant_settings SET ai_precheck_auto_trigger = 0");
      assert.equal(await isAutoPrecheckEnabled(appDb, TENANT_ID), false);
    } finally {
      // tenant_settings has tenant_id as its PRIMARY KEY but NO foreign key to
      // tenants (see migration 001), so the fixture's
      // `TRUNCATE tenants CASCADE` does NOT remove this row. Leaving it behind
      // breaks later suites that assume no settings row exists for tenant 1.
      await tdb.run("DELETE FROM tenant_settings");
    }
  });

  it("registers ai_precheck_findings as a first-class notification event", () => {
    // Not a second notification mechanism: a real EventType on the existing
    // system, so it must be complete in every registry that system reads.
    assert.ok(isKnownEventType("ai_precheck_findings"));
    assert.ok(TEMPLATE_REGISTRY.some((t) => t.key === "ai_precheck_findings"));
    assert.ok(TEMPLATE_TOKENS.ai_precheck_findings.some((t) => t.token === "finding_count"));
    assert.ok(DEFAULT_EDIT_TEMPLATES.ai_precheck_findings.subjectTemplate.includes("{{finding_count}}"));
    const sample = sampleContext("ai_precheck_findings");
    assert.equal(sample.finding_count, 3);
    assert.ok(sample.document_number);
  });

  it("every notification event type is complete across all four registries", () => {
    // Guards the thing that actually breaks when someone adds an EventType and
    // forgets one of the four places it has to be declared.
    for (const meta of TEMPLATE_REGISTRY) {
      assert.ok(TEMPLATE_TOKENS[meta.key], `${meta.key} missing from TEMPLATE_TOKENS`);
      assert.ok(DEFAULT_EDIT_TEMPLATES[meta.key], `${meta.key} missing from DEFAULT_EDIT_TEMPLATES`);
      assert.ok(sampleContext(meta.key) !== undefined, `${meta.key} missing from sampleContext`);
    }
  });
});

// ---------------------------------------------------------------------------
// REAL model call. Opt-in via RUN_REAL_LLM_TESTS=1 — it spends real tokens.
// Its purpose is narrow and deliberate: prove the prompt reaches the real
// model through the shared aiClient and that the reply parses into findings.
// It asserts on SHAPE, not on the model's editorial judgement, because
// asserting "the model must flag exactly this typo" makes the suite flaky.
// ---------------------------------------------------------------------------
describe("AI pre-review — real end-to-end model call", { skip: !REAL_LLM }, () => {
  const realPool = new pg.Pool({ connectionString: TEST_URL, max: 2, connectionTimeoutMillis: 3000 });
  const realDb = makeDb(realPool);
  let realFx: InnovationFixture;

  before(async () => {
    await ensurePgMigrations(realPool);
    await resetDb(realPool);
    realFx = await seedInnovationFixture(realDb);
    await ensureBaselineTerminologyRules(realDb);
  });

  after(async () => {
    await resetDb(realPool);
    await realPool.end();
  });

  it("reaches the real model and parses its reply into findings", async () => {
    assert.equal(isAiAvailable(), true, "this test needs a real ANTHROPIC_API_KEY");
    const rtdb = getTenantDb(realDb, TENANT_ID);
    const docId = await makeDocument(rtdb, realFx, {
      title: "Empagliflozin reduce HbA1c in T2DM patient",
      stageId: realFx.stages.draft,
      createdBy: realFx.users.author,
      brandId: realFx.brands.alpha,
    });
    await rtdb.run(
      "UPDATE document_versions SET data_json = ? WHERE document_id = ?",
      [JSON.stringify({
        body: "This medicine recieve broad eGFR coverage and are well studied (Smith et al., 2023). "
          + "Patients with CV risk seen a benefit.",
      }), docId],
    );

    const result = await runSpellingGrammarCheck(realDb, TENANT_ID, docId, realFx.users.author, {
      includeAssets: false,
    });

    assert.equal(result.status, "completed");
    assert.equal(result.summary.ai_unavailable, false);
    assert.equal(result.summary.ai_response_unparseable, false, "the model's JSON did not parse even after the retry");

    const run = await getRun(rtdb, result.run_id);
    assert.ok(run!.model_used, "no model was recorded on the run");

    const llmFindings = (await listFindings(rtdb, docId))
      .filter((f) => ["spelling", "grammar", "punctuation", "capitalization"].includes(f.finding_type));
    assert.ok(llmFindings.length > 0, "the model returned no language findings on deliberately broken copy");
    for (const f of llmFindings) {
      assert.ok(f.original_text.length > 0);
      assert.ok(["error", "warning", "info"].includes(f.severity));
    }
    // The pharma-vocabulary instruction is the whole point of using a model
    // here rather than a spell-checker, so this one editorial expectation is
    // worth asserting.
    const flagged = llmFindings.map((f) => f.original_text.toLowerCase());
    for (const protectedTerm of ["empagliflozin", "hba1c", "egfr", "t2dm"]) {
      assert.equal(
        flagged.includes(protectedTerm),
        false,
        `the model flagged the pharma term "${protectedTerm}" as an error`,
      );
    }
  });
});
