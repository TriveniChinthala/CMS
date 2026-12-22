import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  CalendarClock, ChevronDown, ChevronRight, RefreshCw,
  CheckCircle2, AlertTriangle, AlertCircle, XCircle, HelpCircle,
} from "lucide-react";

// Innovation Feature 3 — predictive SLA forecasting.
// Shared band definition so the document badge, the Insights donut and the
// at-risk list can never label the same prediction differently.

export const SLA_RISK_LEVELS = ["on_track", "at_risk", "likely_miss", "will_miss", "unknown"] as const;
export type SlaRiskLevel = (typeof SLA_RISK_LEVELS)[number];

export const SLA_RISK_META: Record<SlaRiskLevel, {
  label: string; chip: string; text: string; dot: string; hex: string;
}> = {
  on_track: {
    label: "On track", chip: "bg-emerald-500/10 text-emerald-700 border-emerald-500/30",
    text: "text-emerald-700", dot: "bg-emerald-500", hex: "#10b981",
  },
  at_risk: {
    label: "At risk", chip: "bg-amber-500/10 text-amber-700 border-amber-500/30",
    text: "text-amber-700", dot: "bg-amber-500", hex: "#f59e0b",
  },
  likely_miss: {
    label: "Likely to miss", chip: "bg-orange-500/10 text-orange-700 border-orange-500/30",
    text: "text-orange-700", dot: "bg-orange-500", hex: "#f97316",
  },
  will_miss: {
    label: "Will miss", chip: "bg-red-500/10 text-red-700 border-red-500/30",
    text: "text-red-700", dot: "bg-red-600", hex: "#dc2626",
  },
  unknown: {
    label: "No forecast", chip: "bg-muted text-muted-foreground border-border",
    text: "text-muted-foreground", dot: "bg-muted-foreground", hex: "#94a3b8",
  },
};

export function slaRiskIcon(level: SlaRiskLevel, className = "h-4 w-4") {
  const meta = SLA_RISK_META[level];
  switch (level) {
    case "on_track": return <CheckCircle2 className={cn(className, meta.text)} />;
    case "at_risk": return <AlertTriangle className={cn(className, meta.text)} />;
    case "likely_miss": return <AlertCircle className={cn(className, meta.text)} />;
    case "will_miss": return <XCircle className={cn(className, meta.text)} />;
    default: return <HelpCircle className={cn(className, meta.text)} />;
  }
}

export interface SlaRiskFactor { code: string; severity: "info" | "warning" | "critical"; detail: string }

export interface SlaPredictionResponse {
  document_id: number;
  current_stage_id: number | null;
  current_stage_name?: string | null;
  days_in_current_stage?: number | null;
  predicted_completion_date: string | null;
  predicted_days_remaining: number | null;
  sla_deadline: string | null;
  slack_days?: number | null;
  risk_level: SlaRiskLevel;
  risk_factors: SlaRiskFactor[] | unknown;
  confidence: number | null;
  computed_at: string;
  remaining_stages?: Array<{
    stage_id: number; stage_name: string; estimated_days: number;
    sample_size: number; basis: string;
  }>;
  source?: "stored" | "computed";
}

export function SlaRiskChip({ level, className }: { level: SlaRiskLevel; className?: string }) {
  const meta = SLA_RISK_META[level] ?? SLA_RISK_META.unknown;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] uppercase tracking-wide font-medium",
        meta.chip, className,
      )}
      data-testid={`chip-sla-${level}`}
    >
      <span className={cn("h-1.5 w-1.5 rounded-full", meta.dot)} />
      {meta.label}
    </span>
  );
}

function confidenceLabel(c: number | null | undefined): string {
  if (c == null) return "unknown confidence";
  if (c >= 0.8) return "high confidence";
  if (c >= 0.5) return "medium confidence";
  return "low confidence — little comparable history";
}

function asFactors(raw: unknown): SlaRiskFactor[] {
  if (Array.isArray(raw)) return raw as SlaRiskFactor[];
  if (typeof raw === "string") {
    try { const p = JSON.parse(raw); return Array.isArray(p) ? p : []; } catch { return []; }
  }
  return [];
}

const SEVERITY_DOT: Record<string, string> = {
  critical: "bg-red-600", warning: "bg-amber-500", info: "bg-sky-500",
};

/**
 * Predicted-completion badge for the document detail page, sitting beside the
 * existing SLA indicator. Expands to the risk factors that drive the forecast.
 */
export function SlaPredictionPanel({ documentId }: { documentId: number }) {
  const [open, setOpen] = useState(false);
  const qc = useQueryClient();

  const q = useQuery({
    queryKey: ["sla-prediction", documentId],
    queryFn: () => apiFetch<SlaPredictionResponse>(`/api/documents/${documentId}/sla-prediction`),
  });
  const refresh = useMutation({
    mutationFn: () => apiFetch<SlaPredictionResponse>(`/api/documents/${documentId}/sla-prediction?refresh=1`),
    onSuccess: (data) => {
      qc.setQueryData(["sla-prediction", documentId], data);
      void qc.invalidateQueries({ queryKey: ["analytics", "sla-forecast"] });
    },
  });

  if (q.isLoading) {
    return <Card className="p-4 text-sm text-muted-foreground">Forecasting completion date…</Card>;
  }
  const p = q.data;
  if (!p) return null;

  const level: SlaRiskLevel = SLA_RISK_META[p.risk_level] ? p.risk_level : "unknown";
  const meta = SLA_RISK_META[level];
  const factors = asFactors(p.risk_factors);

  return (
    <Card className="p-4" data-testid="panel-sla-prediction">
      <div className="flex items-start gap-3">
        <div className="mt-0.5">{slaRiskIcon(level, "h-6 w-6")}</div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <CalendarClock className="h-4 w-4 text-muted-foreground" />
            <span className="font-medium text-sm">Predicted Completion</span>
            <SlaRiskChip level={level} />
          </div>
          <p className="text-xs text-muted-foreground mt-1">
            {p.predicted_completion_date ? (
              <>
                Forecast to reach approval on <strong>{p.predicted_completion_date}</strong>
                {p.predicted_days_remaining != null && <> (~{p.predicted_days_remaining} working days)</>}
                {p.sla_deadline && <> against an SLA deadline of <strong>{p.sla_deadline}</strong></>}.
              </>
            ) : (
              <>No completion forecast for this document.</>
            )}
          </p>
          <p className="text-[11px] text-muted-foreground mt-0.5">
            Statistical projection from comparable historical documents · {confidenceLabel(p.confidence)}
            {p.slack_days != null && (
              <> · {p.slack_days >= 0 ? `${p.slack_days} working days of slack` : `${Math.abs(p.slack_days)} working days over`}</>
            )}
          </p>

          {/* flex-wrap + 44px-tall buttons below sm — tap targets on a phone;
              unchanged 28px compact row from sm up. */}
          <div className="flex flex-wrap items-center gap-2 mt-2">
            <Button size="sm" variant="ghost" className="min-h-11 sm:min-h-0 h-auto sm:h-7 px-2 text-xs" onClick={() => setOpen((v) => !v)}>
              {open ? <ChevronDown className="h-3.5 w-3.5 mr-1" /> : <ChevronRight className="h-3.5 w-3.5 mr-1" />}
              {open ? "Hide" : "Why"}
            </Button>
            <Button
              size="sm" variant="ghost" className="min-h-11 sm:min-h-0 h-auto sm:h-7 px-2 text-xs"
              onClick={() => refresh.mutate()} disabled={refresh.isPending}
            >
              <RefreshCw className={cn("h-3.5 w-3.5 mr-1", refresh.isPending && "animate-spin")} />
              Refresh
            </Button>
          </div>
        </div>
      </div>

      {open && (
        <div className="mt-3 border-t pt-3 space-y-2">
          {factors.map((f, i) => (
            <div key={`${f.code}-${i}`} className="flex items-start gap-2 text-xs">
              <span className={cn("h-1.5 w-1.5 rounded-full mt-1.5 flex-shrink-0", SEVERITY_DOT[f.severity] ?? "bg-muted-foreground")} />
              <span className="text-muted-foreground">{f.detail}</span>
            </div>
          ))}
          {(p.remaining_stages ?? []).length > 0 && (
            <div className="pt-2 border-t">
              <div className="text-[11px] font-medium mb-1">Projected time remaining per stage</div>
              {p.remaining_stages!.map((s) => (
                <div key={s.stage_id} className="flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>{s.stage_name}</span>
                  <span className="tabular-nums">
                    {s.estimated_days}d
                    <span className="ml-1 opacity-70">
                      ({s.sample_size > 0 ? `${s.sample_size} comparable` : `no history — ${s.basis}`})
                    </span>
                  </span>
                </div>
              ))}
            </div>
          )}
          <p className={cn("text-[10px] pt-1", meta.text)}>
            Emergency-bypass moves and parallel-review sub-decisions are excluded from the
            historical data this forecast is built on.
          </p>
        </div>
      )}
    </Card>
  );
}
