import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, ShieldAlert, ShieldCheck } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { apiFetch } from "@/lib/api";
import { cn } from "@/lib/utils";

// ---------------------------------------------------------------------------
// AI Feature 3 — the Safety Completeness view.
//
// The layout here is driven by one requirement above all others: a reviewer
// must never be able to read the AI's fair-balance ESTIMATE as the compliance
// answer. So the two are rendered as two visually distinct blocks, the real
// enforced gate first with a hard pass/fail, and the AI estimate second,
// explicitly captioned as an estimate that gates nothing.
// ---------------------------------------------------------------------------

interface MissingSafetyElement {
  element: string;
  pi_section: string | null;
  pi_text: string | null;
  severity: "error" | "warning" | "info";
}

interface FairBalanceEstimate {
  is_ai_estimate: true;
  score: number | null;
  ratio: string | null;
  assessment: string | null;
  note: string;
}

interface EnforcedFairBalance {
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
  indication_accuracy: { matches_approved_indication: boolean | null; notes: string | null } | null;
  fair_balance_estimate: FairBalanceEstimate | null;
  enforced_fair_balance: EnforcedFairBalance;
  pi_sections_considered: string[];
}

function scoreColor(score: number): string {
  if (score >= 80) return "text-emerald-600";
  if (score >= 50) return "text-amber-600";
  return "text-destructive";
}

/** A circular score dial. `caption` is where the "estimate" wording lives. */
export function ScoreDial({
  score, label, caption,
}: { score: number | null; label: string; caption?: string }) {
  const pct = score ?? 0;
  const radius = 32;
  const circumference = 2 * Math.PI * radius;
  return (
    <div className="flex flex-col items-center gap-1 min-w-[110px]">
      <div className="relative h-[84px] w-[84px]">
        <svg viewBox="0 0 84 84" className="h-full w-full -rotate-90" aria-hidden="true">
          <circle cx="42" cy="42" r={radius} fill="none" strokeWidth="8" className="stroke-muted" />
          {score != null && (
            <circle
              cx="42" cy="42" r={radius} fill="none" strokeWidth="8" strokeLinecap="round"
              className={cn(scoreColor(score), "stroke-current")}
              strokeDasharray={circumference}
              strokeDashoffset={circumference - (circumference * pct) / 100}
            />
          )}
        </svg>
        <div className="absolute inset-0 flex items-center justify-center">
          <span className={cn("text-lg font-semibold", score == null ? "text-muted-foreground" : scoreColor(score))}>
            {score == null ? "—" : score}
          </span>
        </div>
      </div>
      <span className="text-xs font-medium text-center">{label}</span>
      {caption && <span className="text-[10px] text-muted-foreground text-center leading-tight">{caption}</span>}
    </div>
  );
}

export default function SafetyCompletenessTab({ documentId }: { documentId: number }) {
  const { data, isLoading } = useQuery({
    queryKey: ["ai-precheck", documentId, "safety-summary"],
    queryFn: () => apiFetch<SafetySummary>(`/api/documents/${documentId}/ai-precheck/safety-summary`),
  });

  if (isLoading) return <p className="text-xs text-muted-foreground py-4">Loading safety summary…</p>;
  if (!data) return null;

  const enforced = data.enforced_fair_balance;
  const fb = data.fair_balance_estimate;

  return (
    <div className="space-y-4">
      {/* --- Scores ------------------------------------------------------- */}
      <div className="flex items-start gap-6 flex-wrap">
        <ScoreDial
          score={data.safety_completeness_score}
          label="Safety completeness"
          caption="AI estimate"
        />
        <ScoreDial
          score={fb?.score ?? null}
          label="Fair balance"
          caption="AI ESTIMATE — not the gate"
        />
        <div className="text-xs text-muted-foreground max-w-sm space-y-1 pt-2">
          {data.latest_run_id == null ? (
            <p>No phrase &amp; safety assessment has been run on this document yet.</p>
          ) : (
            <>
              <p>
                Compared against {data.pi_sections_considered.length} Prescribing Information section
                {data.pi_sections_considered.length === 1 ? "" : "s"}
                {data.pi_sections_considered.length > 0 && `: ${data.pi_sections_considered.join(", ")}`}.
              </p>
              {data.pi_sections_considered.length === 0 && (
                <p className="text-amber-700">
                  No active PI is linked to this document&apos;s brand, so the safety assessment had nothing to compare against.
                </p>
              )}
            </>
          )}
        </div>
      </div>

      {/* --- The REAL gate ------------------------------------------------ */}
      <div
        className={cn(
          "rounded-md border p-3",
          enforced.satisfied ? "border-emerald-300 bg-emerald-50" : "border-destructive/40 bg-destructive/5",
        )}
        data-testid="enforced-fair-balance"
      >
        <div className="flex items-center gap-2 mb-1">
          {enforced.satisfied
            ? <ShieldCheck className="h-4 w-4 text-emerald-600" />
            : <ShieldAlert className="h-4 w-4 text-destructive" />}
          <span className="text-sm font-semibold">
            Fair Balance — enforced check: {enforced.satisfied ? "satisfied" : "not satisfied"}
          </span>
          <Badge variant="outline" className="text-[10px]">blocking</Badge>
        </div>
        <p className="text-xs text-muted-foreground">{enforced.description}</p>
        {!enforced.satisfied && (
          <ul className="mt-2 space-y-2">
            {enforced.violations.map((v) => (
              <li key={v.efficacy_claim_id} className="text-xs">
                <span className="font-medium">Efficacy claim #{v.efficacy_claim_id}:</span> {v.efficacy_claim_text}
                <ul className="mt-1 ml-4 list-disc space-y-0.5 text-muted-foreground">
                  {v.missing_paired_claims.map((m) => (
                    <li key={m.id}>Missing paired safety claim #{m.id}: {m.claim_text}</li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* --- The AI ESTIMATE ---------------------------------------------- */}
      {fb && (
        <div className="rounded-md border border-violet-300 bg-violet-50/60 p-3" data-testid="fair-balance-estimate">
          <div className="flex items-center gap-2 mb-1">
            <AlertTriangle className="h-4 w-4 text-violet-600" />
            <span className="text-sm font-semibold">Fair Balance — AI estimate</span>
            <Badge variant="secondary" className="text-[10px]">advisory only</Badge>
          </div>
          <div className="text-xs space-y-1">
            {fb.ratio && <p><span className="text-muted-foreground">Estimated ratio:</span> {fb.ratio}</p>}
            {fb.assessment && <p>{fb.assessment}</p>}
            <p className="text-[11px] text-violet-900/80 pt-1">{fb.note}</p>
          </div>
        </div>
      )}

      {/* --- Missing safety elements -------------------------------------- */}
      <div>
        <h4 className="text-sm font-medium mb-2">Missing safety elements</h4>
        {data.missing_safety_elements.length === 0 ? (
          <p className="text-xs text-muted-foreground flex items-center gap-1.5">
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
            {data.latest_run_id == null
              ? "Nothing assessed yet."
              : "The assessment did not identify any missing safety elements."}
          </p>
        ) : (
          <ul className="space-y-2">
            {data.missing_safety_elements.map((m, i) => (
              <li key={i} className="rounded-md border border-border p-2.5">
                <div className="flex items-center gap-2 flex-wrap">
                  <Badge variant={m.severity === "error" ? "destructive" : m.severity === "warning" ? "default" : "secondary"} className="text-[10px]">
                    {m.severity}
                  </Badge>
                  <span className="text-sm font-medium">{m.element}</span>
                  {m.pi_section && <span className="text-[11px] text-muted-foreground">PI: {m.pi_section}</span>}
                </div>
                {m.pi_text && (
                  <p className="text-xs text-muted-foreground mt-1 italic border-l-2 border-border pl-2">
                    “{m.pi_text}”
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* --- Indication accuracy ------------------------------------------ */}
      {data.indication_accuracy && (
        <div>
          <h4 className="text-sm font-medium mb-1">Indication accuracy</h4>
          <p className="text-xs">
            {data.indication_accuracy.matches_approved_indication === true && (
              <span className="text-emerald-700">Appears to match the approved indication.</span>
            )}
            {data.indication_accuracy.matches_approved_indication === false && (
              <span className="text-destructive">Does not appear to match the approved indication.</span>
            )}
            {data.indication_accuracy.matches_approved_indication === null && (
              <span className="text-muted-foreground">Could not be assessed.</span>
            )}
            {data.indication_accuracy.notes && (
              <span className="text-muted-foreground"> {data.indication_accuracy.notes}</span>
            )}
          </p>
        </div>
      )}
    </div>
  );
}
