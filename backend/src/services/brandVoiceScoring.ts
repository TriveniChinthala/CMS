// Phase 3 — brand voice + compliance scoring. Pure heuristic (no AI model
// call, no ANTHROPIC_API_KEY dependency) so it works in every environment:
// scores a piece of text against a brand's voice guidelines (Phase 1's
// brand_voice_guidelines) and a country's regulatory rules, reusing the same
// compliance screen as the MCP tool and the content generator (Phase 2).
import type { TenantDb } from "../db/pg/tenantDb.js";
import { screenClaimText, type ComplianceFinding } from "./complianceScreen.js";
import { listScreeningTermStrings } from "./complianceScreeningTerms.js";

export interface BrandVoiceFinding {
  type: "prohibited_term_used" | "preferred_term_used";
  term: string;
}

export interface ScoreContentArgs {
  brandId: number;
  countryCode: string;
  text: string;
}

export interface ScoreContentResult {
  overallScore: number;
  brandVoiceScore: number;
  complianceScore: number;
  brandVoiceFindings: BrandVoiceFinding[];
  complianceFindings: ComplianceFinding[];
  passed: boolean;
  disclaimer: string;
}

function scoreBrandVoice(text: string, preferredTerms: string[], prohibitedTerms: string[]): {
  score: number;
  findings: BrandVoiceFinding[];
} {
  const lower = text.toLowerCase();
  const findings: BrandVoiceFinding[] = [];
  let score = 100;
  for (const term of prohibitedTerms) {
    if (term && lower.includes(term.toLowerCase())) {
      findings.push({ type: "prohibited_term_used", term });
      score -= 25;
    }
  }
  for (const term of preferredTerms) {
    if (term && lower.includes(term.toLowerCase())) {
      findings.push({ type: "preferred_term_used", term });
    }
  }
  return { score: Math.max(0, score), findings };
}

function scoreCompliance(findings: ComplianceFinding[]): number {
  let score = 100;
  for (const f of findings) {
    score -= f.severity === "must" ? 30 : 5;
  }
  return Math.max(0, score);
}

export async function scoreContent(tdb: TenantDb, args: ScoreContentArgs): Promise<ScoreContentResult> {
  const brand = await tdb.get<{ id: number }>("SELECT id FROM brands WHERE id = ?", [args.brandId]);
  if (!brand) throw new Error(`brand ${args.brandId} not found`);

  const guideline = await tdb.get<{ preferred_terms: string[]; prohibited_terms: string[] }>(
    "SELECT preferred_terms, prohibited_terms FROM brand_voice_guidelines WHERE brand_id = ?",
    [args.brandId],
  );
  const rules = await tdb.all<{ rule_key: string; rule_text: string; severity: string }>(
    "SELECT rule_key, rule_text, severity FROM regulatory_rules WHERE country_code = ?",
    [args.countryCode.toUpperCase()],
  );

  const flaggedTerms = await listScreeningTermStrings(tdb);
  const voice = scoreBrandVoice(args.text, guideline?.preferred_terms ?? [], guideline?.prohibited_terms ?? []);
  const compliance = screenClaimText(args.text, rules, flaggedTerms);
  const complianceScore = scoreCompliance(compliance.findings);

  return {
    overallScore: Math.round((voice.score + complianceScore) / 2),
    brandVoiceScore: voice.score,
    complianceScore,
    brandVoiceFindings: voice.findings,
    complianceFindings: compliance.findings,
    passed: compliance.passed && voice.findings.every((f) => f.type !== "prohibited_term_used"),
    disclaimer: "Heuristic scoring only. Does not replace Medical/Legal/Regulatory review.",
  };
}
