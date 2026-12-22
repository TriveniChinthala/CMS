import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch, apiPost } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { ChevronDown, ChevronRight, RefreshCw, ShieldAlert } from "lucide-react";

// Innovation Feature 1 — compliance risk score.
// One definition of the band, colour and label, shared by the document detail
// badge, the documents-list chip and the risk-distribution analytics, so the
// three surfaces can never drift apart (same discipline as PriorityBadge).

export const RISK_LEVELS = ["low", "medium", "high", "critical"] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

export const RISK_META: Record<RiskLevel, {
  label: string; chip: string; ring: string; text: string; dot: string;
}> = {
  low: {
    label: "Low", chip: "bg-emerald-500/10 text-emerald-700 border-emerald-500/30",
    ring: "stroke-emerald-500", text: "text-emerald-700", dot: "bg-emerald-500",
  },
  medium: {
    label: "Medium", chip: "bg-amber-500/10 text-amber-700 border-amber-500/30",
    ring: "stroke-amber-500", text: "text-amber-700", dot: "bg-amber-500",
  },
  high: {
    label: "High", chip: "bg-orange-500/10 text-orange-700 border-orange-500/30",
    ring: "stroke-orange-500", text: "text-orange-700", dot: "bg-orange-500",
  },
  critical: {
    label: "Critical", chip: "bg-red-500/10 text-red-700 border-red-500/30",
    ring: "stroke-red-600", text: "text-red-700", dot: "bg-red-600",
  },
};

export function riskLevelOf(score: number | null | undefined): RiskLevel | null {
  if (score == null) return null;
  if (score <= 25) return "low";
  if (score <= 50) return "medium";
  if (score <= 75) return "high";
  return "critical";
}

export interface RiskFactor { score: number; weight: number; detail: string }
export interface RiskScoreResponse {
  score: number | null;
  level: RiskLevel | null;
  breakdown: Record<string, RiskFactor>;
  computed_at: string | null;
}

const FACTOR_LABELS: Record<string, string> = {
  claims_density: "Claims Density",
  content_type: "Content Type Risk",
  country_tier: "Country Regulatory Tier",
  safety_ratio: "Safety Content Ratio",
  historical_rejection: "Historical Rejection Rate",
  product_age: "New vs Existing Product",
  author_experience: "Author Experience",
  mlr_failures: "MLR Checklist Failures",
};

/** Compact chip for list rows. */
export function RiskChip({ score, className }: { score: number | null | undefined; className?: string }) {
  const level = riskLevelOf(score);
  if (level == null) {
    return (
      <span className={cn("inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] text-muted-foreground border-border", className)}>
        —
      </span>
    );
  }
  const meta = RISK_META[level];
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] uppercase tracking-wide font-medium",
        meta.chip, className,
      )}
      title={`Compliance risk ${score} / 100 — ${meta.label}`}
      data-testid={`chip-risk-${level}`}
    >
      <span className={cn("h-1.5 w-1.5 rounded-full", meta.dot)} />
      {score} {meta.label}
    </span>
  );
}

/** Circular 0-100 dial. */
function RiskDial({ score, level, size = 56 }: { score: number; level: RiskLevel; size?: number }) {
  const meta = RISK_META[level];
  const stroke = 5;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const filled = (Math.max(0, Math.min(100, score)) / 100) * c;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={`Compliance risk ${score} out of 100`}>
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={stroke} className="stroke-muted" />
      <circle
        cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={stroke} strokeLinecap="round"
        className={meta.ring}
        strokeDasharray={`${filled} ${c - filled}`}
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
      />
      <text
        x="50%" y="50%" dominantBaseline="central" textAnchor="middle"
        className={cn("text-[15px] font-semibold", meta.text)} fill="currentColor"
      >
        {score}
      </text>
    </svg>
  );
}

/**
 * Full risk panel for the document detail page: dial, band, expandable
 * per-factor breakdown and a manual Recompute action.
 *
 * `showAssignmentHint` surfaces the "route this to a senior reviewer" guidance
 * where assignment happens. Reviewer REASSIGNMENT itself stays a human
 * decision through the existing reassign endpoint — this feature makes the
 * risk visible at the point of that decision rather than automating it away.
 */
export function RiskScorePanel({
  documentId, showAssignmentHint = true, canRecompute = true,
}: {
  documentId: number;
  showAssignmentHint?: boolean;
  canRecompute?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["risk-score", documentId],
    queryFn: () => apiFetch<RiskScoreResponse>(`/api/documents/${documentId}/risk-score`),
  });
  const recompute = useMutation({
    mutationFn: () => apiPost<RiskScoreResponse>(`/api/documents/${documentId}/risk-score/recompute`, {}),
    onSuccess: (data) => {
      qc.setQueryData(["risk-score", documentId], data);
      void qc.invalidateQueries({ queryKey: ["analytics", "risk-distribution"] });
    },
  });

  if (q.isLoading) {
    return <Card className="p-4 text-sm text-muted-foreground">Computing compliance risk…</Card>;
  }
  const data = q.data;
  const level = data?.level ?? riskLevelOf(data?.score);
  if (!data || data.score == null || level == null) {
    return (
      <Card className="p-4 flex items-center justify-between gap-3">
        <div className="text-sm text-muted-foreground">No compliance risk score yet.</div>
        {canRecompute && (
          <Button size="sm" variant="outline" onClick={() => recompute.mutate()} disabled={recompute.isPending}>
            <RefreshCw className={cn("h-3.5 w-3.5 mr-1", recompute.isPending && "animate-spin")} />
            Compute
          </Button>
        )}
      </Card>
    );
  }

  const meta = RISK_META[level];
  const factors = Object.entries(data.breakdown)
    .map(([code, f]) => ({ code, ...f }))
    // Highest weighted contribution first — the reviewer should see what is
    // actually driving the number, not an alphabetical list.
    .sort((a, b) => b.score * b.weight - a.score * a.weight);

  return (
    <Card className="p-4" data-testid="panel-risk-score">
      <div className="flex items-start gap-4">
        <RiskDial score={data.score} level={level} />
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <ShieldAlert className={cn("h-4 w-4", meta.text)} />
            <span className="font-medium text-sm">Compliance Risk</span>
            <span className={cn("px-1.5 py-0.5 rounded border text-[10px] uppercase tracking-wide font-medium", meta.chip)}>
              {meta.label}
            </span>
          </div>
          <p className="text-xs text-muted-foreground mt-1">
            {data.score} / 100 — predicted likelihood of compliance findings during MLR review.
            {data.computed_at ? ` Computed ${new Date(data.computed_at).toLocaleString()}.` : ""}
          </p>
          {showAssignmentHint && (level === "high" || level === "critical") && (
            <p className={cn("text-xs mt-1.5 font-medium", meta.text)}>
              High-risk material — assign a senior reviewer and allow extra review time.
            </p>
          )}
          {/* flex-wrap + 44px-tall buttons below sm: at 375px these two sat on
              one 264px row inside a 237px column and spilled past the card. */}
          <div className="flex flex-wrap items-center gap-2 mt-2">
            <Button size="sm" variant="ghost" className="min-h-11 sm:min-h-0 h-auto sm:h-7 px-2 text-xs" onClick={() => setOpen((v) => !v)}>
              {open ? <ChevronDown className="h-3.5 w-3.5 mr-1" /> : <ChevronRight className="h-3.5 w-3.5 mr-1" />}
              {open ? "Hide" : "Show"} breakdown
            </Button>
            {canRecompute && (
              <Button
                size="sm" variant="ghost" className="min-h-11 sm:min-h-0 h-auto sm:h-7 px-2 text-xs"
                onClick={() => recompute.mutate()} disabled={recompute.isPending}
              >
                <RefreshCw className={cn("h-3.5 w-3.5 mr-1", recompute.isPending && "animate-spin")} />
                Recompute
              </Button>
            )}
          </div>
        </div>
      </div>

      {open && (
        <div className="mt-3 border-t pt-3 space-y-2">
          {factors.map((f) => {
            const fLevel = riskLevelOf(f.score)!;
            return (
              <div key={f.code} className="flex items-start gap-3 text-xs">
                <div className="w-44 flex-shrink-0 font-medium">{FACTOR_LABELS[f.code] ?? f.code}</div>
                <div className="w-28 flex-shrink-0">
                  <div className="h-1.5 rounded bg-muted overflow-hidden">
                    <div
                      className={cn("h-full rounded", RISK_META[fLevel].dot)}
                      style={{ width: `${Math.max(2, f.score)}%` }}
                    />
                  </div>
                  <div className="text-[10px] text-muted-foreground mt-0.5">
                    {f.score}/100 · weight {f.weight}
                  </div>
                </div>
                <div className="flex-1 text-muted-foreground">{f.detail}</div>
              </div>
            );
          })}
          <p className="text-[10px] text-muted-foreground pt-1">
            Overall score is the weighted average of the active factors. An administrator can
            change the weights under Admin → Risk Score Configuration.
          </p>
        </div>
      )}
    </Card>
  );
}
