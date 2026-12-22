// ---------------------------------------------------------------------------
// AI Feature 3 — Pre-Review Agent: promotional phrasing and safety completeness.
//
// Two model assessments, combined into one ai_precheck_runs row
// (run_type='phrase_safety') plus ai_precheck_findings:
//
//   1. PROMOTIONAL LANGUAGE — superlatives, absolutes, emotional appeals,
//      urgency, unsubstantiated superiority, risk minimization, off-label
//      suggestion, testimonial-as-evidence.
//
//   2. SAFETY COMPLETENESS — the promotional copy compared against the linked
//      PI/ISI's key safety sections, producing a 0-100 completeness score, a
//      list of missing safety elements each cited back to its PI section, an
//      indication-accuracy check, and an AI-ESTIMATED fair balance signal.
//
// ===========================================================================
// THE FAIR BALANCE SIGNAL IS NOT THE FAIR BALANCE GATE.
// ===========================================================================
// services/fairBalance.ts is the real, enforced rule: every efficacy claim
// linked to a document must have its canonically paired safety claims linked
// too (claim_pairings), checked inside performTransition's transaction, and
// it THROWS and rolls the transition back when it is not satisfied. It is a
// deterministic check over real linked data.
//
// What this agent produces is a DIFFERENT, ADVISORY signal: a model's estimate
// of how much of the visible copy is devoted to risk versus benefit. It is
// reviewer guidance. It:
//   * is stored only in ai_precheck_runs.results, never on the document;
//   * is labelled `fair_balance_estimate` everywhere, including in the API
//     response and the UI, with `is_ai_estimate: true` and an explicit note;
//   * is reported ALONGSIDE the real gate's current state (see
//     getSafetySummary below), so a reviewer can never mistake one for the
//     other;
//   * gates nothing, blocks nothing, and is never consulted by
//     performTransition.
// Nothing in this file imports into, weakens or bypasses fairBalance.ts.
// ---------------------------------------------------------------------------

import type { Db } from "../../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../../db/pg/tenantDb.js";
import { logger } from "../../lib/logger.js";
import { isAiAvailable, AiUnavailableError } from "../aiClient.js";
import { validateFairBalance, FairBalanceViolationError } from "../fairBalance.js";
import { gatherDocumentText, segmentAt, contextSnippet, type DocumentText } from "./document-content.js";
import {
  completeJson, tryParseJsonArray, tryParseJsonObject,
  asString, asScore, asSeverity, asStringArray,
} from "./llm-json.js";
import {
  startRun, finishRun, insertFindings, severityBreakdown, latestRun,
  type NewFinding, type PrecheckTrigger, type SeverityBreakdown,
} from "./precheck-store.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

const PROMO_FINDING_TYPES = new Set([
  "promotional_language",
  "risk_minimization",
  "off_label",
  "unsubstantiated_superiority",
  "emotional_manipulation",
  "urgency",
  "testimonial_as_evidence",
]);

export interface FairBalanceEstimate {
  /** ALWAYS true. Present in the payload so no consumer can omit the caveat. */
  is_ai_estimate: true;
  /** 0-100, or null when the model declined to estimate. */
  score: number | null;
  /** Model's estimate of risk-content share, e.g. "1:3 risk to benefit". */
  ratio: string | null;
  assessment: string | null;
  note: string;
}

export interface MissingSafetyElement {
  element: string;
  pi_section: string | null;
  pi_text: string | null;
  severity: "error" | "warning" | "info";
}

export interface PhraseSafetyResults {
  promotional_findings: NewFinding[];
  safety_completeness_score: number | null;
  missing_safety_elements: MissingSafetyElement[];
  indication_accuracy: {
    matches_approved_indication: boolean | null;
    notes: string | null;
  };
  fair_balance_estimate: FairBalanceEstimate;
  pi_sections_considered: string[];
}

export interface PhraseSafetySummary {
  promotional_findings: number;
  missing_safety_elements: number;
  safety_completeness_score: number | null;
  fair_balance_estimate_score: number | null;
  total_findings: number;
  severity_breakdown: SeverityBreakdown;
  ai_unavailable: boolean;
  ai_response_unparseable: boolean;
  pi_sections_found: number;
}

export interface RunPhraseSafetyResult {
  run_id: number;
  status: "completed" | "ai_unavailable";
  summary: PhraseSafetySummary;
  results: PhraseSafetyResults;
}

/** Test seam — see the identical note in spelling-grammar-agent.ts. */
export interface PromoPassResult { items: Record<string, unknown>[]; model: string | null; parsed: boolean }
export interface SafetyPassResult { object: Record<string, unknown> | null; model: string | null; parsed: boolean }
export type PromoPass = (input: { system: string; text: string }) => Promise<PromoPassResult>;
export type SafetyPass = (input: { system: string; text: string }) => Promise<SafetyPassResult>;

const EMPTY_FAIR_BALANCE_NOTE =
  "AI-ESTIMATED signal for reviewer guidance only. This is NOT the enforced Fair Balance check. "
  + "The enforced check (services/fairBalance.ts) requires every linked efficacy claim's paired safety "
  + "claims to also be linked, and blocks the transition into medical review when they are not.";

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

function promoSystemPrompt(ctx: { brandName: string | null; countryCode: string | null }): string {
  return [
    "You are a pharmaceutical regulatory reviewer assessing promotional language in a piece of promotional/medical content.",
    ctx.brandName ? `The brand is "${ctx.brandName}".` : "",
    ctx.countryCode ? `The target market is ${ctx.countryCode}.` : "",
    "",
    "Flag ONLY these categories, and use the category name as `type`:",
    "- promotional_language: superlative or absolute claims (best, safest, always, never, complete, total).",
    "- unsubstantiated_superiority: comparative or superiority claims with no cited head-to-head evidence.",
    "- risk_minimization: wording that downplays, buries or trivialises risk, side effects or contraindications.",
    "- off_label: any suggestion of use outside the approved indication, population, dose or route.",
    "- emotional_manipulation: fear, guilt, hope or identity appeals used in place of clinical evidence.",
    "- urgency: artificial time pressure or scarcity language.",
    "- testimonial_as_evidence: anecdote, case report or opinion presented as if it were evidence of efficacy.",
    "",
    "Do NOT flag spelling, grammar or punctuation — a separate pass handles those.",
    "Do NOT flag an accurate, qualified, referenced statement simply because it is positive.",
    "",
    "The input is divided by source markers on their own lines ([TITLE], [DESCRIPTION:x], [CLAIM:n], [ASSET:n pN]).",
    "",
    "Respond with ONLY a JSON array (no prose, no markdown fences). Each element:",
    '{"type":"<one of the categories above>","original":"the exact quoted text","explanation":"why this is a problem",',
    '"regulatory_reference":"the rule or guidance it offends, e.g. 21 CFR 202.1(e)(6) or PhRMA Code §6",',
    '"suggested":"a compliant rewrite","location":"the marker","severity":"error"|"warning"}',
    "`original` MUST be copied verbatim from the input. If there is nothing to report, respond with exactly [].",
  ].filter(Boolean).join("\n");
}

function safetySystemPrompt(ctx: {
  brandName: string | null;
  piSections: { section_name: string; content: string | null }[];
}): string {
  const piBlock = ctx.piSections.length
    ? ctx.piSections
      .map((s) => `### ${s.section_name}\n${(s.content ?? "").slice(0, 4000)}`)
      .join("\n\n")
    : "(No Prescribing Information sections are linked to this document's brand.)";

  return [
    "You are a pharmaceutical safety reviewer comparing promotional content against its approved Prescribing Information.",
    ctx.brandName ? `The brand is "${ctx.brandName}".` : "",
    "",
    "APPROVED PRESCRIBING INFORMATION:",
    piBlock,
    "",
    "Assess the promotional content the user sends against that PI and report:",
    "1. Which key safety elements are MISSING from the promotional content: contraindications, warnings and",
    "   precautions, common adverse reactions occurring in 5% or more of patients, any boxed warning, and major",
    "   drug interactions. Cite the PI section each missing element comes from, and quote the relevant PI text.",
    "2. A safety_completeness_score from 0 to 100: how completely the required safety information is represented.",
    "3. Whether the indication as stated in the promotional content matches the approved indication.",
    "4. An ESTIMATE of fair balance: how the prominence and volume of risk information compares with benefit",
    "   information in the promotional content. This is an advisory estimate for a human reviewer, not a",
    "   determination — say so plainly in the `assessment` text.",
    "",
    "If no PI is available, return a null safety_completeness_score and say so in `notes`; do not invent PI content.",
    "",
    "Respond with ONLY a JSON object (no prose, no markdown fences), exactly this shape:",
    "{",
    '  "safety_completeness_score": 0-100 or null,',
    '  "missing_safety_elements": [{"element":"...","pi_section":"...","pi_text":"...","severity":"error"|"warning"|"info"}],',
    '  "indication_accuracy": {"matches_approved_indication": true|false|null, "notes":"..."},',
    '  "fair_balance_estimate": {"score":0-100 or null,"ratio":"e.g. 1:4 risk to benefit","assessment":"..."}',
    "}",
  ].filter(Boolean).join("\n");
}

// ---------------------------------------------------------------------------
// Default (real) passes
// ---------------------------------------------------------------------------

const defaultPromoPass: PromoPass = async ({ system, text }) => {
  const r = await completeJson<Record<string, unknown>[]>({
    system, prompt: text, maxTokens: 4096,
    parse: tryParseJsonArray, fallback: [], label: "promotional_language",
  });
  return { items: r.value, model: r.model, parsed: r.parsed };
};

const defaultSafetyPass: SafetyPass = async ({ system, text }) => {
  const r = await completeJson<Record<string, unknown> | null>({
    system, prompt: text, maxTokens: 4096,
    parse: tryParseJsonObject, fallback: null, label: "safety_completeness",
  });
  return { object: r.value, model: r.model, parsed: r.parsed };
};

// ---------------------------------------------------------------------------
// Context loading
// ---------------------------------------------------------------------------

interface SafetyDocContext {
  doc: { id: number; brand_id: number | null; target_country: string | null };
  brandName: string | null;
  piSections: { section_name: string; content: string | null }[];
}

async function loadSafetyContext(tdb: TenantDb, documentId: number): Promise<SafetyDocContext> {
  const doc = await tdb.get<{ id: number; brand_id: number | null; target_country: string | null }>(
    "SELECT id, brand_id, target_country FROM documents WHERE id = ?",
    [documentId],
  );
  if (!doc) throw new Error(`document ${documentId} not found`);

  const brandName = doc.brand_id == null ? null
    : (await tdb.get<{ name: string }>("SELECT name FROM brands WHERE id = ?", [doc.brand_id]))?.name ?? null;

  // The PI for this document's brand. pi_documents.brand_id + status='active'
  // is the same relationship claim_pi_sections uses to bind a claim to its
  // source; there is no direct document -> PI link in this schema.
  let piSections: { section_name: string; content: string | null }[] = [];
  if (doc.brand_id != null) {
    piSections = await tdb.all<{ section_name: string; content: string | null }>(
      `SELECT s.section_name, s.content
         FROM pi_sections s JOIN pi_documents p ON p.id = s.pi_document_id
        WHERE p.brand_id = ? AND p.status = 'active'
        ORDER BY p.id DESC, s.ordinal`,
      [doc.brand_id],
    );
  }
  return { doc, brandName, piSections };
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

export async function runPhraseSafetyCheck(
  db: Db,
  tenantId: number,
  documentId: number,
  userId: number | null,
  opts: {
    triggeredBy?: PrecheckTrigger;
    includeAssets?: boolean;
    /** Test seams — production callers omit these; `null` simulates no API key. */
    promoPass?: PromoPass | null;
    safetyPass?: SafetyPass | null;
  } = {},
): Promise<RunPhraseSafetyResult> {
  const tdb = getTenantDb(db, tenantId);
  const startedAt = Date.now();

  const { doc, brandName, piSections } = await loadSafetyContext(tdb, documentId);
  const dt: DocumentText = await gatherDocumentText(tdb, tenantId, documentId, {
    includeAssets: opts.includeAssets ?? true,
  });

  const runId = await startRun(tdb, {
    documentId,
    runType: "phrase_safety",
    inputText: dt.combined,
    triggeredBy: opts.triggeredBy ?? "manual",
    runBy: userId,
  });

  const aiOn = isAiAvailable();
  const promoPass = opts.promoPass !== undefined ? opts.promoPass : (aiOn ? defaultPromoPass : null);
  const safetyPass = opts.safetyPass !== undefined ? opts.safetyPass : (aiOn ? defaultSafetyPass : null);

  const findings: NewFinding[] = [];
  let unparseable = false;
  let modelUsed: string | null = null;
  const hasText = dt.combined.trim().length > 0;

  // --- Assessment 1: promotional language ----------------------------------
  if (promoPass && hasText) {
    try {
      const r = await promoPass({
        system: promoSystemPrompt({ brandName, countryCode: doc.target_country }),
        text: dt.combined,
      });
      modelUsed = r.model ?? modelUsed;
      if (!r.parsed) unparseable = true;
      for (const item of r.items) {
        const original = asString(item.original, 4000);
        if (!original) continue;
        const rawType = asString(item.type)?.toLowerCase().replace(/[\s-]/g, "_") ?? "";
        const type = PROMO_FINDING_TYPES.has(rawType) ? rawType : "promotional_language";
        const idx = dt.combined.indexOf(original);
        const reference = asString(item.regulatory_reference, 300);
        const explanation = asString(item.explanation, 1000);
        findings.push({
          finding_type: type,
          severity: asSeverity(item.severity, "warning"),
          original_text: original,
          suggested_text: asString(item.suggested, 4000),
          // The regulatory reference is what makes a promotional finding
          // actionable for a reviewer, so it is kept with the explanation
          // rather than dropped for lack of a column of its own.
          explanation: [explanation, reference ? `Reference: ${reference}` : null]
            .filter(Boolean).join(" ") || null,
          location: idx >= 0 ? (segmentAt(dt, idx)?.location ?? null) : asString(item.location, 200),
          context_snippet: idx >= 0 ? contextSnippet(dt.combined, idx, idx + original.length) : null,
          terminology_rule_id: null,
        });
      }
    } catch (err) {
      if (!(err instanceof AiUnavailableError)) {
        unparseable = true;
        logger.error(
          { err: (err as Error).message, documentId, tenantId },
          "phrase-safety agent: promotional-language pass failed",
        );
      }
    }
  }

  // --- Assessment 2: safety completeness -----------------------------------
  let safetyScore: number | null = null;
  let missing: MissingSafetyElement[] = [];
  let indication: PhraseSafetyResults["indication_accuracy"] = {
    matches_approved_indication: null,
    notes: null,
  };
  let fairBalance: FairBalanceEstimate = {
    is_ai_estimate: true,
    score: null,
    ratio: null,
    assessment: null,
    note: EMPTY_FAIR_BALANCE_NOTE,
  };

  if (safetyPass && hasText) {
    try {
      const r = await safetyPass({
        system: safetySystemPrompt({ brandName, piSections }),
        text: dt.combined,
      });
      modelUsed = r.model ?? modelUsed;
      if (!r.parsed) unparseable = true;
      const obj = r.object;
      if (obj) {
        safetyScore = asScore(obj.safety_completeness_score);

        const rawMissing = Array.isArray(obj.missing_safety_elements) ? obj.missing_safety_elements : [];
        for (const m of rawMissing) {
          if (typeof m !== "object" || m === null) continue;
          const rec = m as Record<string, unknown>;
          const element = asString(rec.element, 500);
          if (!element) continue;
          const entry: MissingSafetyElement = {
            element,
            pi_section: asString(rec.pi_section, 200),
            pi_text: asString(rec.pi_text, 2000),
            severity: asSeverity(rec.severity, "warning"),
          };
          missing.push(entry);
          findings.push({
            finding_type: "missing_safety_element",
            severity: entry.severity,
            // There is no offending text for something that is ABSENT — the
            // element name is what the reviewer needs to see.
            original_text: entry.element,
            suggested_text: entry.pi_text,
            explanation: entry.pi_section
              ? `Not represented in the promotional content. Source: PI section "${entry.pi_section}".`
              : "Not represented in the promotional content.",
            location: entry.pi_section ? `PI: ${entry.pi_section}` : null,
            context_snippet: null,
            terminology_rule_id: null,
          });
        }
        missing = missing.slice(0, 50);

        const ind = typeof obj.indication_accuracy === "object" && obj.indication_accuracy !== null
          ? obj.indication_accuracy as Record<string, unknown>
          : {};
        const matches = typeof ind.matches_approved_indication === "boolean"
          ? ind.matches_approved_indication
          : null;
        indication = { matches_approved_indication: matches, notes: asString(ind.notes, 2000) };
        if (matches === false) {
          findings.push({
            finding_type: "indication_accuracy",
            severity: "error",
            original_text: indication.notes ?? "Indication does not match the approved indication.",
            suggested_text: null,
            explanation: "The indication stated in this content does not appear to match the approved indication in the linked Prescribing Information.",
            location: "Indication",
            context_snippet: null,
            terminology_rule_id: null,
          });
        }

        const fb = typeof obj.fair_balance_estimate === "object" && obj.fair_balance_estimate !== null
          ? obj.fair_balance_estimate as Record<string, unknown>
          : {};
        fairBalance = {
          is_ai_estimate: true,
          score: asScore(fb.score),
          ratio: asString(fb.ratio, 100),
          assessment: asString(fb.assessment, 2000),
          note: EMPTY_FAIR_BALANCE_NOTE,
        };
        // Deliberately NOT emitted as a finding. A fair-balance "finding" in
        // the same list as real issues is exactly the confusion this feature
        // must avoid: it would read as the enforced gate having failed.
      }
    } catch (err) {
      if (!(err instanceof AiUnavailableError)) {
        unparseable = true;
        logger.error(
          { err: (err as Error).message, documentId, tenantId },
          "phrase-safety agent: safety-completeness pass failed",
        );
      }
    }
  }

  await insertFindings(tdb, runId, documentId, findings);

  const aiUnavailable = promoPass === null && safetyPass === null;
  const results: PhraseSafetyResults = {
    promotional_findings: findings.filter((f) => PROMO_FINDING_TYPES.has(f.finding_type)),
    safety_completeness_score: safetyScore,
    missing_safety_elements: missing,
    indication_accuracy: indication,
    fair_balance_estimate: fairBalance,
    pi_sections_considered: piSections.map((s) => s.section_name),
  };
  const summary: PhraseSafetySummary = {
    promotional_findings: results.promotional_findings.length,
    missing_safety_elements: missing.length,
    safety_completeness_score: safetyScore,
    fair_balance_estimate_score: fairBalance.score,
    total_findings: findings.length,
    severity_breakdown: severityBreakdown(findings),
    ai_unavailable: aiUnavailable,
    ai_response_unparseable: unparseable,
    pi_sections_found: piSections.length,
  };

  await finishRun(tdb, runId, {
    status: aiUnavailable ? "ai_unavailable" : "completed",
    results,
    summary,
    modelUsed,
    durationMs: Date.now() - startedAt,
    // F13 — thin cross-reference into ai_audit_trail; the findings stay in
    // ai_precheck_findings, which is their authority.
    audit: { rawDb: db, tenantId, documentId, userId },
  });

  return {
    run_id: runId,
    status: aiUnavailable ? "ai_unavailable" : "completed",
    summary,
    results,
  };
}

// ---------------------------------------------------------------------------
// Safety summary (GET .../safety-summary)
// ---------------------------------------------------------------------------

export interface EnforcedFairBalanceState {
  /** The REAL gate: services/fairBalance.ts, evaluated right now. */
  satisfied: boolean;
  violations: {
    efficacy_claim_id: number;
    efficacy_claim_text: string;
    missing_paired_claims: { id: number; claim_text: string }[];
  }[];
  description: string;
}

export interface SafetySummary {
  latest_run_id: number | null;
  generated_at: string | null;
  safety_completeness_score: number | null;
  missing_safety_elements: MissingSafetyElement[];
  indication_accuracy: PhraseSafetyResults["indication_accuracy"] | null;
  /** AI ESTIMATE. See the header note. Never a gate. */
  fair_balance_estimate: FairBalanceEstimate | null;
  /** The real, enforced gate's current state — shown next to the estimate. */
  enforced_fair_balance: EnforcedFairBalanceState;
  pi_sections_considered: string[];
}

/**
 * The safety picture for a document: the AI's advisory assessment from the most
 * recent phrase_safety run, PLUS the current state of the REAL enforced Fair
 * Balance gate, evaluated live.
 *
 * Both are returned together on purpose. Showing an AI "fair balance: 72/100"
 * on its own invites a reviewer to read it as the compliance answer. Showing it
 * beside "enforced check: satisfied / 2 paired safety claims missing" makes the
 * distinction impossible to miss.
 */
export async function getSafetySummary(
  tdb: TenantDb,
  documentId: number,
): Promise<SafetySummary> {
  const run = await latestRun(tdb, documentId, "phrase_safety");
  const results = (run?.results ?? null) as PhraseSafetyResults | null;

  // Evaluate the real gate read-only: validateFairBalance signals a violation
  // by throwing, which is exactly what performTransition relies on. Calling it
  // here does not and cannot change anything — it only reads.
  const enforced: EnforcedFairBalanceState = {
    satisfied: true,
    violations: [],
    description:
      "Enforced rule: every efficacy claim linked to this document must also have its canonically paired "
      + "safety claims linked. This is checked inside the transition transaction and blocks the move into "
      + "medical review when unsatisfied.",
  };
  try {
    await validateFairBalance(tdb, documentId);
  } catch (err) {
    if (err instanceof FairBalanceViolationError) {
      enforced.satisfied = false;
      enforced.violations = err.violations.map((v) => ({
        efficacy_claim_id: v.efficacy_claim_id,
        efficacy_claim_text: v.efficacy_claim_text,
        missing_paired_claims: v.missing_paired_claims,
      }));
    } else {
      throw err;
    }
  }

  return {
    latest_run_id: run?.id ?? null,
    generated_at: run?.created_at ?? null,
    safety_completeness_score: results?.safety_completeness_score ?? null,
    missing_safety_elements: results?.missing_safety_elements ?? [],
    indication_accuracy: results?.indication_accuracy ?? null,
    fair_balance_estimate: results?.fair_balance_estimate ?? null,
    enforced_fair_balance: enforced,
    pi_sections_considered: results?.pi_sections_considered ?? [],
  };
}
