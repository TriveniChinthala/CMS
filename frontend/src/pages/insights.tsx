import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  InsightsFilterBar,
  filtersToParam,
  type InsightsFilter,
} from "@/components/insights-filter-bar";
import { Link } from "react-router-dom";
import {
  BarChart, Bar, Cell, XAxis, YAxis, CartesianGrid, Tooltip as RTooltip, ResponsiveContainer,
} from "recharts";
import {
  Activity, AlertTriangle, Clock, TrendingUp, GaugeCircle, CalendarClock, Layers,
  FileStack, Stethoscope, Workflow, Timer, Download,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { toast } from "@/hooks/use-toast";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { apiFetch } from "@/lib/api";
import { cn } from "@/lib/utils";
import { useAuth } from "@/context/AuthContext";
import { AdoptionTab } from "@/components/insights-adoption-tab";
import { ApproversTab } from "@/components/insights-approvers-tab";

interface InsightsSummary {
  asset_status_counts: {
    total: number;
    in_review: number;
    approved: number;
    published: number;
    withdrawn: number;
    disabled: number;
  };
  avg_mlr_cycle_days: number;
  assets_by_therapy_area: Array<{ name: string; document_count: number }>;
  assets_by_stage: Array<{ stage_name: string; color: string | null; document_count: number }>;
  workflow_health: {
    total_in_flow: number;
    total_overdue: number;
    avg_cycle_days: number;
  };
  sla_compliance: {
    total_evaluated: number;
    total_within_sla: number;
    total_overdue: number;
    percentage: number;
    recovered_last_7_days: number;
  };
  throughput_by_month: Array<{ year_month: string; label: string; approved_count: number }>;
  stage_bottlenecks: Array<{
    stage_id: number;
    stage_name: string;
    lifecycle_name: string;
    sla_days: number | null;
    avg_days_in_stage: number;
    docs_in_stage: number;
  }>;
  expiring_soon: Array<{
    document_id: number;
    document_number: string;
    title: string;
    brand_name: string | null;
    target_country: string | null;
    approval_code: string;
    expires_at: string;
    days_until_expiry: number;
  }>;
  content_coverage_by_indication: Array<{
    indication_code: string;
    indication_label: string;
    document_count: number;
    molecule_name: string;
  }>;
  documents_by_workflow: Array<{
    lifecycle_id: number;
    lifecycle_name: string;
    lifecycle_version: number;
    total: number;
    stages: Array<{
      stage_id: number;
      stage_name: string;
      color: string | null;
      document_count: number;
    }>;
  }>;
}

function slaColorClasses(pct: number): { ring: string; text: string; badge: string } {
  if (pct >= 85) return { ring: "stroke-emerald-500", text: "text-emerald-700", badge: "bg-emerald-50 text-emerald-700 border-emerald-200" };
  if (pct >= 70) return { ring: "stroke-amber-500", text: "text-amber-700", badge: "bg-amber-50 text-amber-700 border-amber-200" };
  return { ring: "stroke-rose-500", text: "text-rose-700", badge: "bg-rose-50 text-rose-700 border-rose-200" };
}

function expiryBadgeClasses(days: number): string {
  if (days < 30) return "bg-rose-50 text-rose-700 border-rose-200";
  if (days < 60) return "bg-amber-50 text-amber-700 border-amber-200";
  return "bg-slate-50 text-slate-700 border-slate-200";
}

function CircularSLA({ pct }: { pct: number }) {
  const c = slaColorClasses(pct);
  const radius = 52;
  const circ = 2 * Math.PI * radius;
  const offset = circ - (Math.min(100, Math.max(0, pct)) / 100) * circ;
  return (
    <div className="relative h-32 w-32">
      <svg viewBox="0 0 120 120" className="h-32 w-32 -rotate-90">
        <circle cx="60" cy="60" r={radius} className="stroke-muted fill-none" strokeWidth="10" />
        <circle
          cx="60" cy="60" r={radius}
          className={cn("fill-none transition-all duration-500", c.ring)}
          strokeWidth="10"
          strokeDasharray={circ}
          strokeDashoffset={offset}
          strokeLinecap="round"
        />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center">
        <div className={cn("text-2xl font-bold leading-none", c.text)}>{Math.round(pct)}%</div>
        <div className="text-[10px] text-muted-foreground mt-1 uppercase tracking-wide">on time</div>
      </div>
    </div>
  );
}

function LoadingGrid() {
  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
      <Skeleton className="h-48 lg:col-span-6" />
      <Skeleton className="h-48 lg:col-span-6" />
      <Skeleton className="h-72 lg:col-span-12" />
      <Skeleton className="h-72 lg:col-span-6" />
      <Skeleton className="h-72 lg:col-span-6" />
      <Skeleton className="h-72 lg:col-span-12" />
    </div>
  );
}

export default function InsightsPage() {
  const { user } = useAuth();
  const isAdmin = (user?.roles ?? []).includes("tenant-admin");
  const [filters, setFilters] = useState<InsightsFilter[]>([]);
  const filtersParam = filtersToParam(filters);
  const { data, isLoading, error } = useQuery({
    queryKey: ["insights-summary", filtersParam],
    queryFn: () =>
      apiFetch<InsightsSummary>(
        `/api/insights/summary${filtersParam ? `?filters=${encodeURIComponent(filtersParam)}` : ""}`,
      ),
    refetchInterval: 60_000,
    // Always refetch fresh data when the page mounts (e.g. right after login)
    // instead of serving a cached snapshot.
    staleTime: 0,
    refetchOnMount: "always",
  });

  // Same filters as the on-screen view, so the PDF matches what is shown.
  const [exporting, setExporting] = useState(false);
  async function handleExport() {
    setExporting(true);
    try {
      const qs = filtersParam ? `?filters=${encodeURIComponent(filtersParam)}` : "";
      const res = await fetch(`/api/insights/summary/pdf${qs}`, { credentials: "include" });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        toast({ title: "Export failed", description: err?.error ?? res.statusText, variant: "destructive" });
        return;
      }
      const blob = await res.blob();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "workflow-insights-report.pdf";
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (err) {
      toast({ title: "Export failed", description: (err as Error | null)?.message ?? "Something went wrong.", variant: "destructive" });
    } finally {
      setExporting(false);
    }
  }

  return (
    <div className="p-6 md:p-8 space-y-6 max-w-[1400px]">
      <div>
        <h1 className="text-2xl font-bold text-foreground">Insights &amp; Analytics</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Workflow health, SLA performance, and content coverage across your tenant.
        </p>
      </div>

      <Tabs defaultValue="workflow" className="w-full">
        <TabsList>
          <TabsTrigger value="workflow">Workflow</TabsTrigger>
          {isAdmin && <TabsTrigger value="adoption">Adoption</TabsTrigger>}
          {isAdmin && <TabsTrigger value="approvers">Approvers</TabsTrigger>}
        </TabsList>
        <TabsContent value="workflow" className="space-y-6">
      <div className="flex items-start justify-between gap-3">
        <div className="flex-1 min-w-0">
          <InsightsFilterBar filters={filters} onChange={setFilters} />
        </div>
        <Button variant="outline" onClick={handleExport} disabled={exporting || !data} data-testid="button-export-workflow-pdf">
          <Download className="h-4 w-4 mr-1.5" />
          {exporting ? "Exporting…" : "Export PDF"}
        </Button>
      </div>

      {error && (
        <Card className="border-rose-200 bg-rose-50">
          <CardContent className="p-4 text-sm text-rose-800">
            Failed to load insights. Please refresh.
          </CardContent>
        </Card>
      )}

      {isLoading && <LoadingGrid />}

      {data && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* Row 0: Asset status counts + Avg MLR cycle */}
          <Card className="lg:col-span-12">
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-base font-semibold">
                <FileStack className="h-4 w-4 text-primary" />
                Asset Status Overview
              </CardTitle>
            </CardHeader>
            <CardContent className={cn("grid grid-cols-2 sm:grid-cols-3 gap-4", isAdmin ? "lg:grid-cols-7" : "lg:grid-cols-6")}>
              {[
                { label: "Total", value: data.asset_status_counts.total, cls: "text-primary" },
                { label: "In Review", value: data.asset_status_counts.in_review, cls: "text-sky-600" },
                { label: "Approved", value: data.asset_status_counts.approved, cls: "text-emerald-600" },
                { label: "Published", value: data.asset_status_counts.published, cls: "text-blue-600" },
                { label: "Withdrawn", value: data.asset_status_counts.withdrawn, cls: "text-slate-500" },
                // CMS-235: disabled docs are only ever non-zero for an admin
                // (the backend excludes them from every metric for everyone
                // else, per CMS-87) — showing a permanently-0 card to
                // regular users would just be noise, so it's admin-only.
                ...(isAdmin ? [{ label: "Disabled", value: data.asset_status_counts.disabled, cls: "text-red-600" }] : []),
              ].map((s) => (
                <div key={s.label} className="rounded-lg border border-border bg-card px-4 py-3">
                  <div className={cn("text-3xl font-bold leading-none", s.cls)}>{s.value}</div>
                  <div className="text-[11px] text-muted-foreground mt-2 uppercase tracking-wide">{s.label}</div>
                </div>
              ))}
              <div className="rounded-lg border border-primary/20 bg-primary/5 px-4 py-3">
                <div className="text-3xl font-bold leading-none text-primary flex items-baseline gap-1">
                  {data.avg_mlr_cycle_days}
                  <span className="text-sm font-normal text-muted-foreground">days</span>
                </div>
                <div className="text-[11px] text-muted-foreground mt-2 uppercase tracking-wide flex items-center gap-1">
                  <Timer className="h-3 w-3" /> Avg MLR cycle
                </div>
              </div>
            </CardContent>
          </Card>

          {/* Row 0b: Assets by Therapy Area + by Stage */}
          <Card className="lg:col-span-6">
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-base font-semibold">
                <Stethoscope className="h-4 w-4 text-primary" />
                Assets by Therapy Area
              </CardTitle>
            </CardHeader>
            <CardContent>
              {data.assets_by_therapy_area.length === 0 ? (
                <div className="text-sm text-muted-foreground py-8 text-center">No therapy areas assigned.</div>
              ) : (
                <div className="h-64">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart
                      data={data.assets_by_therapy_area}
                      layout="vertical"
                      margin={{ top: 4, right: 16, bottom: 4, left: 8 }}
                    >
                      <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" horizontal={false} />
                      <XAxis type="number" allowDecimals={false} tick={{ fontSize: 11, fill: "hsl(var(--muted-foreground))" }} axisLine={false} tickLine={false} />
                      <YAxis type="category" dataKey="name" width={120} tick={{ fontSize: 11, fill: "hsl(var(--muted-foreground))" }} axisLine={false} tickLine={false} />
                      <RTooltip
                        cursor={{ fill: "hsl(var(--muted))", opacity: 0.4 }}
                        contentStyle={{ fontSize: 12, borderRadius: 6, border: "1px solid hsl(var(--border))" }}
                        formatter={(v: number) => [v, "Documents"]}
                      />
                      <Bar dataKey="document_count" fill="hsl(var(--primary))" radius={[0, 4, 4, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              )}
            </CardContent>
          </Card>

          <Card className="lg:col-span-6">
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-base font-semibold">
                <Workflow className="h-4 w-4 text-primary" />
                Assets by Stage
              </CardTitle>
            </CardHeader>
            <CardContent>
              {data.assets_by_stage.length === 0 ? (
                <div className="text-sm text-muted-foreground py-8 text-center">No documents yet.</div>
              ) : (
                <div className="h-64">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={data.assets_by_stage} margin={{ top: 8, right: 12, bottom: 4, left: 0 }}>
                      <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" vertical={false} />
                      <XAxis
                        dataKey="stage_name"
                        tick={{ fontSize: 10, fill: "hsl(var(--muted-foreground))" }}
                        interval={0}
                        angle={-20}
                        textAnchor="end"
                        height={60}
                        axisLine={false}
                        tickLine={false}
                      />
                      <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: "hsl(var(--muted-foreground))" }} axisLine={false} tickLine={false} />
                      <RTooltip
                        cursor={{ fill: "hsl(var(--muted))", opacity: 0.4 }}
                        contentStyle={{ fontSize: 12, borderRadius: 6, border: "1px solid hsl(var(--border))" }}
                        formatter={(v: number) => [v, "Documents"]}
                      />
                      <Bar dataKey="document_count" radius={[4, 4, 0, 0]}>
                        {data.assets_by_stage.map((s, i) => (
                          <Cell key={i} fill={s.color ?? "hsl(var(--primary))"} />
                        ))}
                      </Bar>
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              )}
            </CardContent>
          </Card>

          {/* Row 1: Workflow Health + SLA Compliance */}
          <Card className="lg:col-span-6 border-indigo-100">
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-base font-semibold">
                <Activity className="h-4 w-4 text-indigo-600" />
                Workflow Health
              </CardTitle>
            </CardHeader>
            <CardContent className="grid grid-cols-3 gap-4">
              <div>
                <div className="text-3xl font-bold text-indigo-700 leading-none">
                  {data.workflow_health.total_in_flow}
                </div>
                <div className="text-[11px] text-muted-foreground mt-2 uppercase tracking-wide">
                  Docs in active workflow
                </div>
              </div>
              <div>
                <div className={cn(
                  "text-3xl font-bold leading-none flex items-center gap-1",
                  data.workflow_health.total_overdue > 0 ? "text-rose-700" : "text-emerald-700",
                )}>
                  {data.workflow_health.total_overdue}
                  {data.workflow_health.total_overdue > 0 && (
                    <AlertTriangle className="h-5 w-5" />
                  )}
                </div>
                <div className="text-[11px] text-muted-foreground mt-2 uppercase tracking-wide">
                  Overdue
                </div>
              </div>
              <div>
                <div className="text-3xl font-bold text-foreground leading-none">
                  {data.workflow_health.avg_cycle_days}
                  <span className="text-base font-normal text-muted-foreground ml-1">days</span>
                </div>
                <div className="text-[11px] text-muted-foreground mt-2 uppercase tracking-wide">
                  Avg cycle (90d)
                </div>
              </div>
            </CardContent>
          </Card>

          <Card className="lg:col-span-6">
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-base font-semibold">
                <GaugeCircle className="h-4 w-4 text-emerald-600" />
                SLA Compliance
                <span className="text-[10px] font-normal text-muted-foreground uppercase tracking-wide ml-auto">
                  current state
                </span>
              </CardTitle>
            </CardHeader>
            <CardContent>
              {data.sla_compliance.total_evaluated === 0 ? (
                <div className="text-sm text-muted-foreground py-8 text-center">
                  No docs in stages with SLA tracking.
                </div>
              ) : (
                <div className="flex items-center gap-6">
                  <CircularSLA pct={data.sla_compliance.percentage} />
                  <div className="flex-1 space-y-2 text-sm">
                    <div className="flex items-center justify-between">
                      <span className="text-muted-foreground">Within SLA</span>
                      <span className="font-semibold text-emerald-700">{data.sla_compliance.total_within_sla}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-muted-foreground">Overdue</span>
                      <span className="font-semibold text-rose-700">{data.sla_compliance.total_overdue}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-muted-foreground">Evaluated</span>
                      <span className="font-semibold text-foreground">{data.sla_compliance.total_evaluated}</span>
                    </div>
                    {data.sla_compliance.recovered_last_7_days > 0 && (
                      <div className="pt-2 mt-2 border-t border-border">
                        <Badge variant="outline" className="bg-emerald-50 text-emerald-700 border-emerald-200 text-[11px]">
                          +{data.sla_compliance.recovered_last_7_days} recovered in last 7 days
                        </Badge>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </CardContent>
          </Card>

          {/* Row 2: Throughput chart */}
          <Card className="lg:col-span-12">
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-base font-semibold">
                <TrendingUp className="h-4 w-4 text-indigo-600" />
                Documents Approved - Last 12 Months
              </CardTitle>
            </CardHeader>
            <CardContent>
              <div className="h-64">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={data.throughput_by_month} margin={{ top: 8, right: 12, bottom: 4, left: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" vertical={false} />
                    <XAxis
                      dataKey="label"
                      tick={{ fontSize: 11, fill: "hsl(var(--muted-foreground))" }}
                      tickFormatter={(v: string) => v.split(" ")[0]}
                      axisLine={false}
                      tickLine={false}
                    />
                    <YAxis
                      tick={{ fontSize: 11, fill: "hsl(var(--muted-foreground))" }}
                      allowDecimals={false}
                      axisLine={false}
                      tickLine={false}
                    />
                    <RTooltip
                      cursor={{ fill: "hsl(var(--muted))", opacity: 0.4 }}
                      contentStyle={{ fontSize: 12, borderRadius: 6, border: "1px solid hsl(var(--border))" }}
                      labelStyle={{ fontWeight: 600 }}
                      formatter={(v: number) => [v, "Approved"]}
                    />
                    <Bar dataKey="approved_count" fill="#030460" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </CardContent>
          </Card>

          {/* Row 3: Bottlenecks + Expiring */}
          <Card className="lg:col-span-6">
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-base font-semibold">
                <Clock className="h-4 w-4 text-amber-600" />
                Stage Bottlenecks
                <span className="text-[10px] font-normal text-muted-foreground uppercase tracking-wide ml-auto">
                  top 5 by avg time
                </span>
              </CardTitle>
            </CardHeader>
            <CardContent>
              {data.stage_bottlenecks.length === 0 ? (
                <div className="text-sm text-muted-foreground py-8 text-center">
                  No docs currently sitting in any non-terminal stage.
                </div>
              ) : (
                <ul className="divide-y divide-border">
                  {data.stage_bottlenecks.map((b) => {
                    const overSla = b.sla_days != null && b.avg_days_in_stage > b.sla_days * 1.5;
                    return (
                      <li key={b.stage_id}>
                        <Link
                          to={`/app/documents?stage=${b.stage_id}`}
                          className="flex items-center justify-between py-2.5 px-1 -mx-1 rounded-md hover:bg-muted/40 transition-colors"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="text-sm font-medium text-foreground truncate">{b.stage_name}</div>
                            <div className="flex items-center gap-1.5 mt-0.5">
                              <Badge variant="outline" className="text-[10px] font-normal h-4 px-1.5">
                                {b.lifecycle_name}
                              </Badge>
                              <span className="text-[11px] text-muted-foreground">
                                {b.docs_in_stage} doc{b.docs_in_stage === 1 ? "" : "s"}
                              </span>
                            </div>
                          </div>
                          <div className={cn(
                            "text-sm font-semibold tabular-nums whitespace-nowrap ml-3 px-2 py-1 rounded",
                            overSla ? "bg-amber-50 text-amber-700" : "text-muted-foreground",
                          )}>
                            {b.avg_days_in_stage.toFixed(1)}d
                            {b.sla_days != null && (
                              <span className="text-[10px] font-normal opacity-70 ml-1">
                                / {b.sla_days}d SLA
                              </span>
                            )}
                          </div>
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              )}
            </CardContent>
          </Card>

          <Card className="lg:col-span-6">
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-base font-semibold">
                <CalendarClock className="h-4 w-4 text-rose-600" />
                Approval Expiring - Next 90 Days
              </CardTitle>
            </CardHeader>
            <CardContent>
              {data.expiring_soon.length === 0 ? (
                <div className="text-sm text-muted-foreground py-8 text-center">
                  No approvals expiring in the next 90 days.
                </div>
              ) : (
                <ul className="divide-y divide-border">
                  {data.expiring_soon.map((e) => (
                    <li key={e.document_id}>
                      <Link
                        to={`/app/documents/${e.document_id}`}
                        className="flex items-center justify-between py-2.5 px-1 -mx-1 rounded-md hover:bg-muted/40 transition-colors"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="text-[11px] font-mono text-muted-foreground">{e.document_number}</span>
                            {e.brand_name && (
                              <Badge variant="outline" className="text-[10px] font-normal h-4 px-1.5">
                                {e.brand_name}
                              </Badge>
                            )}
                          </div>
                          <div className="text-sm font-medium text-foreground truncate mt-0.5">{e.title}</div>
                        </div>
                        <Badge variant="outline" className={cn(
                          "text-[11px] tabular-nums whitespace-nowrap ml-3",
                          expiryBadgeClasses(e.days_until_expiry),
                        )}>
                          {e.days_until_expiry < 0
                            ? `Expired ${Math.abs(e.days_until_expiry)}d ago`
                            : `${e.days_until_expiry}d`}
                        </Badge>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>

          {/* Row 4: Content coverage by indication */}
          <Card className="lg:col-span-12">
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-base font-semibold">
                <Layers className="h-4 w-4 text-indigo-600" />
                Content Coverage by Indication
                <span className="text-[10px] font-normal text-muted-foreground uppercase tracking-wide ml-auto">
                  approved docs per indication
                </span>
              </CardTitle>
            </CardHeader>
            <CardContent>
              {data.content_coverage_by_indication.length === 0 ? (
                <div className="text-sm text-muted-foreground py-8 text-center">
                  Indications not yet populated on documents. Add indication metadata to enable this view.
                </div>
              ) : (
                (() => {
                  const rows = data.content_coverage_by_indication;
                  const max = Math.max(...rows.map((x) => x.document_count), 1);
                  return (
                    <div className="space-y-2">
                      {rows.map((c) => {
                        const widthPct = (c.document_count / max) * 100;
                        return (
                          <div key={c.indication_code} className="flex items-center gap-3">
                            <div className="w-56 min-w-56 text-sm">
                              <div className="font-medium text-foreground truncate">{c.indication_label}</div>
                              <div className="text-[11px] text-muted-foreground truncate">{c.molecule_name}</div>
                            </div>
                            <div className="flex-1 h-6 bg-muted/40 rounded-sm overflow-hidden">
                              <div
                                className="h-full bg-indigo-500 rounded-sm transition-all duration-500 flex items-center justify-end pr-2"
                                style={{ width: `${Math.max(4, widthPct)}%` }}
                              >
                                <span className="text-[11px] font-semibold text-white tabular-nums">
                                  {c.document_count}
                                </span>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  );
                })()
              )}
            </CardContent>
          </Card>

          {/* Row 5: Documents by Workflow (V1 vs V2 occupancy) */}
          {data.documents_by_workflow.length > 0 && (
            <Card className="lg:col-span-12">
              <CardHeader className="pb-3">
                <CardTitle className="flex items-center gap-2 text-base font-semibold">
                  <Workflow className="h-4 w-4 text-primary" />
                  Documents by Workflow
                  <span className="text-[10px] font-normal text-muted-foreground uppercase tracking-wide ml-auto">
                    stage occupancy per workflow
                  </span>
                </CardTitle>
              </CardHeader>
              <CardContent className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {data.documents_by_workflow.map((wf) => (
                  <div key={wf.lifecycle_id} className="rounded-lg border border-border bg-card p-4">
                    <div className="flex items-center justify-between mb-3">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-semibold text-foreground">{wf.lifecycle_name}</span>
                        <Badge variant="outline" className="text-[10px] font-normal h-4 px-1.5">
                          v{wf.lifecycle_version}
                        </Badge>
                      </div>
                      <span className="text-[11px] text-muted-foreground tabular-nums">
                        {wf.total} doc{wf.total === 1 ? "" : "s"}
                      </span>
                    </div>
                    <div className="space-y-2">
                      {wf.stages.map((s) => (
                        <Link
                          key={s.stage_id}
                          to={`/app/documents?stage=${s.stage_id}`}
                          className="flex items-center gap-3 group"
                        >
                          <div className="w-40 min-w-40 flex items-center gap-2 text-sm">
                            <span
                              className="h-2.5 w-2.5 rounded-full shrink-0"
                              style={{ backgroundColor: s.color ?? "hsl(var(--primary))" }}
                            />
                            <span className="text-foreground truncate group-hover:underline">{s.stage_name}</span>
                          </div>
                          <div className="flex-1 h-5 bg-muted/40 rounded-sm overflow-hidden">
                            <div
                              className="h-full rounded-sm transition-all duration-500"
                              style={{
                                width: `${wf.total > 0 ? Math.max(s.document_count > 0 ? 6 : 0, (s.document_count / wf.total) * 100) : 0}%`,
                                backgroundColor: s.color ?? "hsl(var(--primary))",
                              }}
                            />
                          </div>
                          <span className="w-7 text-right text-sm font-semibold text-foreground tabular-nums">
                            {s.document_count}
                          </span>
                        </Link>
                      ))}
                    </div>
                  </div>
                ))}
              </CardContent>
            </Card>
          )}
        </div>
      )}
        </TabsContent>
        {isAdmin && (
          <TabsContent value="adoption">
            <AdoptionTab />
          </TabsContent>
        )}
        {isAdmin && (
          <TabsContent value="approvers">
            <ApproversTab />
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
}
