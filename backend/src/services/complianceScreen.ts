// Shared heuristic claim-compliance screening — used by the MCP
// check_claim_compliance tool (mcp/tools.ts), the AI content generator
// (Phase 2) and the compliance scoring page (Phase 3), so all three surfaces
// flag the exact same patterns instead of drifting apart.
//
// This is a rule-of-thumb screen only — it flags patterns a human reviewer
// should look at. It is NOT a substitute for Medical/Legal/Regulatory review
// and must never be presented to a user as a compliance determination.
//
// The flagged-term list is tenant-configurable (compliance_screening_terms —
// see migration 040 and services/complianceScreeningTerms.ts), not a
// hardcoded constant: callers fetch it from the tenant's own DB and pass it
// in here, the same way `rules` is already sourced. DEFAULT_FLAGGED_TERMS
// below is only the migration's seed value / a fallback for callers with no
// DB handle (e.g. a unit test) — real call sites should always pass the
// tenant's actual configured list.
export const DEFAULT_FLAGGED_TERMS = [
  "best", "safest", "most effective", "no side effects", "completely safe", "guaranteed", "cure",
];

export interface RegulatoryRuleLite {
  rule_key: string;
  rule_text?: string;
  severity: string;
}

export interface ComplianceFinding {
  rule_key: string;
  message: string;
  severity: string;
}

export interface ComplianceScreenResult {
  passed: boolean;
  findings: ComplianceFinding[];
  disclaimer: string;
}

export function screenClaimText(
  claimText: string,
  rules: RegulatoryRuleLite[],
  flaggedTerms: string[] = DEFAULT_FLAGGED_TERMS,
): ComplianceScreenResult {
  const lower = claimText.toLowerCase();
  const hits = flaggedTerms.filter((term) => lower.includes(term.toLowerCase()));
  const hasSubstantiationRule = rules.some((r) => r.rule_key === "substantiation_required");
  const hasFairBalanceRule = rules.some((r) => r.rule_key === "fair_balance_required");
  const findings: ComplianceFinding[] = [];
  if (hits.length > 0) {
    findings.push({
      rule_key: "no_superlatives_unqualified",
      message: `Contains unqualified superlative/absolute language: ${hits.join(", ")}`,
      severity: "must",
    });
  }
  if (hasSubstantiationRule) {
    findings.push({
      rule_key: "substantiation_required",
      message: "Verify this claim has an approved, referenced source before use — not automatically checkable.",
      severity: "info",
    });
  }
  if (hasFairBalanceRule && !/\brisk|side effect|adverse|warning\b/i.test(claimText)) {
    findings.push({
      rule_key: "fair_balance_required",
      message: "No risk/safety language detected alongside this efficacy claim — verify fair balance separately.",
      severity: "info",
    });
  }
  return {
    passed: findings.every((f) => f.severity !== "must"),
    findings,
    disclaimer: "Heuristic screening only. Does not replace Medical/Legal/Regulatory review.",
  };
}
