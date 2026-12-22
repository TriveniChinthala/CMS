import { useMemo, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiFetch, apiPost } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { BarChart3, RefreshCw } from "lucide-react";

/**
 * Innovation Feature 7 — cross-agency comparison for the internal team.
 * Agency users cannot reach this page: the default-deny gate blocks them from
 * everything outside /portal/agency, and this sits behind the tenant-admin
 * check as well.
 */

interface PerformancePeriod {
  agency_id: number; agency_name: string;
  period_start: string; period_end: string;
  assignments_total: number; assignments_completed: number;
  on_time_rate: number | null; avg_revision_rounds: number | null;
  first_pass_approval_rate: number | null; avg_turnaround_days: number | null;
  computed_at: string;
}
interface Agency { id: number; name: string }

const ALL = "__all__";

export default function AgencyPerformancePage() {
  const qc = useQueryClient();
  const [agencyFilter, setAgencyFilter] = useState(ALL);
  const [periodStart, setPeriodStart] = useState(defaultPeriodStart());
  const [periodEnd, setPeriodEnd] = useState(defaultPeriodEnd());

  const agenciesQ = useQuery({
    queryKey: ["admin", "agencies"],
    queryFn: () => apiFetch<{ agencies: Agency[] }>("/api/admin/agencies"),
  });
  const perfQ = useQuery({
    queryKey: ["admin", "agencies", "performance", agencyFilter],
    queryFn: () => apiFetch<{ periods: PerformancePeriod[] }>(
      `/api/admin/agencies/performance${agencyFilter === ALL ? "" : `?agency_id=${agencyFilter}`}`,
    ),
  });

  const recompute = useMutation({
    mutationFn: async () => {
      const targets = agencyFilter === ALL
        ? (agenciesQ.data?.agencies ?? []).map((a) => a.id)
        : [Number(agencyFilter)];
      for (const id of targets) {
        await apiPost(`/api/admin/agencies/${id}/performance/recompute`, {
          period_start: periodStart, period_end: periodEnd,
        });
      }
    },
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["admin", "agencies", "performance"] }),
  });

  const periods = perfQ.data?.periods ?? [];

  // Most recent period per agency, which is what a comparison table wants.
  const latestPerAgency = useMemo(() => {
    const byAgency = new Map<number, PerformancePeriod>();
    for (const p of periods) {
      const existing = byAgency.get(p.agency_id);
      if (!existing || p.period_start > existing.period_start) byAgency.set(p.agency_id, p);
    }
    return [...byAgency.values()].sort((a, b) => a.agency_name.localeCompare(b.agency_name));
  }, [periods]);

  return (
    <div className="p-8 space-y-8 max-w-5xl mx-auto">
      <div>
        <h1 className="text-xl font-semibold flex items-center gap-2">
          <BarChart3 className="h-5 w-5" /> Agency Performance
        </h1>
        <p className="text-sm text-muted-foreground mt-1">
          How each external agency is performing on the work assigned to them. Computed
          automatically on the 1st of each month for the month just ended; use Recompute to
          refresh a period on demand.
        </p>
      </div>

      <Card className="p-4 flex flex-wrap items-end gap-3">
        <div>
          <Label className="text-xs">Agency</Label>
          <Select value={agencyFilter} onValueChange={setAgencyFilter}>
            <SelectTrigger className="w-[200px] h-9"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All agencies</SelectItem>
              {(agenciesQ.data?.agencies ?? []).map((a) => (
                <SelectItem key={a.id} value={String(a.id)}>{a.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div>
          <Label className="text-xs">Period start</Label>
          <Input className="h-9 w-[150px]" type="date" value={periodStart}
            onChange={(e) => setPeriodStart(e.target.value)} />
        </div>
        <div>
          <Label className="text-xs">Period end</Label>
          <Input className="h-9 w-[150px]" type="date" value={periodEnd}
            onChange={(e) => setPeriodEnd(e.target.value)} />
        </div>
        <Button variant="outline" disabled={recompute.isPending} onClick={() => recompute.mutate()}>
          <RefreshCw className={cn("h-4 w-4 mr-1", recompute.isPending && "animate-spin")} />
          Recompute
        </Button>
      </Card>

      {perfQ.isLoading && <Skeleton className="h-40 w-full" />}

      <Card className="p-0 overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Agency</TableHead>
              <TableHead>Period</TableHead>
              <TableHead className="text-right">Assigned</TableHead>
              <TableHead className="text-right">Completed</TableHead>
              <TableHead className="text-right">On time</TableHead>
              <TableHead className="text-right">First-pass approval</TableHead>
              <TableHead className="text-right">Avg rounds</TableHead>
              <TableHead className="text-right">Avg turnaround</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {latestPerAgency.length === 0 ? (
              <TableRow>
                <TableCell colSpan={8} className="text-center text-sm text-muted-foreground py-10">
                  No performance periods computed yet. Set a period above and press Recompute.
                </TableCell>
              </TableRow>
            ) : latestPerAgency.map((p) => (
              <TableRow key={`${p.agency_id}-${p.period_start}`}>
                <TableCell className="font-medium">{p.agency_name}</TableCell>
                <TableCell className="text-xs text-muted-foreground">
                  {p.period_start} → {p.period_end}
                </TableCell>
                <TableCell className="text-right tabular-nums">{p.assignments_total}</TableCell>
                <TableCell className="text-right tabular-nums">{p.assignments_completed}</TableCell>
                <TableCell className={cn("text-right tabular-nums", rateTone(p.on_time_rate))}>
                  {pct(p.on_time_rate)}
                </TableCell>
                <TableCell className={cn("text-right tabular-nums", rateTone(p.first_pass_approval_rate))}>
                  {pct(p.first_pass_approval_rate)}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {p.avg_revision_rounds == null ? "—" : p.avg_revision_rounds}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {p.avg_turnaround_days == null ? "—" : `${p.avg_turnaround_days}d`}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>

      <p className="text-[11px] text-muted-foreground">
        On-time rate counts only completed assignments that had a due date — one with no due date is
        not silently counted as on time. Average rounds is the mean number of submissions per
        completed assignment, so a first-time-right job is 1.
      </p>

      {periods.length > latestPerAgency.length && (
        <Card className="p-4">
          <h2 className="font-medium text-sm mb-2">All computed periods</h2>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Agency</TableHead>
                <TableHead>Period</TableHead>
                <TableHead className="text-right">Completed</TableHead>
                <TableHead className="text-right">On time</TableHead>
                <TableHead>Computed</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {periods.map((p) => (
                <TableRow key={`${p.agency_id}-${p.period_start}-${p.period_end}`}>
                  <TableCell>{p.agency_name}</TableCell>
                  <TableCell className="text-xs">{p.period_start} → {p.period_end}</TableCell>
                  <TableCell className="text-right tabular-nums">{p.assignments_completed}</TableCell>
                  <TableCell className="text-right tabular-nums">{pct(p.on_time_rate)}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {new Date(p.computed_at).toLocaleString()}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
    </div>
  );
}

function pct(v: number | null): string {
  return v == null ? "—" : `${Math.round(v * 100)}%`;
}

function rateTone(v: number | null): string {
  if (v == null) return "";
  if (v >= 0.9) return "text-emerald-700 font-medium";
  if (v >= 0.7) return "text-amber-700";
  return "text-red-700 font-medium";
}

function defaultPeriodStart(): string {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-01`;
}

function defaultPeriodEnd(): string {
  const d = new Date();
  const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
  return end.toISOString().slice(0, 10);
}
