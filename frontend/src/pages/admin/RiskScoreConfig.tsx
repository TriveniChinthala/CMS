import { useEffect, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch, apiPatch } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Slider } from "@/components/ui/slider";
import { ShieldAlert, RotateCcw, Save } from "lucide-react";

interface RiskFactorConfig {
  id: number;
  factor_name: string;
  factor_code: string;
  weight: number;
  description: string | null;
  is_active: boolean;
}

const DEFAULT_WEIGHTS: Record<string, number> = {
  claims_density: 15, content_type: 10, country_tier: 15, safety_ratio: 20,
  historical_rejection: 15, product_age: 10, author_experience: 5, mlr_failures: 10,
};

/**
 * Innovation Feature 1 — tenant-admin control over the compliance risk model.
 *
 * Weights are RELATIVE, not percentages: the scorer divides by the sum of the
 * active weights, so the sliders do not need to total 100 and deactivating a
 * factor re-normalises the rest rather than deflating every score.
 */
export default function RiskScoreConfigPage() {
  const qc = useQueryClient();
  const [draft, setDraft] = useState<RiskFactorConfig[]>([]);

  const q = useQuery({
    queryKey: ["admin", "risk-config"],
    queryFn: () => apiFetch<{ factors: RiskFactorConfig[] }>("/api/admin/risk-config"),
  });

  useEffect(() => {
    if (q.data?.factors) setDraft(q.data.factors.map((f) => ({ ...f, weight: Number(f.weight) })));
  }, [q.data]);

  const save = useMutation({
    mutationFn: () =>
      apiPatch<{ factors: RiskFactorConfig[] }>("/api/admin/risk-config", {
        factors: draft.map((f) => ({ factor_code: f.factor_code, weight: f.weight, is_active: f.is_active })),
      }),
    onSuccess: (data) => {
      qc.setQueryData(["admin", "risk-config"], data);
      // Every stored score was computed under the OLD weights; invalidate the
      // read caches so the next document view recomputes rather than showing a
      // number the admin just invalidated.
      void qc.invalidateQueries({ queryKey: ["risk-score"] });
      void qc.invalidateQueries({ queryKey: ["analytics", "risk-distribution"] });
    },
  });

  const original = q.data?.factors ?? [];
  const dirty = draft.some((f) => {
    const o = original.find((x) => x.factor_code === f.factor_code);
    return !o || Number(o.weight) !== f.weight || o.is_active !== f.is_active;
  });
  const activeTotal = draft.filter((f) => f.is_active).reduce((s, f) => s + f.weight, 0);

  function update(code: string, patch: Partial<RiskFactorConfig>) {
    setDraft((d) => d.map((f) => (f.factor_code === code ? { ...f, ...patch } : f)));
  }
  function resetDefaults() {
    setDraft((d) => d.map((f) => ({ ...f, weight: DEFAULT_WEIGHTS[f.factor_code] ?? f.weight, is_active: true })));
  }

  return (
    <div className="p-8 space-y-8 max-w-5xl mx-auto">
      <div>
        <h1 className="text-xl font-semibold flex items-center gap-2">
          <ShieldAlert className="h-5 w-5" /> Risk Score Configuration
        </h1>
        <p className="text-sm text-muted-foreground mt-1">
          How much each factor contributes to a document's 0-100 compliance risk score. Weights are
          relative — the score is the weighted average of the <strong>active</strong> factors, so they
          do not need to add up to 100, and switching a factor off re-balances the rest.
        </p>
      </div>

      {q.isLoading && <Card className="p-4 text-sm text-muted-foreground">Loading…</Card>}

      {draft.length > 0 && (
        <>
          <Card className="divide-y">
            {draft.map((f) => {
              const share = activeTotal > 0 && f.is_active ? (f.weight / activeTotal) * 100 : 0;
              return (
                <div key={f.factor_code} className="p-4 space-y-2" data-testid={`risk-factor-${f.factor_code}`}>
                  <div className="flex items-start justify-between gap-4">
                    <div className="min-w-0">
                      <div className="font-medium text-sm">{f.factor_name}</div>
                      {f.description && (
                        <p className="text-xs text-muted-foreground mt-0.5">{f.description}</p>
                      )}
                    </div>
                    <div className="flex items-center gap-2 flex-shrink-0">
                      <span className="text-xs text-muted-foreground tabular-nums w-24 text-right">
                        {f.is_active ? `${f.weight} (${share.toFixed(0)}%)` : "off"}
                      </span>
                      <Switch
                        checked={f.is_active}
                        onCheckedChange={(v) => update(f.factor_code, { is_active: v })}
                        aria-label={`Enable ${f.factor_name}`}
                      />
                    </div>
                  </div>
                  <Slider
                    value={[f.weight]}
                    min={0}
                    max={50}
                    step={1}
                    disabled={!f.is_active}
                    onValueChange={([v]) => update(f.factor_code, { weight: v ?? 0 })}
                    aria-label={`${f.factor_name} weight`}
                  />
                </div>
              );
            })}
          </Card>

          <div className="flex items-center justify-between gap-3">
            <p className="text-xs text-muted-foreground">
              Active weight total: <strong className="tabular-nums">{activeTotal}</strong>. Saving does not
              rewrite existing scores — each document re-scores on its next change or manual recompute.
            </p>
            <div className="flex items-center gap-2">
              <Button variant="ghost" size="sm" onClick={resetDefaults}>
                <RotateCcw className="h-3.5 w-3.5 mr-1" /> Restore defaults
              </Button>
              <Button size="sm" disabled={!dirty || save.isPending} onClick={() => save.mutate()}>
                <Save className="h-3.5 w-3.5 mr-1" /> {save.isPending ? "Saving…" : "Save weights"}
              </Button>
            </div>
          </div>
          {save.isError && (
            <p className="text-xs text-destructive">{(save.error as Error).message}</p>
          )}
        </>
      )}
    </div>
  );
}
