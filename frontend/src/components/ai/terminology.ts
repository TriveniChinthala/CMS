// Shared types + badge styling for the terminology surfaces (the admin
// Terminology screen, the inline "teach the AI" popover on document detail,
// and the AI Pre-Review panel).

export type TermType = "prohibited" | "preferred" | "allowed" | "deprecated";
export type TermSeverity = "error" | "warning" | "info";

export interface TerminologyRule {
  id: number;
  term: string;
  term_type: TermType;
  preferred_alternative: string | null;
  category: string | null;
  scope_brand_id: number | null;
  scope_country_code: string | null;
  scope_language: string | null;
  reason: string | null;
  severity: TermSeverity;
  is_active: boolean;
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

type BadgeVariant = "default" | "secondary" | "destructive" | "outline";

export const TERM_TYPE_LABEL: Record<TermType, string> = {
  prohibited: "Prohibited",
  deprecated: "Deprecated",
  // `preferred` stores the NON-preferred form plus the alternative to use —
  // see migration 060. Labelling it "Preferred" in the UI would read backwards.
  preferred: "Non-preferred",
  allowed: "Allowed",
};

export const TERM_TYPE_VARIANT: Record<TermType, BadgeVariant> = {
  prohibited: "destructive",
  deprecated: "destructive",
  preferred: "secondary",
  allowed: "outline",
};

export const SEVERITY_VARIANT: Record<TermSeverity, BadgeVariant> = {
  error: "destructive",
  warning: "default",
  info: "secondary",
};

/**
 * Best-guess category for a phrase a reviewer just selected, so the inline
 * "Mark as Prohibited" form arrives pre-filled instead of blank. Deliberately
 * crude and always editable — a wrong guess costs one dropdown change.
 */
export function guessCategory(text: string): string {
  const t = text.toLowerCase();
  if (/\b(safe|risk|side effect|adverse|tolerat|contraindic|warning)\b/.test(t)) return "safety";
  if (/\b(best|most|superior|proven|guaranteed|miracle|breakthrough|cure|100%)\b/.test(t)) return "promotional";
  if (/\b(first-line|versus|compared|head-to-head|non-inferior)\b/.test(t)) return "claim";
  return "medical";
}
