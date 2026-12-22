// ---------------------------------------------------------------------------
// AI Feature 5 — Reviewer summary + complexity rating.
//
// TWO HALVES, AND ONLY ONE OF THEM IS A MODEL:
//
//   * The COMPLEXITY SCORE is fully deterministic — a weighted sum over claim
//     count, comparative claims, country count, content type, review round,
//     pre-check error count and product age, capped at 100 and banded into
//     low/medium/high. This is what the My Tasks queue badges and sorts by, so
//     it must be reproducible: a triage number that changes between two runs
//     on an unchanged document is worse than no number. It also keeps working
//     with no API key at all.
//
//   * The BRIEFING (summary prose, key claims, safety points, compliance
//     concerns, focus areas, previous-round context) is the model's, grounded
//     in the same real document context the Q&A chat uses.
//
// The model is told the deterministic score but cannot overwrite it; its own
// qualitative complexity view is kept only as narrative. Upserted one row per
// document; regenerated when the document changed after the last summary, or
// when the summary is over 24h old and the document has been touched since.
// ---------------------------------------------------------------------------

import type { Db } from "../../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../../db/pg/tenantDb.js";
import { logger } from "../../lib/logger.js";
import { isAiAvailable, AiUnavailableError, AI_MODEL } from "../aiClient.js";
import { buildDocumentContext, renderContextForPrompt, type DocumentContext } from "./document-context.js";
import { completeJson, tryParseJsonObject, asString, asStringArray } from "./llm-json.js";
import { crossReferenceAiRun } from "./audit-trail.js";

// ---------------------------------------------------------------------------
// Deterministic complexity scoring
// ---------------------------------------------------------------------------

export type ComplexityRating = "low" | "medium" | "high";

export interface ComplexityFactor {
  factor: string;
  label: string;
  detail: string;
  points: number;
}

export interface ComplexityResult {
  score: number;
  rating: ComplexityRating;
  factors: ComplexityFactor[];
  estimated_review_minutes: number;
}

/** Content types that carry more regulatory scrutiny, and their weights. */
// ORDER MATTERS — first match wins, so the narrowest bucket comes first.
// "Internal Training Deck" must score as internal training (2), not as a
// presentation (6); anything internal is never seen by an HCP or a patient.
const CONTENT_TYPE_POINTS: { match: RegExp; points: number; label: string }[] = [
  { match: /internal|training/i, points: 2, label: "Internal / training" },
  { match: /journal|advertis/i, points: 15, label: "Journal advertising" },
  { match: /detail|visual\s*aid|leave.?behind|brochure/i, points: 12, label: "HCP detailing material" },
  { match: /patient|dtc|consumer/i, points: 12, label: "Patient-facing material" },
  { match: /website|digital|social|email/i, points: 10, label: "Digital channel" },
  { match: /present|deck|slide/i, points: 6, label: "Presentation" },
];

const BANDS: { max: number; rating: ComplexityRating; minutes: number }[] = [
  { max: 33, rating: "low", minutes: 20 },
  { max: 66, rating: "medium", minutes: 45 },
  { max: 100, rating: "high", minutes: 90 },
];

export interface ComplexityInputs {
  claimsCount: number;
  comparativeClaimsCount: number;
  countryCount: number;
  contentTypeLabel: string | null;
  /** 1 on first pass; 2+ once the document has been sent back and resubmitted. */
  reviewRound: number;
  precheckErrorCount: number;
  /** Years since the brand was created. null when there is no brand. */
  productAgeYears: number | null;
}

/**
 * Pure, testable, and the reason this feature works without an API key.
 * Every factor contributes a bounded number of points; the total is capped at
 * 100 and banded low (0-33) / medium (34-66) / high (67-100).
 */
export function computeComplexity(inputs: ComplexityInputs): ComplexityResult {
  const factors: ComplexityFactor[] = [];
  const add = (factor: string, label: string, detail: string, points: number) => {
    if (points > 0) factors.push({ factor, label, detail, points });
  };

  // Claims density — more claims means more substantiation to verify.
  const claimPoints = Math.min(20, inputs.claimsCount * 2);
  add("claims_count", "Claim volume",
    `${inputs.claimsCount} claim${inputs.claimsCount === 1 ? "" : "s"} linked`, claimPoints);

  // Comparative claims need head-to-head evidence and take the longest.
  const comparativePoints = Math.min(20, inputs.comparativeClaimsCount * 10);
  add("comparative_claims", "Comparative claims",
    `${inputs.comparativeClaimsCount} comparative/differentiator claim${inputs.comparativeClaimsCount === 1 ? "" : "s"}`,
    comparativePoints);

  // Every extra market is another regulatory regime to hold in mind.
  const countryPoints = Math.min(15, Math.max(0, inputs.countryCount - 1) * 5);
  add("country_count", "Markets",
    `${inputs.countryCount} target market${inputs.countryCount === 1 ? "" : "s"}`, countryPoints);

  const ct = inputs.contentTypeLabel
    ? CONTENT_TYPE_POINTS.find((c) => c.match.test(inputs.contentTypeLabel!))
    : undefined;
  add("content_type", "Content type",
    ct ? `${ct.label} carries elevated scrutiny` : `${inputs.contentTypeLabel ?? "Unclassified"} (baseline scrutiny)`,
    ct?.points ?? 5);

  // A second or third pass means unresolved history to re-read.
  const roundPoints = Math.min(15, Math.max(0, inputs.reviewRound - 1) * 7);
  add("review_round", "Review round",
    inputs.reviewRound > 1 ? `Round ${inputs.reviewRound} — previously sent back` : "First review round",
    roundPoints);

  const precheckPoints = Math.min(15, inputs.precheckErrorCount * 3);
  add("precheck_errors", "AI pre-check errors",
    `${inputs.precheckErrorCount} error-level pre-check finding${inputs.precheckErrorCount === 1 ? "" : "s"}`,
    precheckPoints);

  // Newly launched products have less settled labelling.
  let agePoints = 0;
  let ageDetail = "Product age unknown";
  if (inputs.productAgeYears != null) {
    if (inputs.productAgeYears < 1) { agePoints = 15; ageDetail = "Newly launched product (under 1 year)"; }
    else if (inputs.productAgeYears < 3) { agePoints = 8; ageDetail = `Recent launch (${Math.floor(inputs.productAgeYears)} year(s))`; }
    else { agePoints = 0; ageDetail = "Established product"; }
  }
  add("product_age", "Product age", ageDetail, agePoints);

  const raw = factors.reduce((sum, f) => sum + f.points, 0);
  const score = Math.max(0, Math.min(100, raw));
  const band = BANDS.find((b) => score <= b.max) ?? BANDS[BANDS.length - 1]!;

  return {
    score,
    rating: band.rating,
    factors: factors.sort((a, b) => b.points - a.points),
    estimated_review_minutes: band.minutes,
  };
}

/** Derive the scorer's inputs from the real document context. */
export async function complexityInputsFor(
  tdb: TenantDb,
  ctx: DocumentContext,
): Promise<ComplexityInputs> {
  const comparative = ctx.claims.filter((c) =>
    /differentiator|comparative|superiority/i.test(c.claim_type)
    || /\b(versus|vs\.?|compared (with|to)|superior|better than|non-?inferior)\b/i.test(c.claim_text),
  ).length;

  // Review round comes from the shared context's review_rounds summary, which
  // already excludes parallel-review sub-decisions from what counts as a stage
  // move (see document-context.ts summariseReviewRounds). Recomputing it here
  // with a second query is how the two would silently drift apart.
  const reviewRound = ctx.review_rounds.round;

  const precheckErrors = ctx.precheck_findings.filter(
    (f) => f.severity === "error" && f.status === "open",
  ).length;

  let productAgeYears: number | null = null;
  const brandRow = ctx.document.brand_name
    ? await tdb.get<{ created_at: string }>("SELECT created_at FROM brands WHERE name = ?", [ctx.document.brand_name])
    : undefined;
  if (brandRow?.created_at) {
    const created = new Date(brandRow.created_at.replace(" ", "T"));
    if (!Number.isNaN(created.getTime())) {
      productAgeYears = (Date.now() - created.getTime()) / (365.25 * 24 * 60 * 60 * 1000);
    }
  }

  return {
    claimsCount: ctx.claims.length,
    comparativeClaimsCount: comparative,
    countryCount: Math.max(1, ctx.document.countries.length),
    contentTypeLabel: ctx.document.document_type,
    reviewRound,
    precheckErrorCount: precheckErrors,
    productAgeYears,
  };
}

// ---------------------------------------------------------------------------
// The briefing
// ---------------------------------------------------------------------------

export interface ReviewSummaryRow {
  id: number;
  document_id: number;
  summary_text: string;
  key_claims: string[];
  key_safety_points: string[];
  compliance_concerns: string[];
  reviewer_focus_areas: string[];
  complexity_rating: ComplexityRating;
  complexity_score: number;
  complexity_factors: ComplexityFactor[];
  estimated_review_minutes: number | null;
  previous_review_context: string | null;
  model_used: string | null;
  tokens_used: number | null;
  ai_unavailable: boolean;
  document_updated_at: string | null;
  generated_at: string;
}

const SUMMARY_COLUMNS = `id, document_id, summary_text, key_claims, key_safety_points, compliance_concerns,
  reviewer_focus_areas, complexity_rating, complexity_score, complexity_factors, estimated_review_minutes,
  previous_review_context, model_used, tokens_used, ai_unavailable, document_updated_at, generated_at`;

/** Test seam — see the identical note in spelling-grammar-agent.ts. */
export type SummaryPass = (input: { system: string; prompt: string }) => Promise<{
  object: Record<string, unknown> | null;
  model: string | null;
  parsed: boolean;
}>;

const defaultSummaryPass: SummaryPass = async ({ system, prompt }) => {
  const r = await completeJson<Record<string, unknown> | null>({
    system, prompt, maxTokens: 2048,
    parse: tryParseJsonObject, fallback: null, label: "review_summary",
  });
  return { object: r.value, model: r.model, parsed: r.parsed };
};

function buildSummarySystemPrompt(complexity: ComplexityResult): string {
  return [
    "You are briefing a pharmaceutical Medical/Legal/Regulatory reviewer who is about to open a promotional",
    "document for the first time. Write the briefing you would want if you had five minutes before the meeting.",
    "",
    "RULES:",
    "- Use ONLY the CONTEXT you are given. Never invent claims, statistics, PI text or regulatory requirements.",
    "- Quote claim text exactly when you refer to a claim, and give its claim number.",
    "- Name the PI section when you refer to prescribing information.",
    "- You are NOT the approver: describe what the recorded checks say and attribute each to its source.",
    "  Do not state that the document is compliant, approved, or ready.",
    "- Anything from the AI pre-review is a suggestion, not a determination.",
    "",
    `A deterministic complexity score of ${complexity.score}/100 (${complexity.rating}) has ALREADY been computed`,
    "from claim counts, markets, content type, review round, pre-check errors and product age. Do not restate or",
    "contradict that number — your `complexity_notes` should only explain, in one or two sentences, what a reviewer",
    "should expect to spend their time on.",
    "",
    "Respond with ONLY a JSON object (no prose, no markdown fences), exactly this shape:",
    "{",
    '  "summary": "3-5 sentences: what this document is, who it is for, and what it claims",',
    '  "key_claims": ["Claim #n: exact claim text", ...],',
    '  "key_safety_points": ["the safety information a reviewer must check, cited to its PI section", ...],',
    '  "compliance_concerns": ["specific, evidenced concerns drawn from the context", ...],',
    '  "reviewer_focus_areas": ["where to spend review time first", ...],',
    '  "previous_review_context": "what happened in earlier rounds, or null if this is the first round",',
    '  "complexity_notes": "one or two sentences"',
    "}",
    "Every list may be empty. Never pad a list with generic advice that is not grounded in the CONTEXT.",
  ].join("\n");
}

export interface GenerateReviewSummaryResult {
  summary: ReviewSummaryRow;
  complexity: ComplexityResult;
  ai_unavailable: boolean;
}

function hydrate(row: Record<string, unknown>): ReviewSummaryRow {
  const arr = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
  const factors = typeof row.complexity_factors === "string"
    ? (() => { try { return JSON.parse(row.complexity_factors as string) as ComplexityFactor[]; } catch { return []; } })()
    : (row.complexity_factors as ComplexityFactor[] | null) ?? [];
  return {
    ...(row as unknown as ReviewSummaryRow),
    key_claims: arr(row.key_claims),
    key_safety_points: arr(row.key_safety_points),
    compliance_concerns: arr(row.compliance_concerns),
    reviewer_focus_areas: arr(row.reviewer_focus_areas),
    complexity_factors: Array.isArray(factors) ? factors : [],
  };
}

function toPgTextArray(values: string[]): string {
  // Postgres array literal. Escaped rather than parameterised per element
  // because the query layer binds one value per placeholder.
  return `{${values.map((v) => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`).join(",")}}`;
}

export async function getReviewSummary(
  tdb: TenantDb,
  documentId: number,
): Promise<ReviewSummaryRow | undefined> {
  const row = await tdb.get<Record<string, unknown>>(
    `SELECT ${SUMMARY_COLUMNS} FROM ai_review_summaries WHERE document_id = ?`,
    [documentId],
  );
  return row ? hydrate(row) : undefined;
}

/**
 * Should the cached briefing be thrown away?
 *
 * Yes when the document has been modified since the summary was generated, or
 * when the summary is over 24 hours old AND the document has been touched
 * since — a briefing that describes a version nobody is reviewing any more is
 * actively misleading.
 */
export function isSummaryStale(
  summary: Pick<ReviewSummaryRow, "generated_at" | "document_updated_at">,
  documentUpdatedAt: string | null,
  now: Date = new Date(),
): boolean {
  if (documentUpdatedAt && summary.document_updated_at !== documentUpdatedAt) return true;
  const generated = new Date(summary.generated_at);
  if (Number.isNaN(generated.getTime())) return true;
  const ageMs = now.getTime() - generated.getTime();
  if (ageMs > 24 * 60 * 60 * 1000 && documentUpdatedAt) {
    const touched = new Date(String(documentUpdatedAt).replace(" ", "T"));
    if (!Number.isNaN(touched.getTime()) && touched.getTime() > generated.getTime()) return true;
  }
  return false;
}

export async function generateReviewSummary(
  db: Db,
  tenantId: number,
  documentId: number,
  opts: { summaryPass?: SummaryPass | null } = {},
): Promise<GenerateReviewSummaryResult> {
  const tdb = getTenantDb(db, tenantId);
  const ctx = await buildDocumentContext(tdb, tenantId, documentId);
  const complexity = computeComplexity(await complexityInputsFor(tdb, ctx));

  const pass = opts.summaryPass !== undefined
    ? opts.summaryPass
    : (isAiAvailable() ? defaultSummaryPass : null);

  let summaryText = "";
  let keyClaims: string[] = [];
  let safetyPoints: string[] = [];
  let concerns: string[] = [];
  let focusAreas: string[] = [];
  let previousContext: string | null = null;
  let modelUsed: string | null = null;
  let tokensUsed: number | null = null;
  const aiUnavailable = pass === null;

  if (pass) {
    const system = buildSummarySystemPrompt(complexity);
    const prompt = renderContextForPrompt(ctx);
    try {
      const r = await pass({ system, prompt });
      modelUsed = r.model;
      tokensUsed = Math.ceil((system.length + prompt.length) / 4);
      const obj = r.object;
      if (obj) {
        summaryText = asString(obj.summary, 4000) ?? "";
        keyClaims = asStringArray(obj.key_claims, 25, 1000);
        safetyPoints = asStringArray(obj.key_safety_points, 25, 1000);
        concerns = asStringArray(obj.compliance_concerns, 25, 1000);
        focusAreas = asStringArray(obj.reviewer_focus_areas, 25, 1000);
        previousContext = asString(obj.previous_review_context, 4000);
        const notes = asString(obj.complexity_notes, 1000);
        if (notes) summaryText = summaryText ? `${summaryText}\n\n${notes}` : notes;
      }
    } catch (err) {
      if (!(err instanceof AiUnavailableError)) {
        logger.error(
          { err: (err as Error).message, documentId, tenantId },
          "review-summary: model call failed — keeping the deterministic complexity rating",
        );
      }
    }
  }

  // The deterministic half always produces something usable, so a row is
  // always written — a reviewer still gets the complexity rating and factors
  // even with no API key or a failed model call.
  if (!summaryText) {
    summaryText = aiUnavailable
      ? "AI features require API key configuration, so no written briefing was generated. "
        + "The complexity rating and its factors below are computed deterministically and are unaffected."
      : "No written briefing could be generated for this document. "
        + "The complexity rating and its factors below are computed deterministically and are unaffected.";
  }

  const doc = ctx.document;

  // UPDATE-then-INSERT rather than ON CONFLICT ... DO UPDATE SET x = EXCLUDED.x.
  // The tenant-scoping query layer rewrites SQL through an AST and re-emits
  // every identifier quoted, which turns `EXCLUDED.summary_text` into
  // `"EXCLUDED".summary_text` — Postgres then rejects it as a missing
  // FROM-clause entry, because the pseudo-table is only recognised unquoted.
  // Two statements behind UNIQUE(document_id) give the same one-row-per-document
  // result without fighting the rewriter.
  const params = [
    summaryText,
    toPgTextArray(keyClaims),
    toPgTextArray(safetyPoints),
    toPgTextArray(concerns),
    toPgTextArray(focusAreas),
    complexity.rating,
    complexity.score,
    JSON.stringify(complexity.factors),
    complexity.estimated_review_minutes,
    previousContext,
    modelUsed,
    tokensUsed,
    aiUnavailable,
    doc.updated_at,
  ];

  let row = await tdb.get<Record<string, unknown>>(
    `UPDATE ai_review_summaries
        SET summary_text = ?, key_claims = CAST(? AS text[]), key_safety_points = CAST(? AS text[]),
            compliance_concerns = CAST(? AS text[]), reviewer_focus_areas = CAST(? AS text[]),
            complexity_rating = ?, complexity_score = ?, complexity_factors = CAST(? AS jsonb),
            estimated_review_minutes = ?, previous_review_context = ?, model_used = ?, tokens_used = ?,
            ai_unavailable = ?, document_updated_at = ?, generated_at = now()
      WHERE document_id = ?
      RETURNING ${SUMMARY_COLUMNS}`,
    [...params, documentId],
  );

  if (!row) {
    row = await tdb.get<Record<string, unknown>>(
      `INSERT INTO ai_review_summaries
         (document_id, summary_text, key_claims, key_safety_points, compliance_concerns,
          reviewer_focus_areas, complexity_rating, complexity_score, complexity_factors,
          estimated_review_minutes, previous_review_context, model_used, tokens_used,
          ai_unavailable, document_updated_at)
       VALUES (?, ?, CAST(? AS text[]), CAST(? AS text[]), CAST(? AS text[]), CAST(? AS text[]),
               ?, ?, CAST(? AS jsonb), ?, ?, ?, ?, ?, ?)
       RETURNING ${SUMMARY_COLUMNS}`,
      [documentId, ...params],
    );
  }

  // F13 — thin cross-reference into ai_audit_trail. ai_review_summaries keeps
  // the structured briefing; this only makes the run show up in the one place
  // that indexes ALL AI activity for a document.
  void crossReferenceAiRun(db, {
    tenantId,
    userId: null,
    surface: "review_summary",
    documentId,
    sessionId: Number((row as Record<string, unknown>).id ?? 0) || null,
    sourceTable: "ai_review_summaries",
    modelUsed,
    // `tokensUsed` is an estimate of the prompt size kept in ai_review_summaries;
    // the provider's usage is not returned on this path, so the audit row records
    // no token counts rather than presenting the estimate as reported usage.
    outputTokens: null,
    status: aiUnavailable ? "ai_unavailable" : "completed",
    summary: {
      complexity_rating: complexity.rating,
      complexity_score: complexity.score,
      token_source: "not_reported",
    },
  });

  return { summary: hydrate(row!), complexity, ai_unavailable: aiUnavailable };
}

/**
 * The briefing a reviewer should see right now: the cached one when it is
 * still fresh, a regenerated one when it is not.
 */
export async function getOrGenerateReviewSummary(
  db: Db,
  tenantId: number,
  documentId: number,
  opts: { force?: boolean; summaryPass?: SummaryPass | null } = {},
): Promise<GenerateReviewSummaryResult & { regenerated: boolean }> {
  const tdb = getTenantDb(db, tenantId);
  const doc = await tdb.get<{ updated_at: string }>("SELECT updated_at FROM documents WHERE id = ?", [documentId]);
  if (!doc) throw new Error(`document ${documentId} not found`);

  if (!opts.force) {
    const existing = await getReviewSummary(tdb, documentId);
    if (existing && !isSummaryStale(existing, doc.updated_at)) {
      return {
        summary: existing,
        complexity: {
          score: existing.complexity_score,
          rating: existing.complexity_rating,
          factors: existing.complexity_factors,
          estimated_review_minutes: existing.estimated_review_minutes ?? 0,
        },
        ai_unavailable: existing.ai_unavailable,
        regenerated: false,
      };
    }
  }
  const generated = await generateReviewSummary(db, tenantId, documentId, { summaryPass: opts.summaryPass });
  return { ...generated, regenerated: true };
}

/**
 * Fire-and-forget regeneration on entry to a REVIEW stage. Same non-blocking
 * contract as services/analytics/document-hooks.ts — a briefing is decoration
 * on top of the transition and must never delay or fail it.
 *
 * Scoped to review stages on purpose: the briefing exists for the person about
 * to review the document, and regenerating it on every Draft -> Brand Review
 * hop would spend model tokens on a page nobody is going to open in that state.
 * A reviewer can always force a fresh one from the card itself.
 */
export async function refreshReviewSummarySafely(
  db: Db,
  tenantId: number,
  documentId: number,
  toStageId: number,
): Promise<void> {
  try {
    if (!isAiAvailable()) return;
    const tdb = getTenantDb(db, tenantId);
    const stage = await tdb.get<{
      is_medical_review: number | null; is_legal_review: number | null; is_regulatory_review: number | null;
    }>(
      "SELECT is_medical_review, is_legal_review, is_regulatory_review FROM stages WHERE id = ?",
      [toStageId],
    );
    const isReviewStage = !!stage && (
      (stage.is_medical_review ?? 0) === 1
      || (stage.is_legal_review ?? 0) === 1
      || (stage.is_regulatory_review ?? 0) === 1
    );
    if (!isReviewStage) return;
    await generateReviewSummary(db, tenantId, documentId);
  } catch (e) {
    logger.warn(
      { err: (e as Error).message, documentId, tenantId },
      "review-summary refresh failed (non-blocking)",
    );
  }
}

export { AI_MODEL as REVIEW_SUMMARY_MODEL };
