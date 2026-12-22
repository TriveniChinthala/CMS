// ---------------------------------------------------------------------------
// AI Feature 2 — Pre-Review Agent: spelling, grammar and terminology.
//
// TWO PASSES, DELIBERATELY SEPARATE:
//
//   1. An LLM pass for spelling/grammar/punctuation/capitalization. This is the
//      part that genuinely needs a model: "empagliflozin" is not a typo,
//      "HbA1c" is not a capitalization error, and "(Smith et al., 2023)" is not
//      a punctuation error. A spell-checker gets all three wrong.
//
//   2. A fully deterministic terminology pass (services/terminologyRules.ts).
//      Whether the word "safe" appears is not a judgement call, and a reviewer
//      in a regulated MLR process needs to be able to see exactly which rule
//      fired and why. Asking a model to do it would make the result
//      non-reproducible and unauditable for no gain.
//
// The LLM pass degrades: with no ANTHROPIC_API_KEY the run is still recorded
// (status 'ai_unavailable'), the terminology findings are still produced and
// persisted, and the caller gets a clear flag. That matches the contract every
// other AI service in this codebase follows (see aiContentGenerator).
// ---------------------------------------------------------------------------

import type { Db } from "../../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../../db/pg/tenantDb.js";
import { logger } from "../../lib/logger.js";
import { isAiAvailable, AiUnavailableError } from "../aiClient.js";
import {
  loadEffectiveTerminology,
  scopeForDocument,
  scanTextForTerms,
  type EffectiveTerminology,
} from "../terminologyRules.js";
import {
  gatherDocumentText,
  segmentAt,
  contextSnippet,
  type DocumentText,
} from "./document-content.js";
import { completeJson, tryParseJsonArray, asString, asSeverity } from "./llm-json.js";
import {
  startRun,
  finishRun,
  insertFindings,
  severityBreakdown,
  type NewFinding,
  type PrecheckTrigger,
  type SeverityBreakdown,
} from "./precheck-store.js";

export interface SpellingGrammarSummary {
  spelling_errors: number;
  grammar_errors: number;
  prohibited_terms: number;
  missing_preferred_terms: number;
  total_findings: number;
  severity_breakdown: SeverityBreakdown;
  /** true when the LLM pass could not run (no API key) — terminology still ran. */
  ai_unavailable: boolean;
  /** true when the model replied but its JSON could not be parsed even on retry. */
  ai_response_unparseable: boolean;
  terminology_sources: EffectiveTerminology["counts"];
  assets_scanned: string[];
  assets_skipped: { asset_id: number; file_name: string; reason: string }[];
}

export interface RunSpellingGrammarResult {
  run_id: number;
  status: "completed" | "ai_unavailable";
  summary: SpellingGrammarSummary;
  findings: NewFinding[];
}

const LLM_FINDING_TYPES = new Set(["spelling", "grammar", "punctuation", "capitalization"]);

/**
 * The model half of the agent, behind a seam.
 *
 * Production callers never pass one — the default below is used, which goes
 * through the shared aiClient like every other AI service here. The seam
 * exists so the deterministic behaviour around the call (source-marker
 * location recovery, severity coercion, the run/finding records, the summary)
 * can be tested exhaustively against a canned reply instead of spending real
 * tokens on every `pnpm test`. See tests/aiPrecheckSpellingGrammar.test.ts,
 * which covers the real call path separately and only on request.
 */
export interface LanguagePassResult {
  items: Record<string, unknown>[];
  model: string | null;
  parsed: boolean;
}
export type LanguagePass = (input: { system: string; text: string }) => Promise<LanguagePassResult>;

const defaultLanguagePass: LanguagePass = async ({ system, text }) => {
  const result = await completeJson<Record<string, unknown>[]>({
    system,
    prompt: text,
    maxTokens: 4096,
    parse: tryParseJsonArray,
    fallback: [],
    label: "spelling_grammar",
  });
  return { items: result.value, model: result.model, parsed: result.parsed };
};

// Abbreviations a pharma reviewer expects to see and that a general-purpose
// grammar check reliably mangles. Sent to the model as an explicit never-flag
// list rather than relied on implicitly.
const PROTECTED_ABBREVIATIONS = [
  "CV", "HbA1c", "eGFR", "T2DM", "T1DM", "BP", "LDL", "HDL", "MACE", "HF", "CKD",
  "ITT", "PP", "CI", "HR", "OR", "RR", "SD", "SE", "AE", "SAE", "ADR", "PI", "ISI",
  "FDA", "EMA", "CDSCO", "MHRA", "PMDA", "QD", "BID", "TID", "PRN", "IV", "PO", "SC",
];

function buildSystemPrompt(ctx: {
  brandName: string | null;
  moleculeName: string | null;
  allowedTerms: string[];
  piTerms: string[];
}): string {
  const lines = [
    "You are a meticulous pharmaceutical copy editor reviewing promotional/medical content before Medical-Legal-Regulatory review.",
    "Your ONLY job in this pass is objective language mechanics: spelling, grammar, punctuation and capitalization.",
    "",
    "NEVER flag as an error:",
    "- Drug, molecule, INN, brand or excipient names, however unusual they look (e.g. empagliflozin, dapagliflozin, levonadifloxacin).",
    "- Medical, anatomical or pharmacological terminology.",
    `- Standard clinical abbreviations and acronyms, including: ${PROTECTED_ABBREVIATIONS.join(", ")}.`,
    "- Citation and reference formats, e.g. \"(Smith et al., 2023)\", \"Data on file\", \"NCT01131676\".",
    "- Units, dose strengths and statistics, e.g. \"10 mg\", \"25 mg once daily\", \"p<0.001\", \"95% CI 0.74-0.88\".",
    "- Deliberate title-case or ALL-CAPS in headings, product lock-ups and section labels.",
    "- Word choice, tone, promotional claims or regulatory issues. A DIFFERENT pass handles those; reporting them here is noise.",
    "",
    "DO flag: genuine misspellings of ordinary English words, subject-verb disagreement, tense inconsistency,",
    "missing or doubled words, run-on sentences, misplaced or missing punctuation, and inconsistent capitalization of ordinary words.",
    "",
    "The input text is divided by source markers on their own lines, such as [TITLE], [DESCRIPTION:headline], [CLAIM:12] or [ASSET:3 p2].",
    "Use the nearest preceding marker as the `location` of each finding. Never invent a location.",
    "",
    "Respond with ONLY a JSON array (no prose, no markdown fences). Each element:",
    '{"type":"spelling"|"grammar"|"punctuation"|"capitalization","original":"the exact text as it appears","suggested":"the corrected text","explanation":"one short sentence","location":"the marker","severity":"error"|"warning"|"info"}',
    "`original` MUST be copied verbatim from the input so it can be located. If there is nothing to report, respond with exactly [].",
  ];
  if (ctx.brandName) lines.push(`\nThe brand name in this document is "${ctx.brandName}" — it is spelled correctly.`);
  if (ctx.moleculeName) lines.push(`The molecule (INN) is "${ctx.moleculeName}" — it is spelled correctly.`);
  if (ctx.allowedTerms.length) {
    lines.push(`These terms are approved vocabulary for this tenant and are spelled correctly: ${ctx.allowedTerms.slice(0, 200).join(", ")}.`);
  }
  if (ctx.piTerms.length) {
    lines.push(`These terms appear in the linked Prescribing Information and are spelled correctly: ${ctx.piTerms.slice(0, 200).join(", ")}.`);
  }
  return lines.join("\n");
}

/**
 * Distinctive vocabulary from the document's linked PI sections, so the model
 * is told up front that those words are correct. Only capitalised or long words
 * are taken — ordinary English from the PI adds nothing but prompt length.
 */
function piVocabulary(sections: { content: string | null }[]): string[] {
  const out = new Set<string>();
  for (const s of sections) {
    for (const w of (s.content ?? "").match(/[A-Za-z][A-Za-z-]{7,}/g) ?? []) {
      if (/[A-Z]/.test(w.slice(1)) || w.length >= 10) out.add(w);
      if (out.size >= 200) return [...out];
    }
  }
  return [...out];
}

async function loadModelContext(tdb: TenantDb, documentId: number) {
  const doc = await tdb.get<{
    id: number; brand_id: number | null; molecule_id: number | null;
    target_country: string | null; countries_json: string | null; languages_json: string | null;
  }>(
    `SELECT id, brand_id, molecule_id, target_country, countries_json, languages_json
       FROM documents WHERE id = ?`,
    [documentId],
  );
  if (!doc) throw new Error(`document ${documentId} not found`);

  const brand = doc.brand_id == null ? null
    : (await tdb.get<{ name: string }>("SELECT name FROM brands WHERE id = ?", [doc.brand_id]))?.name ?? null;
  const molecule = doc.molecule_id == null ? null
    : (await tdb.get<{ inn_name: string }>("SELECT inn_name FROM molecules WHERE id = ?", [doc.molecule_id]))?.inn_name ?? null;

  // PI sections for this document's brand + country. pi_documents has no
  // direct document link, so the brand (and country when the document has one)
  // is the join — the same relationship the claims/PI linkage uses.
  let piSections: { section_name: string; content: string | null }[] = [];
  if (doc.brand_id != null) {
    piSections = await tdb.all<{ section_name: string; content: string | null }>(
      `SELECT s.section_name, s.content
         FROM pi_sections s
         JOIN pi_documents p ON p.id = s.pi_document_id
        WHERE p.brand_id = ? AND p.status = 'active'
        ORDER BY p.id DESC, s.ordinal`,
      [doc.brand_id],
    );
  }

  return { doc, brand, molecule, piSections };
}

export async function runSpellingGrammarCheck(
  db: Db,
  tenantId: number,
  documentId: number,
  userId: number | null,
  opts: {
    triggeredBy?: PrecheckTrigger;
    includeAssets?: boolean;
    /**
     * Test seam only — see LanguagePass. Production callers omit this, and the
     * real aiClient-backed pass is used when a key is configured. Passing
     * `null` explicitly simulates "no API key" without touching global config.
     */
    languagePass?: LanguagePass | null;
  } = {},
): Promise<RunSpellingGrammarResult> {
  const tdb = getTenantDb(db, tenantId);
  const startedAt = Date.now();

  const { doc, brand, molecule, piSections } = await loadModelContext(tdb, documentId);
  const terminology = await loadEffectiveTerminology(tdb, scopeForDocument(doc));
  const dt: DocumentText = await gatherDocumentText(tdb, tenantId, documentId, {
    includeAssets: opts.includeAssets ?? true,
  });

  const runId = await startRun(tdb, {
    documentId,
    runType: "spelling_grammar",
    inputText: dt.combined,
    triggeredBy: opts.triggeredBy ?? "manual",
    runBy: userId,
  });

  // --- Pass 2 first (it cannot fail): deterministic terminology ------------
  const { violations, nonPreferred } = scanTextForTerms(dt.combined, terminology);
  const findings: NewFinding[] = [];

  for (const m of violations) {
    findings.push({
      finding_type: "prohibited_term",
      severity: m.term.severity,
      original_text: m.foundText,
      suggested_text: m.term.preferredAlternative,
      explanation: m.term.reason
        ?? `"${m.term.term}" is configured as a prohibited term for this document's scope.`,
      location: segmentAt(dt, m.start)?.location ?? null,
      context_snippet: contextSnippet(dt.combined, m.start, m.end),
      terminology_rule_id: m.term.ruleId,
    });
  }
  for (const m of nonPreferred) {
    findings.push({
      finding_type: "missing_preferred_term",
      severity: "info",
      original_text: m.foundText,
      suggested_text: m.term.preferredAlternative,
      explanation: m.term.reason
        ?? `Prefer "${m.term.preferredAlternative ?? "the approved term"}" over "${m.term.term}".`,
      location: segmentAt(dt, m.start)?.location ?? null,
      context_snippet: contextSnippet(dt.combined, m.start, m.end),
      terminology_rule_id: m.term.ruleId,
    });
  }

  // --- Pass 1: the LLM -----------------------------------------------------
  let aiUnavailable = false;
  let unparseable = false;
  let modelUsed: string | null = null;
  let spelling = 0;
  let grammar = 0;

  const languagePass = opts.languagePass !== undefined
    ? opts.languagePass
    : (isAiAvailable() ? defaultLanguagePass : null);

  if (!languagePass) {
    aiUnavailable = true;
    logger.info(
      { documentId, tenantId },
      "spelling-grammar agent: no ANTHROPIC_API_KEY — terminology scan only",
    );
  } else if (dt.combined.trim().length === 0) {
    // Nothing to check; skip the call rather than pay for an empty one.
    logger.info({ documentId }, "spelling-grammar agent: document has no text, skipping the model call");
  } else {
    const system = buildSystemPrompt({
      brandName: brand,
      moleculeName: molecule,
      allowedTerms: terminology.allowed.map((t) => t.term),
      piTerms: piVocabulary(piSections),
    });
    try {
      const result = await languagePass({ system, text: dt.combined });
      modelUsed = result.model;
      unparseable = !result.parsed;
      for (const item of result.items) {
        const original = asString(item.original, 4000);
        if (!original) continue;
        const rawType = asString(item.type)?.toLowerCase() ?? "";
        const type = LLM_FINDING_TYPES.has(rawType) ? rawType : "grammar";
        if (type === "spelling") spelling++; else grammar++;
        // Prefer a location we can verify over the model's claim about one.
        const idx = dt.combined.indexOf(original);
        const seg = idx >= 0 ? segmentAt(dt, idx) : null;
        findings.push({
          finding_type: type,
          severity: asSeverity(item.severity, type === "spelling" ? "warning" : "info"),
          original_text: original,
          suggested_text: asString(item.suggested, 4000),
          explanation: asString(item.explanation, 1000),
          location: seg?.location ?? asString(item.location, 200),
          context_snippet: idx >= 0 ? contextSnippet(dt.combined, idx, idx + original.length) : null,
          terminology_rule_id: null,
        });
      }
    } catch (err) {
      if (err instanceof AiUnavailableError) {
        aiUnavailable = true;
      } else {
        // A transport/model failure must not lose the terminology findings we
        // already have. Record the run as completed-with-no-LLM-findings and
        // surface the condition in the summary.
        unparseable = true;
        logger.error(
          { err: (err as Error).message, documentId, tenantId },
          "spelling-grammar agent: model call failed — keeping terminology findings",
        );
      }
    }
  }

  await insertFindings(tdb, runId, documentId, findings);

  const summary: SpellingGrammarSummary = {
    spelling_errors: spelling,
    grammar_errors: grammar,
    prohibited_terms: violations.length,
    missing_preferred_terms: nonPreferred.length,
    total_findings: findings.length,
    severity_breakdown: severityBreakdown(findings),
    ai_unavailable: aiUnavailable,
    ai_response_unparseable: unparseable,
    terminology_sources: terminology.counts,
    assets_scanned: dt.assetsScanned,
    assets_skipped: dt.assetsSkipped,
  };

  await finishRun(tdb, runId, {
    status: aiUnavailable ? "ai_unavailable" : "completed",
    results: { findings },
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
    findings,
  };
}
