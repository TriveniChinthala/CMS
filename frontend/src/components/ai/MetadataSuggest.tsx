import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Loader2, Sparkles, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { apiPost } from "@/lib/api";

/**
 * "Suggest metadata" — the client half of F8/F5.
 *
 * Shows what the model proposed, WITH its confidence, and applies nothing until
 * the author clicks Apply. That is deliberate: the fields this fills in
 * (document type, brand, molecule, indication) are regulatory metadata, and a
 * silent auto-fill is the difference between a suggestion the author checked
 * and a value nobody ever looked at.
 *
 * The server only ever returns ids that exist in this tenant's reference data,
 * so "Apply" can never introduce a brand or indication that is not already
 * configured.
 */

export interface MetadataSuggestion {
  field: string;
  value: string | null;
  value_id: number | null;
  confidence: number;
}

interface SuggestResponse {
  suggestions: MetadataSuggestion[];
  values: Record<string, unknown>;
  model_used: string;
}

const FIELD_LABELS: Record<string, string> = {
  content_type_id: "Document type",
  content_type: "Promotional status",
  brand_id: "Brand",
  therapy_id: "Therapy area",
  molecule_id: "Molecule",
  indication_id: "Indication",
  language_id: "Language",
  audience: "Audience",
  priority: "Priority",
  target_countries: "Target countries",
  distribution_channels: "Distribution channels",
};

function confidenceChip(c: number) {
  const pct = Math.round(c * 100);
  const tone =
    c >= 0.75 ? "bg-emerald-50 text-emerald-700 border-emerald-200"
      : c >= 0.4 ? "bg-amber-50 text-amber-700 border-amber-200"
        : "bg-slate-50 text-slate-600 border-slate-200";
  return (
    <span className={`inline-flex items-center rounded border px-1 py-0.5 text-[10px] ${tone}`}>
      {pct}%
    </span>
  );
}

export default function MetadataSuggest({
  getText, onApply, label = "Suggest metadata", hints,
}: {
  /** Called when the button is pressed — returns the text to classify. */
  getText: () => string;
  /** Receives the accepted values map (field → id or literal). */
  onApply: (values: Record<string, unknown>) => void;
  label?: string;
  hints?: { brand_id?: number | null; country_code?: string | null };
}) {
  const [result, setResult] = useState<SuggestResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());

  const mut = useMutation({
    mutationFn: (text: string) =>
      apiPost<SuggestResponse>("/api/ai/classify-content", {
        text,
        ...(hints?.brand_id != null ? { brand_id: hints.brand_id } : {}),
        ...(hints?.country_code ? { country_code: hints.country_code } : {}),
      }),
    onSuccess: (r) => { setResult(r); setDismissed(new Set()); setError(null); },
    onError: (e: Error & { code?: string }) =>
      setError(
        e.code === "ai_unavailable"
          ? "AI is not configured on this server."
          : e.code === "invalid_text"
            ? "Enter a title or description first."
            : e.message,
      ),
  });

  const usable = (result?.suggestions ?? []).filter(
    (s) => s.value != null && s.confidence > 0 && !dismissed.has(s.field),
  );

  return (
    <div className="space-y-2">
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="gap-1.5"
        disabled={mut.isPending}
        onClick={() => {
          const text = getText().trim();
          if (!text) { setError("Enter a title or description first."); return; }
          mut.mutate(text);
        }}
        data-testid="button-suggest-metadata"
      >
        {mut.isPending
          ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
          : <Sparkles className="h-3.5 w-3.5" />}
        {label}
      </Button>

      {error && (
        <Alert variant="destructive">
          <AlertDescription className="text-xs">{error}</AlertDescription>
        </Alert>
      )}

      {result && (
        <Card className="p-3" data-testid="card-metadata-suggestions">
          {usable.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              The assistant could not confidently identify any metadata from this text.
            </p>
          ) : (
            <>
              <p className="mb-2 text-xs font-medium">Suggestions</p>
              <ul className="space-y-1">
                {usable.map((s) => (
                  <li key={s.field} className="flex items-center gap-2 text-xs">
                    <span className="w-36 shrink-0 text-muted-foreground">
                      {FIELD_LABELS[s.field] ?? s.field}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-medium">{s.value}</span>
                    {confidenceChip(s.confidence)}
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      className="h-6 w-6 shrink-0"
                      aria-label={`Dismiss ${FIELD_LABELS[s.field] ?? s.field}`}
                      onClick={() => setDismissed((d) => new Set(d).add(s.field))}
                    >
                      <X className="h-3 w-3" />
                    </Button>
                  </li>
                ))}
              </ul>
              <div className="mt-3 flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  onClick={() => {
                    const accepted: Record<string, unknown> = {};
                    for (const s of usable) {
                      if (result.values[s.field] !== undefined) accepted[s.field] = result.values[s.field];
                    }
                    onApply(accepted);
                  }}
                  data-testid="button-apply-suggestions"
                >
                  Apply {usable.length} suggestion{usable.length === 1 ? "" : "s"}
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => setResult(null)}>
                  Discard
                </Button>
              </div>
              <p className="mt-2 text-[11px] text-muted-foreground">
                Suggestions only — nothing is saved until you apply them, and every value is checked
                against your organisation's own reference data. Review before submitting.
              </p>
            </>
          )}
        </Card>
      )}
    </div>
  );
}
