// Phase 7 — AI content repurposing agent. Takes an existing document's
// approved text and rewrites it into a different format (e.g. a short
// social post from a long leave-behind) without inventing new claims,
// then screens the result the same way every other AI surface here does.
//
// Unlike Phase 6 (localization), this does not create a new document — a
// repurposed format is typically a one-off export (a social caption, an
// email snippet), not itself a promotional asset that needs its own
// approval workflow entry. If a given output does need to become a real
// document, the existing "save_draft_to_cms" MCP tool / document creation
// flow already covers that; duplicating it here would be scope creep for
// what this phase actually needs (see Decision Guidance: simplest approach).
import type { Db } from "../db/pg/index.js";
import type { TenantDb } from "../db/pg/tenantDb.js";
import { completeTextWithUsage, isAiAvailable, AiUnavailableError } from "./aiClient.js";
import { screenClaimText, type ComplianceFinding } from "./complianceScreen.js";
import { listScreeningTermStrings } from "./complianceScreeningTerms.js";
import { extractTextFields, SOURCE_DOC_COLUMNS, type SourceDocRow } from "./documentText.js";
import { recordAiInteraction } from "./ai/audit-trail.js";

export interface RepurposeContentArgs {
  documentId: number;
  targetFormat: string; // free-text description, e.g. "60-word LinkedIn post", "email subject + one-line teaser"
  additionalInstructions?: string;
  /** F13 — audit context; optional, and never load-bearing for the generation. */
  audit?: { rawDb: Db; tenantId: number; userId: number | null };
}

export interface RepurposeContentResult {
  sourceDocumentId: number;
  sourceTitle: string;
  targetFormat: string;
  repurposedText: string;
  complianceFindings: ComplianceFinding[];
  passed: boolean;
  disclaimer: string;
}

export async function repurposeContent(tdb: TenantDb, args: RepurposeContentArgs): Promise<RepurposeContentResult> {
  if (!isAiAvailable()) throw new AiUnavailableError();

  const doc = await tdb.get<SourceDocRow>(`SELECT ${SOURCE_DOC_COLUMNS} FROM documents WHERE id = ?`, [args.documentId]);
  if (!doc) throw new Error(`document ${args.documentId} not found`);

  const version = doc.current_version_id
    ? await tdb.get<{ data_json: string }>("SELECT data_json FROM document_versions WHERE id = ?", [doc.current_version_id])
    : undefined;
  const originalData: Record<string, unknown> = version ? JSON.parse(version.data_json) : {};
  const textFields = extractTextFields(originalData);
  const sourceText = [doc.title, ...Object.values(textFields)].join("\n\n");

  const rules = doc.target_country
    ? await tdb.all<{ rule_key: string; rule_text: string; severity: string }>(
        "SELECT rule_key, rule_text, severity FROM regulatory_rules WHERE country_code = ?",
        [doc.target_country.toUpperCase()],
      )
    : [];

  const system = [
    "You repurpose approved pharmaceutical promotional content into a different format.",
    `Target format: ${args.targetFormat}.`,
    "Use ONLY facts and claims present in the source content below — never invent new clinical claims, statistics, or study results.",
    "Write only the repurposed copy itself — no preamble, no explanation.",
    args.additionalInstructions ? `Additional instructions: ${args.additionalInstructions}` : "",
    ...rules.map((r) => `Regulatory constraint (${r.severity}): ${r.rule_text}`),
  ].filter(Boolean).join("\n");

  const MAX_TOKENS = 512;
  const completion = await completeTextWithUsage({
    system, prompt: sourceText, maxTokens: MAX_TOKENS,
  });
  const repurposedText = completion.text;
  const flaggedTerms = await listScreeningTermStrings(tdb);
  const screen = screenClaimText(repurposedText, rules, flaggedTerms);

  if (args.audit) {
    void recordAiInteraction(args.audit.rawDb, {
      tenantId: args.audit.tenantId,
      userId: args.audit.userId,
      surface: "repurposing",
      documentId: doc.id,
      userPrompt: sourceText,
      systemPrompt: system,
      sourceDataUsed: {
        source_document_id: doc.id,
        source_version_id: doc.current_version_id,
        target_format: args.targetFormat,
        regulatory_rule_keys: rules.map((r) => r.rule_key),
      },
      rawResponse: repurposedText,
      parsedResponse: {
        compliance_passed: screen.passed,
        finding_count: screen.findings.length,
      },
      modelUsed: completion.model,
      maxTokens: MAX_TOKENS,
      inputTokens: completion.inputTokens,
      outputTokens: completion.outputTokens,
      responseTimeMs: completion.responseTimeMs,
    });
  }

  return {
    sourceDocumentId: doc.id,
    sourceTitle: doc.title,
    targetFormat: args.targetFormat,
    repurposedText,
    complianceFindings: screen.findings,
    passed: screen.passed,
    disclaimer: "AI-generated repurposed draft. Requires Medical/Legal/Regulatory review before use.",
  };
}
