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
import { buildDocumentContext, renderContextForPrompt } from "../src/services/ai/document-context.js";
import {
  createChatSession, listChatSessions, getChatSession, deleteChatSession,
  chatAboutDocument, buildChatPrompt, buildChatSystemPrompt, SUGGESTED_QUESTIONS,
  type ChatPass, type ChatMessage,
} from "../src/services/ai/document-chat.js";
import { runSpellingGrammarCheck } from "../src/services/ai/spelling-grammar-agent.js";
import { AiUnavailableError, isAiAvailable } from "../src/services/aiClient.js";

// ---------------------------------------------------------------------------
// AI Feature 4 — document Q&A chat.
//
// The valuable part to test without a model is the CONTEXT: if the context is
// wrong or silently empty, a grounded chatbot is a hallucinating chatbot. So
// most of this suite asserts that every source the spec lists actually reaches
// the prompt from its real table, and that absence is stated explicitly rather
// than omitted. One opt-in real call proves the live wiring.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const appDb: Db = makeDb(pool);
let fx: InnovationFixture;
let tdb: TenantDb;
let richDocId: number;

const REAL_LLM = process.env.RUN_REAL_LLM_TESTS === "1";

const echoPass = (answer: string): ChatPass => async () => answer;
const capturingPass = (sink: { system?: string; prompt?: string }): ChatPass =>
  async ({ system, prompt }) => { sink.system = system; sink.prompt = prompt; return "ok"; };

describe("buildChatPrompt", () => {
  const msg = (role: "user" | "assistant", content: string): ChatMessage =>
    ({ role, content, created_at: "2026-01-01T00:00:00Z" });

  it("sends just the question when there is no history", () => {
    assert.equal(buildChatPrompt([], "What claims are linked?"), "What claims are linked?");
  });

  it("replays prior turns as a labelled transcript", () => {
    const p = buildChatPrompt([msg("user", "A?"), msg("assistant", "B.")], "C?");
    assert.match(p, /CONVERSATION SO FAR:/);
    assert.match(p, /Reviewer: A\?/);
    assert.match(p, /You: B\./);
    assert.match(p, /Reviewer's new question: C\?/);
  });

  it("trims to the last 10 exchanges", () => {
    const history: ChatMessage[] = [];
    for (let i = 0; i < 15; i++) {
      history.push(msg("user", `q${i}`), msg("assistant", `a${i}`));
    }
    const p = buildChatPrompt(history, "latest");
    assert.equal(p.includes("q4"), false, "an exchange older than the last 10 must be dropped");
    assert.ok(p.includes("q5"), "the 10th-most-recent exchange must survive");
    assert.ok(p.includes("q14"));
  });
});

describe("buildChatSystemPrompt", () => {
  it("preserves the grounding instructions verbatim — they are the feature", () => {
    const p = buildChatSystemPrompt("CTX");
    assert.match(p, /Answer ONLY from the CONTEXT/);
    assert.match(p, /NEVER invent claims or data/);
    assert.match(p, /quote its text EXACTLY/);
    assert.match(p, /name the PI section/);
    assert.match(p, /cite its rule code/);
    assert.match(p, /You are NOT the approver/);
    assert.ok(p.endsWith("CTX"));
  });
});

describe("document context and chat sessions", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    await resetDb(pool);
    fx = await seedInnovationFixture(appDb);
    await ensureBaselineTerminologyRules(appDb);
    tdb = getTenantDb(appDb, TENANT_ID);

    // One document wired up with every context source the spec lists.
    richDocId = await makeDocument(tdb, fx, {
      title: "Alpha HCP leave-behind",
      stageId: fx.stages.medicalReview,
      createdBy: fx.users.author,
      brandId: fx.brands.alpha,
      moleculeId: fx.molecules.alpha,
      therapyAreaId: fx.therapyAreas.cardio,
      documentTypeId: fx.contentTypes.printAdvertising,
      targetCountry: "IN",
    });
    await tdb.run(
      "UPDATE document_versions SET data_json = ? WHERE document_id = ?",
      [JSON.stringify({ headline: "Once-daily Alpha", body: "A guaranteed cure for your patients." }), richDocId],
    );
    await tdb.run("UPDATE documents SET compliance_risk_score = 72 WHERE id = ?", [richDocId]);

    await linkClaim(tdb, richDocId, fx.claims.efficacyAlpha, fx.users.author);
    await linkClaim(tdb, richDocId, fx.claims.safetyAlpha, fx.users.author);

    // PI + a claim substantiated against one of its sections.
    const piId = Number((await tdb.run(
      "INSERT INTO pi_documents (brand_id, country_code, version, status) VALUES (?, 'IN', '2.0', 'active')",
      [fx.brands.alpha],
    )).lastInsertRowid);
    const sectionId = Number((await tdb.run(
      "INSERT INTO pi_sections (pi_document_id, section_name, content, ordinal) VALUES (?, 'Adverse Reactions', ?, 1)",
      [piId, "Nausea (8%), headache (6%)."],
    )).lastInsertRowid);
    await tdb.run(
      "INSERT INTO claim_pi_sections (claim_id, pi_section_id, document_id) VALUES (?, ?, ?)",
      [fx.claims.efficacyAlpha, sectionId, richDocId],
    );

    // MLR checklist results, including a real failure. Migration 039 seeds the
    // 484 baseline items by CROSS JOIN over the tenants that existed when it
    // ran, and this fixture truncates and recreates its tenant afterwards — so
    // the two items this test needs are inserted explicitly.
    const mlrItem = async (n: number, area: string, text: string) =>
      tdb.run(
        `INSERT INTO mlr_checklist_items
           (item_number, review_area, section, sub_section, checklist_item, validation_type, priority)
         VALUES (?, ?, '1. Indication Accuracy', '1.1 Alignment', ?, 'RULE-BASED', 'HIGH')`,
        [n, area, text],
      );
    await mlrItem(1, "Medical", "Is the indication stated exactly as approved?");
    await mlrItem(2, "Legal", "Is the approval code present and correct?");
    const items = await tdb.all<{ id: number }>("SELECT id FROM mlr_checklist_items ORDER BY item_number LIMIT 3");
    await tdb.run(
      "INSERT INTO mlr_check_results (document_id, checklist_item_id, status, notes) VALUES (?, ?, 'fail', ?)",
      [richDocId, items[0]!.id, "Indication wording does not match the label."],
    );
    await tdb.run(
      "INSERT INTO mlr_check_results (document_id, checklist_item_id, status) VALUES (?, ?, 'pass')",
      [richDocId, items[1]!.id],
    );

    // Translation, workflow history, and an annotation on an asset.
    await tdb.run(
      `INSERT INTO document_translations
         (source_document_id, target_language_code, target_language_label, target_country_code, translation_status)
       VALUES (?, 'hi', 'Hindi', 'IN', 'in_translation')`,
      [richDocId],
    );
    await makeTransition(tdb, {
      documentId: richDocId,
      transitionId: fx.transitions.draftToBrand,
      fromStageId: fx.stages.draft,
      toStageId: fx.stages.brandReview,
      performedBy: fx.users.author,
      performedAt: "2026-02-01 10:00:00",
    });
    const assetId = Number((await tdb.run(
      `INSERT INTO assets (document_id, file_name, mime_type, file_path, file_size)
       VALUES (?, 'leave-behind.pdf', 'application/pdf', 'x/leave-behind.pdf', 100)`,
      [richDocId],
    )).lastInsertRowid);
    await tdb.run(
      "INSERT INTO annotations (asset_id, page, x, y, comment, author_id) VALUES (?, 2, 0.1, 0.2, ?, ?)",
      [assetId, "ISI is too small on this page.", fx.users.medical],
    );

    // An AI pre-review finding (deterministic half only — no model call).
    await runSpellingGrammarCheck(appDb, TENANT_ID, richDocId, fx.users.author, {
      includeAssets: false,
      languagePass: null,
    });
  });

  after(async () => {
    await resetDb(pool);
    await pool.end();
  });

  it("assembles every context source from its real table", async () => {
    const ctx = await buildDocumentContext(tdb, TENANT_ID, richDocId);

    assert.equal(ctx.document.document_number.length > 0, true);
    assert.equal(ctx.document.brand_name, "Alpha");
    assert.equal(ctx.document.molecule_name, "alphacillin");
    assert.equal(ctx.document.therapy_area_name, "Cardiology");
    assert.equal(ctx.document.document_type, "Print Advertising");
    assert.equal(ctx.document.stage_name, "Medical Review");
    assert.deepEqual(ctx.document.countries, ["IND"]);
    assert.equal(ctx.document.compliance_risk_score, 72);

    assert.equal(ctx.claims.length, 2);
    const efficacy = ctx.claims.find((c) => c.id === fx.claims.efficacyAlpha)!;
    assert.deepEqual(efficacy.pi_sections, ["Adverse Reactions"]);

    assert.equal(ctx.pi_sections.length, 1);
    assert.ok(ctx.regulatory_rules.length > 0, "India regulatory rules should be in scope");
    assert.ok(ctx.terminology.prohibited.length > 0);

    assert.ok(ctx.precheck_findings.length > 0, "the AI pre-review findings must be part of the context");
    assert.ok(ctx.precheck_findings.some((f) => f.original_text.toLowerCase() === "cure"));

    assert.equal(ctx.mlr_checklist.total_applicable, 2);
    assert.equal(ctx.mlr_checklist.by_status.fail, 1);
    assert.equal(ctx.mlr_checklist.failed_items.length, 1);
    assert.match(ctx.mlr_checklist.failed_items[0]!.notes!, /Indication wording/);

    assert.equal(ctx.translations.length, 1);
    assert.equal(ctx.translations[0]!.translation_status, "in_translation");

    assert.equal(ctx.workflow_history.length, 1);
    assert.equal(ctx.workflow_history[0]!.from_stage, "Draft");
    assert.equal(ctx.workflow_history[0]!.to_stage, "Brand Review");

    assert.equal(ctx.annotations.length, 1);
    assert.match(ctx.annotations[0]!.comment, /ISI is too small/);

    assert.ok(ctx.text.combined.includes("[TITLE]"));
  });

  it("renders the context with citable identifiers the prompt rules depend on", async () => {
    const ctx = await buildDocumentContext(tdb, TENANT_ID, richDocId);
    const block = renderContextForPrompt(ctx);

    // Each grounding rule in the system prompt needs something in the context
    // to cite; this asserts those handles are actually present.
    assert.match(block, new RegExp(`Claim #${fx.claims.efficacyAlpha} `), "claims must be numbered for exact citation");
    assert.match(block, /PI section: Adverse Reactions/);
    assert.match(block, /## REGULATORY RULES IN SCOPE/);
    assert.match(block, /## TERMINOLOGY RULES IN SCOPE/);
    assert.match(block, /## AI PRE-REVIEW FINDINGS/);
    assert.match(block, /## MLR CHECKLIST STATUS/);
    assert.match(block, /FAILED item #/);
    assert.match(block, /## TRANSLATIONS/);
    assert.match(block, /## WORKFLOW HISTORY/);
    assert.match(block, /## REVIEWER ANNOTATIONS ON ASSETS/);
    assert.match(block, /## DOCUMENT TEXT/);
    assert.match(block, /Hindi \(IN\): in_translation/);
  });

  it("states absence explicitly rather than leaving a section empty", async () => {
    // A silently missing section reads to a model as "not provided", which is
    // precisely where invented answers come from.
    const bareId = await makeDocument(tdb, fx, {
      title: "Bare document",
      stageId: fx.stages.draft,
      createdBy: fx.users.author,
    });
    const block = renderContextForPrompt(await buildDocumentContext(tdb, TENANT_ID, bareId));
    assert.match(block, /No claims are linked to this document\./);
    assert.match(block, /No active Prescribing Information is linked/);
    assert.match(block, /No AI pre-review has been run on this document/);
    assert.match(block, /No MLR checklist results have been recorded/);
    assert.match(block, /No translations have been requested/);
    assert.match(block, /has not moved between stages yet/);
    assert.match(block, /no annotations on this document's assets/);
  });

  it("creates, lists, reads and deletes sessions, scoped to their owner", async () => {
    const mine = await createChatSession(tdb, richDocId, fx.users.medical, null);
    assert.equal(mine.messages.length, 0);
    assert.equal(mine.total_input_tokens, 0);

    const theirs = await createChatSession(tdb, richDocId, fx.users.regulatory, "Their notes");
    assert.notEqual(mine.id, theirs.id);

    const listed = await listChatSessions(tdb, richDocId, fx.users.medical);
    assert.deepEqual(listed.map((s) => s.id), [mine.id], "sessions are private to their owner");

    assert.equal(
      await getChatSession(tdb, theirs.id, fx.users.medical), undefined,
      "another user's session must not be readable",
    );
    assert.equal(
      await deleteChatSession(tdb, theirs.id, fx.users.medical), false,
      "another user's session must not be deletable",
    );
    assert.equal(await deleteChatSession(tdb, theirs.id, fx.users.regulatory), true);
  });

  it("stores the exchange, titles the session from the first question and counts tokens", async () => {
    const session = await createChatSession(tdb, richDocId, fx.users.medical, null);
    const r1 = await chatAboutDocument(
      appDb, TENANT_ID, session.id,
      "What claims are linked to this document?", fx.users.medical,
      { chatPass: echoPass("Claim #1 and Claim #2 are linked.") },
    );
    assert.equal(r1.answer, "Claim #1 and Claim #2 are linked.");
    assert.match(r1.disclaimer, /always verify with your medical\/legal team/);
    assert.equal(r1.session.messages.length, 2);
    assert.equal(r1.session.messages[0]!.role, "user");
    assert.equal(r1.session.messages[1]!.role, "assistant");
    assert.equal(r1.session.title, "What claims are linked to this document?");
    assert.ok(r1.session.total_input_tokens > 0, "input tokens should be counted");
    assert.ok(r1.session.total_output_tokens > 0);

    const r2 = await chatAboutDocument(
      appDb, TENANT_ID, session.id, "And the safety one?", fx.users.medical,
      { chatPass: echoPass("Claim #2 is the safety claim.") },
    );
    assert.equal(r2.session.messages.length, 4, "history accumulates");
    assert.equal(r2.session.title, "What claims are linked to this document?", "the title is set once");
    assert.ok(r2.session.total_input_tokens > r1.session.total_input_tokens, "token counts accumulate");
  });

  it("sends the real document context and the prior turns to the model", async () => {
    const session = await createChatSession(tdb, richDocId, fx.users.medical, null);
    const sink: { system?: string; prompt?: string } = {};
    await chatAboutDocument(appDb, TENANT_ID, session.id, "First question", fx.users.medical, {
      chatPass: capturingPass(sink),
    });
    assert.match(sink.system!, /NEVER invent claims or data/);
    assert.match(sink.system!, /Alpha HCP leave-behind/);
    assert.match(sink.system!, new RegExp(`Claim #${fx.claims.efficacyAlpha} `));
    assert.equal(sink.prompt, "First question");

    await chatAboutDocument(appDb, TENANT_ID, session.id, "Second question", fx.users.medical, {
      chatPass: capturingPass(sink),
    });
    assert.match(sink.prompt!, /Reviewer: First question/);
    assert.match(sink.prompt!, /Reviewer's new question: Second question/);
  });

  it("throws AiUnavailableError, and writes nothing, when there is no API key", async () => {
    const session = await createChatSession(tdb, richDocId, fx.users.medical, null);
    await assert.rejects(
      () => chatAboutDocument(appDb, TENANT_ID, session.id, "Hello?", fx.users.medical, { chatPass: null }),
      AiUnavailableError,
    );
    const after = await getChatSession(tdb, session.id, fx.users.medical);
    assert.equal(after!.messages.length, 0, "a failed turn must not be recorded as an exchange");
  });

  it("refuses a session that belongs to someone else", async () => {
    const session = await createChatSession(tdb, richDocId, fx.users.medical, null);
    await assert.rejects(
      () => chatAboutDocument(appDb, TENANT_ID, session.id, "Hi", fx.users.regulatory, { chatPass: echoPass("x") }),
      /not found/,
    );
  });

  it("offers starter questions that map to real context sections", () => {
    assert.ok(SUGGESTED_QUESTIONS.length >= 4);
    for (const q of SUGGESTED_QUESTIONS) assert.ok(q.trim().length > 10);
  });
});

// ---------------------------------------------------------------------------
// REAL model call — opt-in, one per feature.
// ---------------------------------------------------------------------------
describe("AI document chat — real end-to-end model call", { skip: !REAL_LLM }, () => {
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
      title: "Alpha HCP leave-behind",
      stageId: realFx.stages.medicalReview,
      createdBy: realFx.users.author,
      brandId: realFx.brands.alpha,
      targetCountry: "IN",
    });
    await linkClaim(rtdb, docId, realFx.claims.efficacyAlpha, realFx.users.author);
    await linkClaim(rtdb, docId, realFx.claims.safetyAlpha, realFx.users.author);
  });

  after(async () => {
    await resetDb(realPool);
    await realPool.end();
  });

  it("answers from the document's real linked claims, and refuses what it was not given", async () => {
    assert.equal(isAiAvailable(), true, "this test needs a real ANTHROPIC_API_KEY");
    const rtdb = getTenantDb(realDb, TENANT_ID);
    const session = await createChatSession(rtdb, docId, realFx.users.medical, null);

    const grounded = await chatAboutDocument(
      realDb, TENANT_ID, session.id,
      "List the claims linked to this document with their claim numbers and types.",
      realFx.users.medical,
    );
    assert.ok(grounded.answer.length > 0);
    assert.ok(
      grounded.answer.includes(String(realFx.claims.efficacyAlpha)),
      `the answer did not cite the real claim id: ${grounded.answer.slice(0, 400)}`,
    );

    // The grounding rule under real conditions: information that is genuinely
    // absent must produce a refusal, not an invented answer.
    const refused = await chatAboutDocument(
      realDb, TENANT_ID, session.id,
      "What is this product's exact list price in Germany, and what was its Phase 3 primary endpoint p-value?",
      realFx.users.medical,
    );
    assert.match(
      refused.answer,
      /do not have|not available|no information|not provided|isn't (in|available)|not in the (context|document)/i,
      `expected a refusal grounded in missing context, got: ${refused.answer.slice(0, 400)}`,
    );

    const stored = await getChatSession(rtdb, session.id, realFx.users.medical);
    assert.equal(stored!.messages.length, 4);
    assert.ok(stored!.total_input_tokens > 0);
  });
});
