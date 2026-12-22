import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { apiFetch } from "@/lib/api";
import { toast } from "@/hooks/use-toast";
import { AdoptionReportView, type AdoptionSnapshot, type AdoptionStorageQuery, buildAdoptionStorageSummary } from "@/components/adoption-report-view";
import { AdoptionPeriodFilter, type AdoptionPeriod, presetToPeriod } from "@/components/adoption-period-filter";

function periodLabel(period: AdoptionPeriod): string {
  const days = Math.round((new Date(period.end).getTime() - new Date(period.start).getTime()) / (24 * 60 * 60 * 1000));
  if (days === 7) return "7d";
  if (days === 30) return "30d";
  if (days === 90) return "90d";
  return `${period.start} to ${period.end}`;
}

export function AdoptionTab() {
  const [period, setPeriod] = useState<AdoptionPeriod>(() => presetToPeriod("30d"));
  const [exporting, setExporting] = useState(false);

  const query = useQuery({
    queryKey: ["insights-adoption", period.start, period.end],
    queryFn: () => apiFetch<AdoptionSnapshot>(`/api/insights/adoption?start=${period.start}&end=${period.end}`),
    retry: false,
  });

  const storageQuery = useQuery({
    queryKey: ["insights-storage"],
    queryFn: () => apiFetch<AdoptionStorageQuery>(`/api/insights/storage`),
    retry: false,
  });

  const storageSummary = buildAdoptionStorageSummary({
    isLoading: storageQuery.isLoading,
    isError: storageQuery.isError && (storageQuery.error as { status?: number } | null)?.status !== 403,
    data: storageQuery.data,
  });

  async function handleExport() {
    setExporting(true);
    try {
      const res = await fetch(`/api/insights/adoption/pdf?start=${period.start}&end=${period.end}`, { credentials: "include" });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        toast({ title: "Export failed", description: err?.error ?? res.statusText, variant: "destructive" });
        return;
      }
      const blob = await res.blob();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "adoption-report.pdf";
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (err) {
      const e = err as Error | null;
      toast({ title: "Export failed", description: e?.message ?? "Something went wrong.", variant: "destructive" });
    } finally {
      setExporting(false);
    }
  }

  return (
    <div className="space-y-6">
      <AdoptionPeriodFilter period={period} onChange={setPeriod} />

      {query.isLoading ? (
        <Skeleton className="h-64 w-full" />
      ) : query.isError ? (
        (() => {
          // apiFetch attaches `status`/`code` from the response body. With
          // live computation GET /adoption always returns real data, so the
          // only expected error case left is 403 adoption_reporting_disabled
          // when a super-admin hasn't turned this on for the tenant yet
          // (CMS-234) — the tab trigger itself stays visible to every
          // tenant-admin (see insights.tsx), so this is the only place that
          // distinction shows up.
          const err = query.error as (Error & { status?: number; code?: string }) | null;
          const reportingDisabled = err?.status === 403 && err?.code === "adoption_reporting_disabled";
          return (
            <Card className="p-6 text-center">
              <p className="text-muted-foreground">
                {reportingDisabled
                  ? "Adoption reporting isn't enabled for your organization yet. Contact your Sciagen account team to enable it."
                  : "Failed to load the adoption report."}
              </p>
            </Card>
          );
        })()
      ) : (
        <AdoptionReportView
          data={query.data!}
          periodLabel={periodLabel(period)}
          onExport={handleExport}
          exporting={exporting}
          storage={storageSummary}
        />
      )}
    </div>
  );
}
