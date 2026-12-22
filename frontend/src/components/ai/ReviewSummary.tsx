import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle, ChevronDown, ChevronRight, Clock, FileText, Loader2,
  RefreshCw, ShieldAlert, Sparkles, Target,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { apiFetch, apiPost } from "@/lib/api";
import ComplexityBadge from "@/components/ai/ComplexityBadge";

// ---------------------------------------------------------------------------
// AI Feature 5 — the reviewer briefing shown at the top of a document.
//
// Collapsed by default: a reviewer who already knows the document should not
// have to scroll past a wall of AI prose to reach it. The collapsed row still
// carries the two things that are useful at a glance — the first line of the
// briefing and the complexity badge with its time estimate.
//
// The complexity half is deterministic and keeps working with no API key; the
// prose half is the model's. When AI is unconfigured the card says so and still
// shows the rating and its factors, because those are real computed work.
// ---------------------------------------------------------------------------

interface ComplexityFactor { factor: string; label: string; detail: string; points: number }

interface ReviewSummaryRow {
  id: number;
  summary_text: string;
  key_claims: string[];
  key_safety_points: string[];
  compliance_concerns: string[];
  reviewer_focus_areas: string[];
  complexity_rating: "low" | "medium" | "high";
  complexity_score: number;
  complexity_factors: ComplexityFactor[];
  estimated_review_minutes: number | null;
  previous_review_context: string | null;
  model_used: string | null;
  ai_unavailable: boolean;
  generated_at: string;
}

interface SummaryResponse {
  summary: ReviewSummaryRow;
  regenerated: boolean;
  ai_available: boolean;
}

function Section({
  icon: Icon, title, items, tone,
}: {
  icon: typeof Target;
  title: string;
  items: string[];
  tone?: "warning";
}) {
  if (items.length === 0) return null;
  return (
    <div>
      <h4 className="text-xs font-semibold flex items-center gap-1.5 mb-1">
        <Icon className={tone === "warning" ? "h-3.5 w-3.5 text-amber-600" : "h-3.5 w-3.5 text-muted-foreground"} />
        {title}
      </h4>
      <ul className="list-disc pl-5 space-y-0.5 text-xs text-muted-foreground">
        {items.map((it, i) => <li key={i}>{it}</li>)}
      </ul>
    </div>
  );
}

export default function ReviewSummary({ documentId }: { documentId: number }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { data, isLoading } = useQuery({
    queryKey: ["ai-review-summary", documentId],
    queryFn: () => apiFetch<SummaryResponse>(`/api/documents/${documentId}/ai-review-summary`),
  });

  const regenerateMut = useMutation({
    mutationFn: () => apiPost(`/api/documents/${documentId}/ai-review-summary/regenerate`, {}),
    onSuccess: () => { setError(null); qc.invalidateQueries({ queryKey: ["ai-review-summary", documentId] }); },
    onError: (e: Error) => setError(e.message),
  });

  if (isLoading) {
    return (
      <Card className="p-3 flex items-center gap-2 text-xs text-muted-foreground">
        <Loader2 className="h-3.5 w-3.5 animate-spin" /> Preparing the reviewer briefing…
      </Card>
    );
  }
  if (!data) return null;

  const s = data.summary;
  const firstLine = s.summary_text.split(/\n/)[0] ?? "";

  return (
    <Card className="p-3" data-testid="review-summary-card">
      <div className="flex items-start justify-between gap-3">
        <button
          type="button"
          onClick={() => setOpen(!open)}
          className="flex items-start gap-2 text-left min-w-0 flex-1"
          data-testid="review-summary-toggle"
        >
          {open ? <ChevronDown className="h-4 w-4 mt-0.5 shrink-0" /> : <ChevronRight className="h-4 w-4 mt-0.5 shrink-0" />}
          <Sparkles className="h-4 w-4 text-violet-600 mt-0.5 shrink-0" />
          <span className="min-w-0">
            <span className="text-sm font-semibold mr-2">Reviewer briefing</span>
            {!open && <span className="text-xs text-muted-foreground line-clamp-1">{firstLine}</span>}
          </span>
        </button>
        <div className="flex items-center gap-2 shrink-0">
          <ComplexityBadge
            rating={s.complexity_rating}
            minutes={s.estimated_review_minutes}
            score={s.complexity_score}
          />
          <Button
            // 44px square below sm — a real tap target; unchanged 28px on desktop.
            size="icon" variant="ghost" className="h-11 w-11 sm:h-7 sm:w-7"
            title="Regenerate this briefing"
            aria-label="Regenerate this briefing"
            disabled={regenerateMut.isPending}
            onClick={(e) => { e.stopPropagation(); regenerateMut.mutate(); }}
          >
            {regenerateMut.isPending
              ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
              : <RefreshCw className="h-3.5 w-3.5" />}
          </Button>
        </div>
      </div>

      {open && (
        <div className="mt-3 space-y-3 pl-6">
          {s.ai_unavailable && (
            <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
              AI features require API key configuration, so there is no written briefing. The complexity
              rating and its factors below are computed without AI and are unaffected.
            </div>
          )}
          {error && <p className="text-xs text-destructive">{error}</p>}

          <p className="text-xs whitespace-pre-wrap leading-relaxed">{s.summary_text}</p>

          <div className="flex items-center gap-2 text-xs text-muted-foreground flex-wrap">
            <Clock className="h-3.5 w-3.5" />
            <span>
              Estimated review time: {s.estimated_review_minutes ?? "—"} min
              {" · "}complexity {s.complexity_score}/100 ({s.complexity_rating})
            </span>
          </div>

          <details className="text-xs">
            <summary className="cursor-pointer text-muted-foreground">Why this complexity rating?</summary>
            <ul className="mt-1 space-y-0.5 pl-4">
              {s.complexity_factors.map((f) => (
                <li key={f.factor} className="text-muted-foreground">
                  <span className="font-medium text-foreground">+{f.points}</span> {f.label} — {f.detail}
                </li>
              ))}
            </ul>
          </details>

          <Section icon={FileText} title="Key claims" items={s.key_claims} />
          <Section icon={ShieldAlert} title="Safety focus" items={s.key_safety_points} />
          <Section icon={AlertTriangle} title="Compliance concerns" items={s.compliance_concerns} tone="warning" />
          <Section icon={Target} title="Focus your review on" items={s.reviewer_focus_areas} />

          {s.previous_review_context && (
            <div>
              <h4 className="text-xs font-semibold mb-1">Previous rounds</h4>
              <p className="text-xs text-muted-foreground">{s.previous_review_context}</p>
            </div>
          )}

          <p className="text-[11px] text-muted-foreground border-t border-border pt-2">
            The written briefing is AI-generated from this document&apos;s own data and is not a compliance
            determination — always verify against the claims, PI and checklists themselves. The complexity
            rating is computed deterministically, without AI.
            {s.model_used ? ` Generated ${new Date(s.generated_at).toLocaleString()}.` : ""}
          </p>
        </div>
      )}
    </Card>
  );
}
