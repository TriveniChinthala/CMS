import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  BarChart, Bar, LineChart, Line, XAxis, YAxis, CartesianGrid,
  Tooltip as RTooltip, ResponsiveContainer, Legend,
} from "recharts";
import { apiFetch } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  Blocks, Layers, CheckCircle2, Clock, FileText, XCircle, Gauge, Grid3x3,
} from "lucide-react";

/**
 * Modular Content analytics — how much of the module library exists, how much
 * of it is approved, and how much of it is actually being reused.
 *
 * Built on the same parts as its siblings in this folder rather than a new
 * visual language: ContentVelocity's recharts cards and ranked tables, and
 * ContentCoverage's sticky-first-column matrix. Someone who has read one of
 * those pages should not have to learn a third grid to read this one.
 */

// ---------------------------------------------------------------------------
// Types mirror routes/analytics.ts — GET /api/analytics/modules{,/coverage}
// ---------------------------------------------------------------------------

type ModuleStatus = "draft" | "under_review" | "approved" | "withdrawn";

interface RankedModule {
  id: number;
  name: string;
  asset_type: string;
  approval_status: ModuleStatus;
  /** Document POSITIONS currently carrying the module (document_modules). */
  assembly_count: number;
  /** Insertion EVENTS ever recorded (text_asset_usages). See ReuseNote below. */
  usage_count: number;
  /** Distinct documents the module has ever been inserted into. */
  document_count: number;
}

interface ModuleAnalytics {
  total_modules: number;
  total_module_families: number;
  by_status: Array<{ approval_status: ModuleStatus; count: number }>;
  by_type: Array<{ asset_type: string; count: number }>;
  most_used: RankedModule[];
  least_used: RankedModule[];
  recently_approved: Array<{
    id: number; name: string; asset_type: string;
    approval_status: ModuleStatus; approved_at: string;
  }>;
  creation_trend: Array<{ month: string; count: number }>;
  approval_velocity: { sample_size: number; avg_days: number | null };
}

interface CoverageCell {
  asset_type: string;
  total: number;
  by_status: Record<ModuleStatus, number>;
}
interface CoverageRow {
  brand_id: number | null;
  brand_name: string;
  is_unscoped: boolean;
  total: number;
  cells: CoverageCell[];
}
interface CoverageReport {
  asset_types: string[];
  statuses: ModuleStatus[];
  matrix: CoverageRow[];
  totals: {
    total: number;
    by_asset_type: Array<{ asset_type: string; count: number }>;
    by_status: Array<{ approval_status: ModuleStatus; count: number }>;
  };
}

const TYPE_LABEL: Record<string, string> = {
  headline: "Headline",
  copy_block: "Copy block",
  cta: "CTA",
  boilerplate: "Boilerplate",
  image: "Image",
  claim_block: "Claim block",
};
const typeLabel = (t: string) => TYPE_LABEL[t] ?? t.replace(/_/g, " ");

const STATUS_LABEL: Record<ModuleStatus, string> = {
  draft: "Draft",
  under_review: "Under review",
  approved: "Approved",
  withdrawn: "Withdrawn",
};
const STATUS_BADGE: Record<ModuleStatus, string> = {
  draft: "bg-muted text-muted-foreground",
  under_review: "bg-amber-100 text-amber-800",
  approved: "bg-emerald-100 text-emerald-800",
  withdrawn: "bg-red-100 text-red-800",
};

/** Matrix cell selector — totals, or one status at a time. */
const ALL_STATUSES = "__all__";

export default function ModuleAnalyticsPage() {
  const [matrixStatus, setMatrixStatus] = useState<string>(ALL_STATUSES);

  const modulesQ = useQuery({
    queryKey: ["analytics", "modules"],
    queryFn: () => apiFetch<ModuleAnalytics>("/api/analytics/modules"),
  });
  const coverageQ = useQuery({
    queryKey: ["analytics", "modules", "coverage"],
    queryFn: () => apiFetch<CoverageReport>("/api/analytics/modules/coverage"),
  });

  const m = modulesQ.data;
  const statusCount = (s: ModuleStatus) =>
    m?.by_status.find((r) => r.approval_status === s)?.count ?? 0;

  const typeChart = (m?.by_type ?? []).map((r) => ({
    name: typeLabel(r.asset_type),
    modules: r.count,
  }));

  return (
    <div className="p-8 space-y-6" data-testid="page-module-analytics">
      <div>
        <h1 className="text-2xl font-semibold flex items-center gap-2">
          <Blocks className="h-6 w-6" /> Module Analytics
        </h1>
        <p className="text-sm text-muted-foreground mt-1">
          The reusable module library — what it holds, what has cleared review, and which modules the
          business actually assembles documents from. Modules are approved once and reused, so an
          approved module nobody reaches for is wasted review effort, not a saving.
        </p>
      </div>

      {modulesQ.isLoading && <Skeleton className="h-28 w-full" />}

      {m && (
        <>
          {/* Summary cards */}
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
            <StatCard
              testId="stat-total-modules"
              icon={<Blocks className="h-4 w-4" />}
              label="Modules"
              value={m.total_modules}
            />
            <StatCard
              testId="stat-module-families"
              icon={<Layers className="h-4 w-4" />}
              label="Distinct modules"
              value={m.total_module_families}
              sub="version families, not rows"
            />
            <StatCard
              testId="stat-approved-modules"
              icon={<CheckCircle2 className="h-4 w-4 text-emerald-600" />}
              label="Approved"
              value={statusCount("approved")}
            />
            <StatCard
              testId="stat-under-review-modules"
              icon={<Clock className="h-4 w-4 text-amber-600" />}
              label="Under review"
              value={statusCount("under_review")}
            />
            <StatCard
              testId="stat-draft-modules"
              icon={<FileText className="h-4 w-4 text-muted-foreground" />}
              label="Draft"
              value={statusCount("draft")}
              sub={`${statusCount("withdrawn")} withdrawn`}
            />
            <StatCard
              testId="stat-approval-velocity"
              icon={<Gauge className="h-4 w-4" />}
              label="Avg approval"
              value={m.approval_velocity.avg_days == null ? "—" : `${m.approval_velocity.avg_days}d`}
              sub={`over ${m.approval_velocity.sample_size} approved module${
                m.approval_velocity.sample_size === 1 ? "" : "s"
              }`}
            />
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            {/* Library composition */}
            <Card className="p-4" data-testid="chart-modules-by-type">
              <h2 className="font-medium text-sm mb-3">Library by module type</h2>
              <div className="h-60">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={typeChart} margin={{ top: 8, right: 8, bottom: 8, left: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" vertical={false} className="stroke-muted" />
                    <XAxis dataKey="name" tick={{ fontSize: 11 }} interval={0} angle={-12} textAnchor="end" height={54} />
                    <YAxis tick={{ fontSize: 11 }} allowDecimals={false} />
                    <RTooltip />
                    <Bar dataKey="modules" name="Modules" fill="#3b82f6" radius={[3, 3, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
              <p className="text-[11px] text-muted-foreground mt-2">
                Every type the library supports is charted, including the ones at zero — a type nobody
                has authored yet is a finding, not an absence.
              </p>
            </Card>

            {/* Creation trend */}
            <Card className="p-4" data-testid="chart-module-creation-trend">
              <h2 className="font-medium text-sm mb-3">Modules created per month</h2>
              <div className="h-60">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={m.creation_trend} margin={{ top: 8, right: 8, bottom: 8, left: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" vertical={false} className="stroke-muted" />
                    <XAxis dataKey="month" tick={{ fontSize: 11 }} />
                    <YAxis tick={{ fontSize: 11 }} allowDecimals={false} />
                    <RTooltip />
                    <Legend wrapperStyle={{ fontSize: 11 }} />
                    <Line
                      type="monotone" dataKey="count" name="Created"
                      stroke="#3b82f6" strokeWidth={2} dot={{ r: 3 }}
                    />
                  </LineChart>
                </ResponsiveContainer>
              </div>
              <p className="text-[11px] text-muted-foreground mt-2">
                Counted by the month the module was created. A month with nothing new is still a point
                on the line, so a quiet quarter reads as a quiet quarter rather than disappearing.
              </p>
            </Card>
          </div>

          {/* Reuse rankings */}
          <div className="grid gap-4 lg:grid-cols-2">
            <ReuseTable
              testId="table-most-reused"
              rowTestIdPrefix="row-most-reused"
              title="Most reused modules"
              caption="Every status, so a heavily-assembled module that has since been withdrawn shows up here — that is approved copy still sitting in live documents."
              rows={m.most_used}
              emptyLabel="No module has been assembled into a document yet."
            />
            <ReuseTable
              testId="table-least-reused"
              rowTestIdPrefix="row-least-reused"
              title="Least reused approved modules"
              caption="Approved modules only. A module cannot be used before it is approved, so an unfiltered list would just be a list of drafts; these cleared review and nobody has reached for them since."
              rows={m.least_used}
              emptyLabel="No approved modules yet."
            />
          </div>

          <ReuseNote />

          {/* Recently approved */}
          <Card className="p-4">
            <h2 className="font-medium text-sm mb-3">Recently approved</h2>
            <Table data-testid="table-recently-approved">
              <TableHeader>
                <TableRow>
                  <TableHead>Module</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Status now</TableHead>
                  <TableHead className="text-right">Approved</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {m.recently_approved.length === 0 ? (
                  <TableRow><TableCell colSpan={4} className="text-center text-muted-foreground py-6">
                    Nothing has been approved yet.
                  </TableCell></TableRow>
                ) : m.recently_approved.map((r) => (
                  <TableRow key={r.id} data-testid={`row-recently-approved-${r.id}`}>
                    <TableCell className="font-medium">{r.name}</TableCell>
                    <TableCell>{typeLabel(r.asset_type)}</TableCell>
                    <TableCell><StatusBadge status={r.approval_status} /></TableCell>
                    <TableCell className="text-right tabular-nums">{fmtDate(r.approved_at)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            <p className="text-[11px] text-muted-foreground mt-2">
              "Status now" can read Withdrawn: withdrawal does not erase the approval that happened, and
              the date is when review cleared it.
            </p>
          </Card>
        </>
      )}

      {/* Brand × type coverage */}
      {coverageQ.isLoading && <Skeleton className="h-48 w-full" />}
      {coverageQ.data && (
        <CoverageMatrix
          report={coverageQ.data}
          status={matrixStatus}
          onStatusChange={setMatrixStatus}
        />
      )}
    </div>
  );
}

/**
 * The distinction the whole page rests on, stated once where both tables can be
 * read against it rather than repeated in two tooltips.
 */
function ReuseNote() {
  return (
    <Card className="p-4">
      <h2 className="font-medium text-sm mb-2">Assemblies and uses are different numbers</h2>
      <div className="grid gap-4 md:grid-cols-3 text-[12px] text-muted-foreground">
        <div>
          <div className="font-medium text-foreground">In documents</div>
          Distinct documents the module has ever been inserted into. This is what the tables are ranked
          on, because it is the only one of the three that re-editing a document cannot inflate.
        </div>
        <div>
          <div className="font-medium text-foreground">Assemblies</div>
          Document positions that carry the module <em>right now</em>. It goes down when a module is
          taken out of a document, so it is the number to read before withdrawing something.
        </div>
        <div>
          <div className="font-medium text-foreground">Uses</div>
          Insertion events ever recorded. The log is append-only and never deduplicated, so it only
          goes up — and re-assembling a document writes a fresh event for every module in it. It
          answers how often the module has been reached for, not where it is today.
        </div>
      </div>
    </Card>
  );
}

function ReuseTable({
  testId, rowTestIdPrefix, title, caption, rows, emptyLabel,
}: {
  testId: string;
  rowTestIdPrefix: string;
  title: string;
  caption: string;
  rows: RankedModule[];
  emptyLabel: string;
}) {
  return (
    <Card className="p-4">
      <h2 className="font-medium text-sm mb-1">{title}</h2>
      <p className="text-[11px] text-muted-foreground mb-2">{caption}</p>
      <Table data-testid={testId}>
        <TableHeader>
          <TableRow>
            <TableHead>Module</TableHead>
            <TableHead>Type</TableHead>
            <TableHead>Status</TableHead>
            <TableHead className="text-right">In documents</TableHead>
            <TableHead className="text-right">Assemblies</TableHead>
            <TableHead className="text-right">Uses</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.length === 0 ? (
            <TableRow><TableCell colSpan={6} className="text-center text-muted-foreground py-6">
              {emptyLabel}
            </TableCell></TableRow>
          ) : rows.map((r) => (
            <TableRow key={r.id} data-testid={`${rowTestIdPrefix}-${r.id}`}>
              <TableCell className="font-medium max-w-[220px] truncate" title={r.name}>{r.name}</TableCell>
              <TableCell>{typeLabel(r.asset_type)}</TableCell>
              <TableCell><StatusBadge status={r.approval_status} /></TableCell>
              <TableCell className="text-right tabular-nums">{r.document_count}</TableCell>
              <TableCell className="text-right tabular-nums">{r.assembly_count}</TableCell>
              <TableCell className="text-right tabular-nums">{r.usage_count}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Card>
  );
}

function CoverageMatrix({
  report, status, onStatusChange,
}: {
  report: CoverageReport;
  status: string;
  onStatusChange: (v: string) => void;
}) {
  const showing = (cell: CoverageCell) =>
    status === ALL_STATUSES ? cell.total : cell.by_status[status as ModuleStatus] ?? 0;

  return (
    <Card className="p-0" data-testid="card-module-coverage">
      <div className="flex items-center justify-between gap-3 p-4 pb-3">
        <div>
          <h2 className="font-medium text-sm flex items-center gap-2">
            <Grid3x3 className="h-4 w-4" /> Module coverage by brand
          </h2>
          <p className="text-[11px] text-muted-foreground mt-1">
            Every brand gets a row even with an empty library — that is the largest gap this grid can
            show. Modules with no brand are not dropped and not counted into each brand: they are
            in scope for all of them, and get their own row at the bottom.
          </p>
        </div>
        <Select value={status} onValueChange={onStatusChange}>
          <SelectTrigger className="w-[170px] h-8 text-xs" data-testid="select-coverage-status">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL_STATUSES}>All statuses</SelectItem>
            {report.statuses.map((s) => (
              <SelectItem key={s} value={s}>{STATUS_LABEL[s]}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-sm" data-testid="table-module-coverage">
          <thead className="bg-muted/50">
            <tr>
              <th className="text-left px-3 py-2 font-medium sticky left-0 bg-muted/50 min-w-[200px]">
                Brand
              </th>
              {report.asset_types.map((t) => (
                <th key={t} className="text-center px-3 py-2 font-medium min-w-[90px]">
                  {typeLabel(t)}
                </th>
              ))}
              <th className="text-center px-3 py-2 font-medium min-w-[70px]">Total</th>
            </tr>
          </thead>
          <tbody>
            {report.matrix.length === 0 ? (
              <tr>
                <td colSpan={report.asset_types.length + 2} className="text-center text-muted-foreground py-10">
                  No brands and no modules yet. Create a module in the library and this grid populates.
                </td>
              </tr>
            ) : report.matrix.map((row) => {
              const key = row.brand_id ?? "unscoped";
              return (
                <tr key={key} className="border-t" data-testid={`row-coverage-${key}`}>
                  <td className="px-3 py-2 sticky left-0 bg-background font-medium">
                    {row.brand_name}
                    {row.is_unscoped && (
                      <Badge variant="secondary" className="ml-2 text-[10px]">Every brand</Badge>
                    )}
                  </td>
                  {row.cells.map((cell) => {
                    const n = showing(cell);
                    return (
                      <td
                        key={cell.asset_type}
                        className={`px-3 py-2 text-center tabular-nums ${n === 0 ? "text-muted-foreground" : ""}`}
                        data-testid={`cell-coverage-${key}-${cell.asset_type}`}
                        title={report.statuses
                          .map((s) => `${STATUS_LABEL[s]}: ${cell.by_status[s] ?? 0}`)
                          .join(" · ")}
                      >
                        {n === 0 ? "—" : n}
                      </td>
                    );
                  })}
                  <td className="px-3 py-2 text-center tabular-nums font-medium">{row.total}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="flex flex-wrap gap-3 p-4 pt-3 text-[11px] text-muted-foreground">
        <span>Library total: <strong className="text-foreground">{report.totals.total}</strong></span>
        {report.totals.by_status.map((s) => (
          <span key={s.approval_status}>
            {STATUS_LABEL[s.approval_status]}: <strong className="text-foreground">{s.count}</strong>
          </span>
        ))}
        <span className="inline-flex items-center gap-1">
          <XCircle className="h-3.5 w-3.5" /> An em dash is a genuine zero, not missing data — hover any
          cell for its full status breakdown.
        </span>
      </div>
    </Card>
  );
}

function StatusBadge({ status }: { status: ModuleStatus }) {
  return (
    <Badge variant="secondary" className={`text-[10px] ${STATUS_BADGE[status]}`}>
      {STATUS_LABEL[status]}
    </Badge>
  );
}

function StatCard({
  icon, label, value, sub, testId,
}: {
  icon: React.ReactNode; label: string; value: React.ReactNode; sub?: string; testId: string;
}) {
  return (
    <Card className="p-3" data-testid={testId}>
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">{icon} {label}</div>
      <div className="text-xl font-semibold mt-1 truncate" title={String(value)}>{value}</div>
      {sub && <div className="text-[11px] text-muted-foreground mt-0.5">{sub}</div>}
    </Card>
  );
}

/** Timestamps arrive as ISO strings; only the day matters on this page. */
function fmtDate(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toISOString().slice(0, 10);
}
