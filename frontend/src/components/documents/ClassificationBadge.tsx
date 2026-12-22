import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Lightbulb, Loader2, Lock } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { apiFetch, apiPatch } from "@/lib/api";
import { toast } from "@/hooks/use-toast";

/**
 * Data classification (F17).
 *
 * The badge is read-only; the selector applies a value the person chose. The
 * suggestion is shown with its reasoning and NEVER applied automatically — a
 * promotional piece silently marked "public" by a heuristic is a disclosure
 * risk, the same value accepted by a person is a decision.
 */

export type Classification = "public" | "internal" | "confidential" | "highly_confidential";

export const CLASSIFICATION_META: Record<Classification, { label: string; className: string }> = {
  public: { label: "Public", className: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  internal: { label: "Internal", className: "bg-slate-50 text-slate-700 border-slate-200" },
  confidential: { label: "Confidential", className: "bg-amber-50 text-amber-700 border-amber-200" },
  highly_confidential: {
    label: "Highly confidential",
    className: "bg-rose-50 text-rose-700 border-rose-200",
  },
};

export function ClassificationBadge({
  classification, compact,
}: { classification: string | null | undefined; compact?: boolean }) {
  const key = (classification ?? "internal") as Classification;
  const meta = CLASSIFICATION_META[key] ?? CLASSIFICATION_META.internal;
  return (
    <span
      className={`inline-flex items-center gap-0.5 whitespace-nowrap rounded border px-1.5 py-0.5 ${
        compact ? "text-[10px]" : "text-xs"
      } ${meta.className}`}
      title={`Data classification: ${meta.label}`}
    >
      {key !== "public" && <Lock className={compact ? "h-2.5 w-2.5" : "h-3 w-3"} />}
      {meta.label}
    </span>
  );
}

interface SuggestionResponse {
  suggested: Classification;
  current: Classification;
  reasons: string[];
  allowed: Classification[];
}

export default function ClassificationControl({
  documentId, canEdit,
}: { documentId: number; canEdit: boolean }) {
  const qc = useQueryClient();
  const [dismissed, setDismissed] = useState(false);

  const q = useQuery({
    queryKey: ["document-classification", documentId],
    queryFn: () => apiFetch<SuggestionResponse>(`/api/documents/${documentId}/classification`),
  });

  const mut = useMutation({
    mutationFn: (value: Classification) =>
      apiPatch(`/api/documents/${documentId}/classification`, { classification: value }),
    onSuccess: () => {
      toast({ title: "Classification updated" });
      setDismissed(true);
      void qc.invalidateQueries({ queryKey: ["document-classification", documentId] });
      void qc.invalidateQueries({ queryKey: ["document", documentId] });
    },
    onError: (e: Error) =>
      toast({ title: "Could not update classification", description: e.message, variant: "destructive" }),
  });

  if (q.isLoading) {
    return <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />;
  }
  if (!q.data) return <ClassificationBadge classification={null} />;

  const { current, suggested, reasons, allowed } = q.data;
  const showSuggestion = !dismissed && canEdit && suggested !== current;

  return (
    <div className="space-y-1.5">
      {canEdit ? (
        <Select
          value={current}
          onValueChange={(v) => mut.mutate(v as Classification)}
          disabled={mut.isPending}
        >
          <SelectTrigger className="h-8 w-52 text-xs" data-testid="select-classification">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {(allowed ?? []).map((c) => (
              <SelectItem key={c} value={c} className="text-xs">
                {CLASSIFICATION_META[c]?.label ?? c}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : (
        <ClassificationBadge classification={current} />
      )}

      {showSuggestion && (
        <div className="flex items-start gap-1.5 rounded border border-sky-200 bg-sky-50/60 p-2">
          <Lightbulb className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-700" />
          <div className="min-w-0 flex-1">
            <p className="text-[11px] text-sky-900">
              Suggested: <strong>{CLASSIFICATION_META[suggested]?.label ?? suggested}</strong>
            </p>
            {reasons.map((r, i) => (
              <p key={i} className="text-[11px] text-sky-800">{r}</p>
            ))}
            <div className="mt-1 flex items-center gap-1.5">
              <Button
                size="sm"
                variant="outline"
                className="h-6 px-2 text-[11px]"
                disabled={mut.isPending}
                onClick={() => mut.mutate(suggested)}
                data-testid="button-apply-classification-suggestion"
              >
                Apply
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="h-6 px-2 text-[11px]"
                onClick={() => setDismissed(true)}
              >
                Keep {CLASSIFICATION_META[current]?.label ?? current}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
