import { CheckCircle2, XCircle, AlertTriangle, Loader2 } from "lucide-react";

export type CheckStatus = "pass" | "fail" | "warning";

export interface ValidationResult {
  check: string;
  status: CheckStatus;
  message: string;
  detail?: string;
}

export interface ValidationReport {
  can_publish: boolean;
  blockers: ValidationResult[];
  warnings: ValidationResult[];
  checks: ValidationResult[];
}

/**
 * Human labels for the ten check keys. Mirrors CHECK_LABELS in
 * services/publishing/publish-validator.ts — kept in step by hand, which is
 * fine because the server sends the key and a rendered message, so an unknown
 * key degrades to the key itself rather than to a blank row.
 */
const CHECK_LABELS: Record<string, string> = {
  document_status: "Document status",
  approval_code: "Approval code",
  document_expiry: "Expiry",
  country_registration: "Country registration",
  legal_hold: "Legal hold",
  asset_rights: "Asset rights",
  pi_currency: "Prescribing Information currency",
  channel_compatibility: "Channel compatibility",
  translation: "Translations",
  pack_shot: "Pack shots",
};

/**
 * The order the ten checks are shown in, which is the order they run in and
 * roughly the order of severity. Anything the server sends that is not in this
 * list is appended rather than dropped.
 */
const CHECK_ORDER = Object.keys(CHECK_LABELS);

function statusIcon(status: CheckStatus) {
  if (status === "pass") return <CheckCircle2 className="h-4 w-4 text-emerald-600 flex-shrink-0" />;
  if (status === "warning") return <AlertTriangle className="h-4 w-4 text-amber-600 flex-shrink-0" />;
  return <XCircle className="h-4 w-4 text-destructive flex-shrink-0" />;
}

function rowClass(status: CheckStatus): string {
  if (status === "fail") return "border-destructive/40 bg-destructive/5";
  if (status === "warning") return "border-amber-500/40 bg-amber-500/5";
  return "border-border/60";
}

/**
 * The compliance-gate result, rendered as ONE ROW PER FINDING rather than one
 * per check.
 *
 * A single check can produce several findings — three unregistered markets are
 * three separate things to fix, and collapsing them into "country registration:
 * failed" hides two of them. Passing checks collapse to one row each, because
 * "asset rights: OK" said three times says nothing extra.
 */
export function PublishValidationPanel({
  report,
  loading,
  error,
}: {
  report: ValidationReport | null;
  loading?: boolean;
  error?: string | null;
}) {
  if (loading) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground py-6">
        <Loader2 className="h-4 w-4 animate-spin" /> Running compliance checks…
      </div>
    );
  }

  if (error) {
    return (
      <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
        Compliance checks could not be run: {error}
        <p className="text-xs mt-1 text-muted-foreground">
          Publishing is not available until the checks can complete.
        </p>
      </div>
    );
  }

  if (!report) return null;

  const ordered = [...report.checks].sort((a, b) => {
    const ai = CHECK_ORDER.indexOf(a.check);
    const bi = CHECK_ORDER.indexOf(b.check);
    return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
  });

  return (
    <div className="space-y-3" data-testid="publish-validation">
      <div
        className={`rounded-md border p-3 text-sm ${
          report.can_publish
            ? "border-emerald-600/40 bg-emerald-600/5"
            : "border-destructive/40 bg-destructive/5"
        }`}
      >
        {report.can_publish ? (
          <span className="font-medium text-emerald-700 dark:text-emerald-400">
            All compliance checks passed
            {report.warnings.length > 0
              && ` — ${report.warnings.length} warning${report.warnings.length === 1 ? "" : "s"} to acknowledge`}
          </span>
        ) : (
          <span className="font-medium text-destructive">
            {report.blockers.length} issue{report.blockers.length === 1 ? "" : "s"} must be resolved
            before this can be published
          </span>
        )}
      </div>

      <ul className="space-y-1.5">
        {ordered.map((c, i) => (
          <li
            key={`${c.check}-${i}`}
            className={`rounded-md border p-2.5 flex items-start gap-2.5 ${rowClass(c.status)}`}
            data-testid={`check-${c.check}-${c.status}`}
          >
            {statusIcon(c.status)}
            <div className="min-w-0">
              <div className="text-xs font-medium text-muted-foreground">
                {CHECK_LABELS[c.check] ?? c.check}
              </div>
              <div className="text-sm">{c.message}</div>
              {c.detail && (
                <div className="text-xs text-muted-foreground mt-0.5">{c.detail}</div>
              )}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

export default PublishValidationPanel;
