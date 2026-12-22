import { useNavigate } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch, apiPost } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { Recycle, ExternalLink, Copy, X, RefreshCw } from "lucide-react";

// Innovation Feature 5 — "Suggested Content to Reuse" card.

type ReuseType = "localization" | "repurposing" | "molecule_reuse" | "claim_reuse" | "therapy_reuse";

const REUSE_LABELS: Record<ReuseType, string> = {
  localization: "Localization candidate",
  repurposing: "Repurposing candidate",
  molecule_reuse: "Same molecule",
  claim_reuse: "Shares claims",
  therapy_reuse: "Same therapy area",
};

const REUSE_TONE: Record<ReuseType, string> = {
  localization: "bg-emerald-500/10 text-emerald-700 border-emerald-500/30",
  repurposing: "bg-sky-500/10 text-sky-700 border-sky-500/30",
  molecule_reuse: "bg-violet-500/10 text-violet-700 border-violet-500/30",
  claim_reuse: "bg-amber-500/10 text-amber-700 border-amber-500/30",
  therapy_reuse: "bg-slate-500/10 text-slate-700 border-slate-500/30",
};

interface MatchFactor { factor: ReuseType; score: number; detail: string }

interface Suggestion {
  suggested_document_id: number;
  document_number: string;
  title: string;
  relevance_score: number;
  primary_factor: ReuseType;
  match_factors: MatchFactor[];
  status: "suggested" | "accepted" | "dismissed";
  brand_name: string | null;
  content_type_label: string | null;
  countries: string[];
  approved_at: string | null;
}

/**
 * Shown on a document's detail page while it is still early in its lifecycle.
 * Once a document is past review, "you could have reused something" is noise,
 * so the caller gates on stage rather than this component hiding itself.
 */
export function ContentReuseCard({
  documentId, canCopyClaims = true,
}: {
  documentId: number;
  canCopyClaims?: boolean;
}) {
  const navigate = useNavigate();
  const qc = useQueryClient();

  const q = useQuery({
    queryKey: ["reuse-suggestions", documentId],
    queryFn: () => apiFetch<{ document_id: number; suggestions: Suggestion[] }>(
      `/api/documents/${documentId}/reuse-suggestions`,
    ),
  });
  const refresh = useMutation({
    mutationFn: () => apiFetch<{ suggestions: Suggestion[] }>(
      `/api/documents/${documentId}/reuse-suggestions?refresh=1`,
    ),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["reuse-suggestions", documentId] }),
  });
  const accept = useMutation({
    mutationFn: (args: { id: number; copyClaims: boolean }) =>
      apiPost(`/api/documents/${documentId}/reuse-suggestions/${args.id}/accept`, {
        copy_claims: args.copyClaims,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["reuse-suggestions", documentId] });
      void qc.invalidateQueries({ queryKey: ["document-claims", documentId] });
      void qc.invalidateQueries({ queryKey: ["analytics", "content-reuse"] });
    },
  });
  const dismiss = useMutation({
    mutationFn: (id: number) =>
      apiPost(`/api/documents/${documentId}/reuse-suggestions/${id}/dismiss`, {}),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["reuse-suggestions", documentId] }),
  });

  const suggestions = (q.data?.suggestions ?? []).filter((s) => s.status !== "dismissed");
  if (q.isLoading || suggestions.length === 0) return null;

  return (
    <Card className="p-4" data-testid="card-content-reuse">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="font-medium text-sm flex items-center gap-2">
            <Recycle className="h-4 w-4" /> Suggested Content to Reuse
          </h2>
          <p className="text-xs text-muted-foreground mt-0.5">
            Approved documents close enough to this one to localise or repurpose instead of
            authoring from scratch.
          </p>
        </div>
        <Button
          size="sm" variant="ghost" className="h-7 px-2 text-xs flex-shrink-0"
          onClick={() => refresh.mutate()} disabled={refresh.isPending}
        >
          <RefreshCw className={cn("h-3.5 w-3.5 mr-1", refresh.isPending && "animate-spin")} />
          Refresh
        </Button>
      </div>

      <div className="mt-3 space-y-2">
        {suggestions.map((s) => (
          <div
            key={s.suggested_document_id}
            className="border rounded p-2.5 flex items-start gap-3"
            data-testid={`reuse-suggestion-${s.suggested_document_id}`}
          >
            <div className="flex-shrink-0 w-11 text-center">
              <div className="text-sm font-semibold tabular-nums">
                {Math.round(s.relevance_score * 100)}%
              </div>
              <div className="text-[9px] text-muted-foreground uppercase tracking-wide">match</div>
            </div>

            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="font-mono text-xs">{s.document_number}</span>
                <span className={cn("px-1.5 py-0.5 rounded border text-[9px] uppercase tracking-wide font-medium", REUSE_TONE[s.primary_factor])}>
                  {REUSE_LABELS[s.primary_factor]}
                </span>
                {s.status === "accepted" && (
                  <Badge variant="secondary" className="text-[9px]">In use as base</Badge>
                )}
              </div>
              <div className="text-xs font-medium truncate" title={s.title}>{s.title}</div>
              <div className="text-[11px] text-muted-foreground">
                {[s.brand_name, s.content_type_label, s.countries.join("/")].filter(Boolean).join(" · ")}
              </div>
              {s.match_factors.map((f, i) => (
                <div key={`${f.factor}-${i}`} className="text-[11px] text-muted-foreground mt-0.5">
                  {f.detail}
                </div>
              ))}
            </div>

            <div className="flex flex-col gap-1 flex-shrink-0">
              <Button
                size="sm" variant="ghost" className="h-6 px-2 text-[11px] justify-start"
                onClick={() => navigate(`/app/documents/${s.suggested_document_id}`)}
              >
                <ExternalLink className="h-3 w-3 mr-1" /> View
              </Button>
              <Button
                size="sm" variant="ghost" className="h-6 px-2 text-[11px] justify-start"
                disabled={accept.isPending}
                title={canCopyClaims
                  ? "Record this as the base for the current document and copy its approved claims across"
                  : "Record this as the base for the current document"}
                onClick={() => accept.mutate({ id: s.suggested_document_id, copyClaims: canCopyClaims })}
              >
                <Copy className="h-3 w-3 mr-1" /> Use as base
              </Button>
              <Button
                size="sm" variant="ghost" className="h-6 px-2 text-[11px] justify-start text-muted-foreground"
                disabled={dismiss.isPending}
                onClick={() => dismiss.mutate(s.suggested_document_id)}
              >
                <X className="h-3 w-3 mr-1" /> Dismiss
              </Button>
            </div>
          </div>
        ))}
      </div>

      {accept.isError && (
        <p className="text-xs text-destructive mt-2">{(accept.error as Error).message}</p>
      )}
    </Card>
  );
}
