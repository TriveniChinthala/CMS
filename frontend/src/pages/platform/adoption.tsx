import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "@/hooks/use-toast";
import { Card } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { AdoptionReportView, type AdoptionSnapshot, buildAdoptionStorageSummary } from "@/components/adoption-report-view";
import { AdoptionPeriodFilter, type AdoptionPeriod, presetToPeriod } from "@/components/adoption-period-filter";
import { fetchTenants, fetchPlatformTenantAdoption, fetchPlatformTenantStorage } from "@/lib/platform";

function periodLabel(period: AdoptionPeriod): string {
  const days = Math.round((new Date(period.end).getTime() - new Date(period.start).getTime()) / (24 * 60 * 60 * 1000));
  if (days === 7) return "7d";
  if (days === 30) return "30d";
  if (days === 90) return "90d";
  return `${period.start} to ${period.end}`;
}

export default function PlatformAdoptionPage() {
  const [selectedTenantId, setSelectedTenantId] = useState<number | null>(null);
  const [period, setPeriod] = useState<AdoptionPeriod>(() => presetToPeriod("30d"));
  const [exporting, setExporting] = useState(false);

  const tenantsQuery = useQuery({
    queryKey: ["platform", "tenants"],
    queryFn: fetchTenants,
  });

  const adoptionQuery = useQuery({
    queryKey: ["platform-adoption", selectedTenantId, period.start, period.end],
    queryFn: () => fetchPlatformTenantAdoption(selectedTenantId!, period.start, period.end),
    enabled: selectedTenantId != null,
    retry: false,
  });

  const storageQuery = useQuery({
    queryKey: ["platform-tenant-storage-summary", selectedTenantId],
    queryFn: () => fetchPlatformTenantStorage(selectedTenantId!, { summary: true }),
    enabled: selectedTenantId != null,
    retry: false,
  });

  const selectedTenant = tenantsQuery.data?.tenants.find((t) => t.id === selectedTenantId) ?? null;

  const storageSummary = buildAdoptionStorageSummary({
    isLoading: storageQuery.isLoading,
    isError: storageQuery.isError,
    data: storageQuery.data
      ? {
          configured:
            storageQuery.data.configured ??
            Boolean(
              storageQuery.data.s3?.enabled &&
                storageQuery.data.s3.bucket_name &&
                storageQuery.data.s3.has_secret_access_key,
            ),
          usage: storageQuery.data.usage
            ? {
                total_bytes: storageQuery.data.usage.total_bytes,
                total_objects: storageQuery.data.usage.total_objects,
              }
            : null,
        }
      : undefined,
  });

  async function handleExport() {
    if (selectedTenantId == null) return;
    setExporting(true);
    try {
      const res = await fetch(
        `/api/platform/tenants/${selectedTenantId}/adoption/pdf?start=${period.start}&end=${period.end}`,
        { credentials: "include" },
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        toast({ title: "Export failed", description: err?.error ?? res.statusText, variant: "destructive" });
        return;
      }
      const blob = await res.blob();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `adoption-report-${selectedTenant?.slug ?? selectedTenantId}.pdf`;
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
    <div className="p-6 space-y-6">
      <div>
        <h1 className="text-xl font-semibold">Adoption Analytics</h1>
        <p className="text-sm text-muted-foreground">
          View any tenant's adoption &amp; usage report, regardless of whether that tenant's own admins can see it.
        </p>
      </div>

      <div className="max-w-sm">
        <Select
          value={selectedTenantId != null ? String(selectedTenantId) : undefined}
          onValueChange={(v) => setSelectedTenantId(Number(v))}
        >
          <SelectTrigger>
            <SelectValue placeholder={tenantsQuery.isLoading ? "Loading tenants…" : "Select a tenant…"} />
          </SelectTrigger>
          <SelectContent>
            {(tenantsQuery.data?.tenants ?? []).map((t) => (
              <SelectItem key={t.id} value={String(t.id)}>
                {t.display_name ?? t.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {selectedTenantId == null ? (
        <Card className="p-6 text-center">
          <p className="text-muted-foreground">Select a tenant above to view its adoption report.</p>
        </Card>
      ) : (
        <>
          <AdoptionPeriodFilter period={period} onChange={setPeriod} />

          {adoptionQuery.isLoading ? (
            <Skeleton className="h-64 w-full" />
          ) : adoptionQuery.isError ? (
            <Card className="p-6 text-center">
              <p className="text-muted-foreground">Failed to load the adoption report.</p>
            </Card>
          ) : (
            <AdoptionReportView
              data={adoptionQuery.data as AdoptionSnapshot}
              periodLabel={periodLabel(period)}
              onExport={handleExport}
              exporting={exporting}
              storage={storageSummary}
            />
          )}
        </>
      )}
    </div>
  );
}
