// Phase 2 — AI content generation assistant. Drafts promotional/
// non-promotional copy for a brand, grounded in that brand's voice
// guidelines (Phase 1's brand_voice_guidelines) and the target country's
// regulatory rules, then self-screens the draft with the same heuristic
// used by the MCP check_claim_compliance tool.
import type { Db } from "../db/pg/index.js";
import type { TenantDb } from "../db/pg/tenantDb.js";
import { completeTextWithUsage, isAiAvailable, AiUnavailableError } from "./aiClient.js";
import { screenClaimText, type ComplianceFinding } from "./complianceScreen.js";
import { listScreeningTermStrings } from "./complianceScreeningTerms.js";
import { recordAiInteraction } from "./ai/audit-trail.js";
import { buildPersonaPromptBlock, resolvePersona, type HcpPersonaRow } from "./ai/personas.js";

export interface GenerateContentArgs {
  brandId: number;
  countryCode: string;
  contentType: "promotional" | "non_promotional";
  instructions: string;
  /**
   * F2 — an hcp_personas.persona_code (or a legacy free-text audience string,
   * which resolvePersona also matches). Omitted means no persona block, and the
   * prompt is byte-identical to what it was before this feature.
   */
  audience?: string | null;
  /**
   * F13 — audit context. Optional: the module's existing tests construct args
   * without it, and a missing audit context must never stop a generation.
   */
  audit?: { rawDb: Db; tenantId: number; userId: number | null };
}

export interface GenerateContentResult {
  draftText: string;
  /** F2 — which persona shaped the prompt, or null when none matched. */
  personaApplied: { id: number; code: string; name: string } | null;
  brandName: string;
  brandGuidelinesApplied: boolean;
  regulatoryRulesApplied: number;
  complianceFindings: ComplianceFinding[];
  passed: boolean;
  disclaimer: string;
}

function buildSystemPrompt(opts: {
  brandName: string;
  contentType: string;
  countryCode: string;
  tone: string | null;
  preferredTerms: string[];
  prohibitedTerms: string[];
  rules: { rule_text: string; severity: string }[];
  persona: HcpPersonaRow | null;
}): string {
  const lines = [
    `You are a pharmaceutical promotional content writer drafting ${opts.contentType} copy for the brand "${opts.brandName}", for the ${opts.countryCode} market.`,
    "Write only the copy itself — no preamble, no markdown headers, no explanation.",
    "Every efficacy or safety claim must sound like it comes from approved labeling; never invent clinical data, statistics, or study results.",
  ];
  if (opts.tone) lines.push(`Brand tone: ${opts.tone}.`);
  if (opts.preferredTerms.length) lines.push(`Prefer these terms where natural: ${opts.preferredTerms.join(", ")}.`);
  if (opts.prohibitedTerms.length) lines.push(`Never use these terms: ${opts.prohibitedTerms.join(", ")}.`);
  for (const rule of opts.rules) {
    lines.push(`Regulatory constraint (${opts.countryCode}, ${rule.severity}): ${rule.rule_text}`);
  }
  // F2 — the persona block goes LAST, so its style guidance cannot be read as
  // outranking the regulatory constraints above it.
  const personaBlock = buildPersonaPromptBlock(opts.persona);
  if (personaBlock) lines.push(personaBlock);
  return lines.join("\n");
}

export async function generateContent(tdb: TenantDb, args: GenerateContentArgs): Promise<GenerateContentResult> {
  if (!isAiAvailable()) throw new AiUnavailableError();

  const brand = await tdb.get<{ id: number; name: string }>("SELECT id, name FROM brands WHERE id = ?", [args.brandId]);
  if (!brand) throw new Error(`brand ${args.brandId} not found`);

  const guideline = await tdb.get<{ tone: string | null; preferred_terms: string[]; prohibited_terms: string[] }>(
    "SELECT tone, preferred_terms, prohibited_terms FROM brand_voice_guidelines WHERE brand_id = ?",
    [args.brandId],
  );
  const rules = await tdb.all<{ rule_key: string; rule_text: string; severity: string }>(
    "SELECT rule_key, rule_text, severity FROM regulatory_rules WHERE country_code = ?",
    [args.countryCode.toUpperCase()],
  );

  const persona = await resolvePersona(tdb, args.audience);

  const system = buildSystemPrompt({
    brandName: brand.name,
    contentType: args.contentType,
    countryCode: args.countryCode.toUpperCase(),
    tone: guideline?.tone ?? null,
    preferredTerms: guideline?.preferred_terms ?? [],
    prohibitedTerms: guideline?.prohibited_terms ?? [],
    rules,
    persona,
  });

  const MAX_TOKENS = 1024;
  const completion = await completeTextWithUsage({
    system, prompt: args.instructions, maxTokens: MAX_TOKENS,
  });
  const draftText = completion.text;
  const flaggedTerms = await listScreeningTermStrings(tdb);
  const screen = screenClaimText(draftText, rules, flaggedTerms);

  // F13 — the prompt, the response and the grounding data, recorded before this
  // function returns. Best-effort by design (see ai/audit-trail.ts).
  if (args.audit) {
    void recordAiInteraction(args.audit.rawDb, {
      tenantId: args.audit.tenantId,
      userId: args.audit.userId,
      surface: "content_generation",
      userPrompt: args.instructions,
      systemPrompt: system,
      sourceDataUsed: {
        brand_id: args.brandId,
        brand_name: brand.name,
        country_code: args.countryCode.toUpperCase(),
        content_type: args.contentType,
        brand_voice_guidelines_applied: !!guideline,
        regulatory_rule_keys: rules.map((r) => r.rule_key),
        persona_id: persona?.id ?? null,
        persona_code: persona?.persona_code ?? null,
      },
      rawResponse: draftText,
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
    draftText,
    personaApplied: persona ? { id: persona.id, code: persona.persona_code, name: persona.persona_name } : null,
    brandName: brand.name,
    brandGuidelinesApplied: !!guideline,
    regulatoryRulesApplied: rules.length,
    complianceFindings: screen.findings,
    passed: screen.passed,
    disclaimer: "AI-generated draft. Requires Medical/Legal/Regulatory review before use — never publish unreviewed.",
  };
}
