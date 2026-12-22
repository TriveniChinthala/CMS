import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  BarChart, Bar, LineChart, Line, XAxis, YAxis, CartesianGrid,
  Tooltip as RTooltip, ResponsiveContainer, Legend, Cell,
} from "recharts";
import { apiFetch } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  Gauge, TrendingDown, TrendingUp, Minus, AlertTriangle, CheckCircle2, FileStack, RotateCcw,
} from "lucide-react";
import { SlaForecastCard } from "@/components/insights-sla-forecast";

// ---------------------------------------------------------------------------
// Types mirror services/analytics/velocity-engine.ts
// ---------------------------------------------------------------------------

interface StageMetric {
  stage_id: number; stage_name: string; order_index: number;
  sample_size: number; avg_days: number | null; median_days: number | null; p90_days: number | null;
  throughput: number; rejection_rate: number;
  sla_days: number | null; sla_breach_rate: number | null; bypassed_exits: number;
}
interface DimensionMetric {
  key: string; label: string; documents_approved: number;
  avg_cycle_days: number | null; median_cycle_days: number | null; p90_cycle_days: number | null;
}
interface ReviewerMetric {
  user_id: number; name: string; actions: number; forwards: number; send_backs: number;
  send_back_rate: number; avg_turnaround_days: number | null; median_turnaround_days: number | null;
}
interface VelocityResponse {
  period: { from: string; to: string };
  totals: {
    documents_created: number; documents_approved: number;
    documents_rejected: number; documents_withdrawn: number;
  };
  cycle_time: { sample_size: number; avg_days: number | null; median_days: number | null; p90_days: number | null };
  stage_metrics: StageMetric[];
  by_brand: DimensionMetric[];
  by_therapy: DimensionMetric[];
  by_country: DimensionMetric[];
  by_content_type: DimensionMetric[];
  by_reviewer: ReviewerMetric[];
  bottleneck: {
    slowest_stage: { stage_id: number; stage_name: string; avg_days: number } | null;
    most_rejected_stage: { stage_id: number; stage_name: string; rejection_rate: number } | null;
  };
  trend: {
    previous_period: { from: string; to: string };
    previous_avg_cycle_days: number | null;
    change_pct: number | null;
    direction: "improving" | "stable" | "worsening" | "unknown";
  };
}
interface TrendPoint {
  month: string; documents_created: number; documents_approved: number;
  avg_cycle_days: number | null; median_cycle_days: number | null; p90_cycle_days: number | null;
  bottleneck_stage: string | null; source: "snapshot" | "live";
}
interface FilterOptions {
  brands: { id: number; name: string }[];
  therapy_areas: { id: number; name: string }[];
  countries: { code: string }[];
}
interface ContentTypeOption { id: number; type_label: string }

const PERIODS = [
  { value: "this_month", label: "This month" },
  { value: "last_month", label: "Last month" },
  { value: "last_3_months", label: "Last 3 months" },
  { value: "last_6_months", label: "Last 6 months" },
  { value: "last_12_months", label: "Last 12 months" },
  { value: "ytd", label: "Year to date" },
];

const DIMENSIONS = [
  { value: "brand", label: "Brand" },
  { value: "therapy", label: "Therapy Area" },
  { value: "country", label: "Country" },
  { value: "content_type", label: "Content Type" },
] as const;

const ALL = "__all__";

export default function ContentVelocityPage() {
  const [period, setPeriod] = useState("last_3_months");
  const [brandId, setBrandId] = useState(ALL);
  const [therapyId, setTherapyId] = useState(ALL);
  const [countryCode, setCountryCode] = useState(ALL);
  const [contentTypeId, setContentTypeId] = useState(ALL);
  const [dimension, setDimension] = useState<(typeof DIMENSIONS)[number]["value"]>("brand");

  const qs = new URLSearchParams({ period });
  if (brandId !== ALL) qs.set("brand_id", brandId);
  if (therapyId !== ALL) qs.set("therapy_id", therapyId);
  if (countryCode !== ALL) qs.set("country_code", countryCode);
  if (contentTypeId !== ALL) qs.set("content_type", contentTypeId);

  const velocityQ = useQuery({
    queryKey: ["analytics", "velocity", qs.toString()],
    queryFn: () => apiFetch<VelocityResponse>(`/api/analytics/velocity?${qs.toString()}`),
  });
  const trendQ = useQuery({
    queryKey: ["analytics", "velocity", "trend"],
    queryFn: () => apiFetch<{ points: TrendPoint[] }>("/api/analytics/velocity/trend?months=12"),
  });
  const optionsQ = useQuery({
    queryKey: ["insights", "filter-options"],
    queryFn: () => apiFetch<FilterOptions>("/api/insights/filter-options"),
  });
  // GET /api/content-types returns a bare array, not a wrapper object.
  const contentTypesQ = useQuery({
    queryKey: ["content-types", "taxonomy"],
    queryFn: () => apiFetch<ContentTypeOption[]>("/api/content-types?active=1"),
  });

  const v = velocityQ.data;
  const stages = (v?.stage_metrics ?? []).slice().sort((a, b) => a.order_index - b.order_index);
  const waterfall = stages.map((s) => ({
    name: s.stage_name,
    avg: s.avg_days ?? 0,
    p90: s.p90_days ?? 0,
    isBottleneck: v?.bottleneck.slowest_stage?.stage_id === s.stage_id,
  }));
  const comparisonRows: DimensionMetric[] =
    dimension === "brand" ? v?.by_brand ?? []
    : dimension === "therapy" ? v?.by_therapy ?? []
    : dimension === "country" ? v?.by_country ?? []
    : v?.by_content_type ?? [];

  return (
    <div className="p-8 space-y-6">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-2xl font-semibold flex items-center gap-2">
            <Gauge className="h-6 w-6" /> Content Velocity
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            How long content actually takes to clear MLR, where it stalls, and whether that is improving.
            Durations are <strong>working days</strong> and exclude parallel-review sub-decisions and
            emergency-bypass moves — see the note below the waterfall.
          </p>
        </div>
        <Select value={period} onValueChange={setPeriod}>
          <SelectTrigger className="w-[180px]"><SelectValue /></SelectTrigger>
          <SelectContent>
            {PERIODS.map((p) => <SelectItem key={p.value} value={p.value}>{p.label}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>

      {/* Filters */}
      <Card className="p-3 flex flex-wrap items-center gap-3">
        <FilterSelect
          label="Brand" value={brandId} onChange={setBrandId}
          options={(optionsQ.data?.brands ?? []).map((b) => ({ value: String(b.id), label: b.name }))}
        />
        <FilterSelect
          label="Therapy Area" value={therapyId} onChange={setTherapyId}
          options={(optionsQ.data?.therapy_areas ?? []).map((t) => ({ value: String(t.id), label: t.name }))}
        />
        <FilterSelect
          label="Country" value={countryCode} onChange={setCountryCode}
          options={(optionsQ.data?.countries ?? []).map((c) => ({ value: c.code, label: c.code }))}
        />
        <FilterSelect
          label="Content Type" value={contentTypeId} onChange={setContentTypeId}
          options={(contentTypesQ.data ?? []).map((t) => ({ value: String(t.id), label: t.type_label }))}
        />
      </Card>

      {/*
        Innovation Feature 3 — predicted SLA outcomes for everything in flight.

        The spec asked for this widget on the Insights dashboard. It lives here
        instead because frontend/src/pages/insights.tsx carries unrelated
        uncommitted work from another change (the stage-label disambiguation
        patch) that this build must not touch or sweep into a commit. Content
        Velocity is the closest fit — both surfaces answer "how is work moving
        and will it land on time". Moving the card into Insights later is a
        one-line import once that work is committed.
      */}
      <SlaForecastCard />

      {velocityQ.isLoading && <Skeleton className="h-28 w-full" />}

      {v && (
        <>
          {/* Summary cards */}
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
            <StatCard icon={<FileStack className="h-4 w-4" />} label="Created" value={v.totals.documents_created} />
            <StatCard icon={<CheckCircle2 className="h-4 w-4 text-emerald-600" />} label="Approved" value={v.totals.documents_approved} />
            <StatCard icon={<RotateCcw className="h-4 w-4 text-amber-600" />} label="Sent back" value={v.totals.documents_rejected} />
            <StatCard
              icon={<Gauge className="h-4 w-4" />} label="Avg cycle"
              value={v.cycle_time.avg_days == null ? "—" : `${v.cycle_time.avg_days}d`}
              sub={`median ${fmt(v.cycle_time.median_days)} · p90 ${fmt(v.cycle_time.p90_days)}`}
            />
            <StatCard
              icon={<TrendIcon direction={v.trend.direction} />} label="Vs previous"
              value={v.trend.change_pct == null ? "—" : `${v.trend.change_pct > 0 ? "+" : ""}${v.trend.change_pct}%`}
              sub={trendLabel(v.trend.direction)}
            />
            <StatCard
              icon={<AlertTriangle className="h-4 w-4 text-orange-600" />} label="Bottleneck"
              value={v.bottleneck.slowest_stage?.stage_name ?? "—"}
              sub={v.bottleneck.slowest_stage ? `${v.bottleneck.slowest_stage.avg_days}d avg` : undefined}
            />
          </div>

          {/* Stage waterfall */}
          <Card className="p-4">
            <div className="flex items-center justify-between mb-3">
              <h2 className="font-medium text-sm">Time in each stage</h2>
              {v.bottleneck.most_rejected_stage && (
                <Badge variant="secondary" className="text-[10px]">
                  Most send-backs: {v.bottleneck.most_rejected_stage.stage_name} ({v.bottleneck.most_rejected_stage.rejection_rate}%)
                </Badge>
              )}
            </div>
            <div className="h-64">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={waterfall} margin={{ top: 8, right: 8, bottom: 8, left: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} className="stroke-muted" />
                  <XAxis dataKey="name" tick={{ fontSize: 11 }} interval={0} angle={-12} textAnchor="end" height={54} />
                  <YAxis tick={{ fontSize: 11 }} label={{ value: "working days", angle: -90, position: "insideLeft", style: { fontSize: 11 } }} />
                  <RTooltip formatter={(val: number, name: string) => [`${val} d`, name === "avg" ? "Average" : "p90"]} />
                  <Legend wrapperStyle={{ fontSize: 11 }} formatter={(n) => (n === "avg" ? "Average" : "p90")} />
                  <Bar dataKey="avg" radius={[3, 3, 0, 0]}>
                    {waterfall.map((d, i) => (
                      <Cell key={i} fill={d.isBottleneck ? "#f97316" : "#3b82f6"} />
                    ))}
                  </Bar>
                  <Bar dataKey="p90" fill="#cbd5e1" radius={[3, 3, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
            <StageTable stages={stages} bottleneckId={v.bottleneck.slowest_stage?.stage_id ?? null} />
          </Card>

          {/* 12-month trend */}
          <Card className="p-4">
            <h2 className="font-medium text-sm mb-3">12-month cycle-time trend</h2>
            <div className="h-56">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={trendQ.data?.points ?? []} margin={{ top: 8, right: 8, bottom: 8, left: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} className="stroke-muted" />
                  <XAxis dataKey="month" tick={{ fontSize: 11 }} tickFormatter={(m: string) => m.slice(0, 7)} />
                  <YAxis tick={{ fontSize: 11 }} />
                  <RTooltip />
                  <Legend wrapperStyle={{ fontSize: 11 }} />
                  <Line type="monotone" dataKey="avg_cycle_days" name="Avg cycle (d)" stroke="#3b82f6" strokeWidth={2} dot={{ r: 3 }} connectNulls />
                  <Line type="monotone" dataKey="p90_cycle_days" name="p90 (d)" stroke="#cbd5e1" strokeWidth={2} dot={false} connectNulls />
                  <Line type="monotone" dataKey="documents_approved" name="Approved" stroke="#10b981" strokeWidth={2} dot={false} />
                </LineChart>
              </ResponsiveContainer>
            </div>
            <p className="text-[11px] text-muted-foreground mt-2">
              Closed months come from stored snapshots so the series does not shift as documents are amended;
              months with no snapshot (including the current one) are computed live.
            </p>
          </Card>

          {/* Comparison */}
          <Card className="p-4">
            <div className="flex items-center justify-between mb-3 gap-3">
              <h2 className="font-medium text-sm">Cycle time by dimension</h2>
              <Select value={dimension} onValueChange={(v2) => setDimension(v2 as typeof dimension)}>
                <SelectTrigger className="w-[170px] h-8 text-xs"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {DIMENSIONS.map((d) => <SelectItem key={d.value} value={d.value}>{d.label}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{DIMENSIONS.find((d) => d.value === dimension)!.label}</TableHead>
                  <TableHead className="text-right">Approved</TableHead>
                  <TableHead className="text-right">Avg (d)</TableHead>
                  <TableHead className="text-right">Median (d)</TableHead>
                  <TableHead className="text-right">p90 (d)</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {comparisonRows.length === 0 ? (
                  <TableRow><TableCell colSpan={5} className="text-center text-muted-foreground py-6">
                    No approvals in this period.
                  </TableCell></TableRow>
                ) : comparisonRows.map((r) => (
                  <TableRow key={r.key}>
                    <TableCell className="font-medium">{r.label}</TableCell>
                    <TableCell className="text-right tabular-nums">{r.documents_approved}</TableCell>
                    <TableCell className="text-right tabular-nums">{fmt(r.avg_cycle_days)}</TableCell>
                    <TableCell className="text-right tabular-nums">{fmt(r.median_cycle_days)}</TableCell>
                    <TableCell className="text-right tabular-nums">{fmt(r.p90_cycle_days)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>

          {/* Reviewer performance */}
          <Card className="p-4">
            <h2 className="font-medium text-sm mb-3">Reviewer performance</h2>
            <p className="text-[11px] text-muted-foreground mb-2">
              Turnaround is how long a document sat in the stage before this reviewer cleared it —
              not how long they personally spent on it.
            </p>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Reviewer</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                  <TableHead className="text-right">Forwards</TableHead>
                  <TableHead className="text-right">Send-backs</TableHead>
                  <TableHead className="text-right">Send-back rate</TableHead>
                  <TableHead className="text-right">Avg turnaround (d)</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {(v.by_reviewer ?? []).length === 0 ? (
                  <TableRow><TableCell colSpan={6} className="text-center text-muted-foreground py-6">
                    No reviewer actions in this period.
                  </TableCell></TableRow>
                ) : v.by_reviewer.map((r) => (
                  <TableRow key={r.user_id}>
                    <TableCell className="font-medium">{r.name}</TableCell>
                    <TableCell className="text-right tabular-nums">{r.actions}</TableCell>
                    <TableCell className="text-right tabular-nums">{r.forwards}</TableCell>
                    <TableCell className="text-right tabular-nums">{r.send_backs}</TableCell>
                    <TableCell className="text-right tabular-nums">{r.send_back_rate}%</TableCell>
                    <TableCell className="text-right tabular-nums">{fmt(r.avg_turnaround_days)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
        </>
      )}
    </div>
  );
}

function StageTable({ stages, bottleneckId }: { stages: StageMetric[]; bottleneckId: number | null }) {
  const totalBypassed = stages.reduce((s, x) => s + x.bypassed_exits, 0);
  return (
    <>
      <Table className="mt-3">
        <TableHeader>
          <TableRow>
            <TableHead>Stage</TableHead>
            <TableHead className="text-right">Entered</TableHead>
            <TableHead className="text-right">Measured</TableHead>
            <TableHead className="text-right">Avg (d)</TableHead>
            <TableHead className="text-right">Median (d)</TableHead>
            <TableHead className="text-right">p90 (d)</TableHead>
            <TableHead className="text-right">SLA</TableHead>
            <TableHead className="text-right">SLA breach</TableHead>
            <TableHead className="text-right">Send-back rate</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {stages.map((s) => (
            <TableRow key={s.stage_id} className={s.stage_id === bottleneckId ? "bg-orange-50/60" : undefined}>
              <TableCell className="font-medium">
                {s.stage_name}
                {s.stage_id === bottleneckId && (
                  <Badge variant="secondary" className="ml-2 text-[10px] bg-orange-100 text-orange-800">Bottleneck</Badge>
                )}
              </TableCell>
              <TableCell className="text-right tabular-nums">{s.throughput}</TableCell>
              <TableCell className="text-right tabular-nums">{s.sample_size}</TableCell>
              <TableCell className="text-right tabular-nums">{fmt(s.avg_days)}</TableCell>
              <TableCell className="text-right tabular-nums">{fmt(s.median_days)}</TableCell>
              <TableCell className="text-right tabular-nums">{fmt(s.p90_days)}</TableCell>
              <TableCell className="text-right tabular-nums">{s.sla_days ?? "—"}</TableCell>
              <TableCell className="text-right tabular-nums">{s.sla_breach_rate == null ? "—" : `${s.sla_breach_rate}%`}</TableCell>
              <TableCell className="text-right tabular-nums">{s.rejection_rate}%</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <p className="text-[11px] text-muted-foreground mt-2">
        "Measured" counts completed stage occupancies. Parallel-review sub-decisions are not stage moves and
        are excluded entirely.
        {totalBypassed > 0 && (
          <> {totalBypassed} occupanc{totalBypassed === 1 ? "y was" : "ies were"} ended by an emergency bypass
          and excluded from the durations — an admin force-advance says nothing about review speed.</>
        )}
      </p>
    </>
  );
}

function FilterSelect({
  label, value, onChange, options,
}: {
  label: string; value: string; onChange: (v: string) => void;
  options: { value: string; label: string }[];
}) {
  return (
    <div className="flex items-center gap-1.5">
      <span className="text-xs text-muted-foreground">{label}</span>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger className="h-8 w-[160px] text-xs"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL}>All</SelectItem>
          {options.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
        </SelectContent>
      </Select>
    </div>
  );
}

function StatCard({
  icon, label, value, sub,
}: {
  icon: React.ReactNode; label: string; value: React.ReactNode; sub?: string;
}) {
  return (
    <Card className="p-3">
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">{icon} {label}</div>
      <div className="text-xl font-semibold mt-1 truncate" title={String(value)}>{value}</div>
      {sub && <div className="text-[11px] text-muted-foreground mt-0.5">{sub}</div>}
    </Card>
  );
}

function TrendIcon({ direction }: { direction: string }) {
  if (direction === "improving") return <TrendingDown className="h-4 w-4 text-emerald-600" />;
  if (direction === "worsening") return <TrendingUp className="h-4 w-4 text-red-600" />;
  return <Minus className="h-4 w-4 text-muted-foreground" />;
}

function trendLabel(direction: string): string {
  if (direction === "improving") return "faster than last period";
  if (direction === "worsening") return "slower than last period";
  if (direction === "stable") return "roughly unchanged";
  return "no comparable history";
}

function fmt(n: number | null | undefined): string {
  return n == null ? "—" : String(n);
}
