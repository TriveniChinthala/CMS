import { useQuery } from "@tanstack/react-query";
import {
  Bar, BarChart, CartesianGrid, Cell, Line, LineChart, Pie, PieChart,
  ResponsiveContainer, Tooltip, XAxis, YAxis,
} from "recharts";
import {
  AlertTriangle, Archive, CheckCircle2, Clock, Download, HardDrive, Images, Package,
} from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { humanBytes } from "./types";
import { ExportHistory } from "./ExportJobs";
import type { PackShot } from "./PackShots";

interface Summary {
  total_assets: number;
  active_assets: number;
  expiring_90d: number;
  expired: number;
  storage_bytes: number;
  downloads_30d: number;
  pending_pack_shots: number;
}
interface Bucket { value: string; count: number }
interface TrendPoint { month: string; count: number; bytes: number }
interface ExpiringRow {
  asset_id: number; file_name: string; asset_type: string | null; brand_name: string | null;
  expires_on: string; days_left: number; kind: string; source_name?: string | null; license_type?: string | null;
}
interface UsageRow {
  asset_id: number; file_name: string; asset_type: string | null; brand_name: string | null;
  file_size: number; download_count: number; uploaded_at: string;
}

const DONUT_COLORS = ["#10b981", "#64748b", "#f59e0b", "#ef4444", "#6366f1", "#a855f7"];

function SummaryCard({
  icon, label, value, tone,
}: {
  icon: React.ReactNode; label: string; value: string | number; tone?: string;
}) {
  return (
    <Card className="p-3">
      <div className={`flex items-center gap-1.5 text-xs ${tone ?? "text-muted-foreground"}`}>
        {icon} {label}
      </div>
      <div className="text-xl font-semibold mt-1">{value}</div>
    </Card>
  );
}

function DataTable<T>({
  title, rows, columns, empty,
}: {
  title: string;
  rows: T[];
  columns: Array<{ header: string; cell: (row: T) => React.ReactNode }>;
  empty: string;
}) {
  return (
    <Card className="p-0 overflow-hidden">
      <h2 className="text-sm font-medium px-3 py-2 border-b">{title}</h2>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-muted/40">
            <tr>
              {columns.map((c) => (
                <th key={c.header} className="text-left px-3 py-1.5 font-medium">{c.header}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => (
              <tr key={i} className="border-t">
                {columns.map((c) => (
                  <td key={c.header} className="px-3 py-1.5">{c.cell(row)}</td>
                ))}
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={columns.length} className="px-3 py-6 text-center text-muted-foreground">{empty}</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

export default function DamDashboardPage() {
  const summary = useQuery({
    queryKey: ["dam-analytics", "summary"],
    queryFn: () => apiFetch<Summary>("/api/dam/analytics/summary"),
  });
  const byType = useQuery({
    queryKey: ["dam-analytics", "by-type"],
    queryFn: () => apiFetch<{ by_type: Bucket[]; by_status: Bucket[] }>("/api/dam/analytics/by-type"),
  });
  const uploadTrend = useQuery({
    queryKey: ["dam-analytics", "upload-trend"],
    queryFn: () => apiFetch<{ trend: TrendPoint[] }>("/api/dam/analytics/upload-trend"),
  });
  const storageTrend = useQuery({
    queryKey: ["dam-analytics", "storage-trend"],
    queryFn: () => apiFetch<{ trend: TrendPoint[] }>("/api/dam/analytics/storage-trend"),
  });
  const expiring = useQuery({
    queryKey: ["dam-analytics", "expiring"],
    queryFn: () => apiFetch<{ expiring: ExpiringRow[] }>("/api/dam/analytics/expiring?days=90"),
  });
  const mostUsed = useQuery({
    queryKey: ["dam-analytics", "most-used"],
    queryFn: () => apiFetch<{ assets: UsageRow[] }>("/api/dam/analytics/most-used"),
  });
  const leastUsed = useQuery({
    queryKey: ["dam-analytics", "least-used"],
    queryFn: () => apiFetch<{ assets: UsageRow[] }>("/api/dam/analytics/least-used"),
  });
  const pending = useQuery({
    queryKey: ["dam-analytics", "pending-pack-shots"],
    queryFn: () => apiFetch<{ packShots: PackShot[] }>("/api/dam/analytics/pending-pack-shots"),
  });

  const assetExpiring = (expiring.data?.expiring ?? []).filter((e) => e.kind === "asset");
  const rightsExpiring = (expiring.data?.expiring ?? []).filter((e) => e.kind !== "asset");

  return (
    <div className="p-8 space-y-8">
      <div>
        <h1 className="text-xl font-semibold flex items-center gap-2">
          <Images className="h-5 w-5" /> DAM Dashboard
        </h1>
        <p className="text-sm text-muted-foreground mt-1">
          Library health at a glance — what is live, what lapses soon, what nobody uses.
        </p>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
        <SummaryCard icon={<Images className="h-3.5 w-3.5" />} label="Total assets" value={summary.data?.total_assets ?? "—"} />
        <SummaryCard icon={<CheckCircle2 className="h-3.5 w-3.5" />} label="Active" value={summary.data?.active_assets ?? "—"} tone="text-emerald-600" />
        <SummaryCard icon={<Clock className="h-3.5 w-3.5" />} label="Expiring (90d)" value={summary.data?.expiring_90d ?? "—"} tone="text-amber-600" />
        <SummaryCard icon={<Archive className="h-3.5 w-3.5" />} label="Expired" value={summary.data?.expired ?? "—"} tone="text-red-600" />
        <SummaryCard icon={<HardDrive className="h-3.5 w-3.5" />} label="Storage" value={summary.data ? humanBytes(summary.data.storage_bytes) : "—"} />
        <SummaryCard icon={<Download className="h-3.5 w-3.5" />} label="Downloads (30d)" value={summary.data?.downloads_30d ?? "—"} />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="p-3">
          <h2 className="text-sm font-medium mb-2">Assets by type</h2>
          <ResponsiveContainer width="100%" height={220}>
            <BarChart data={byType.data?.by_type ?? []} layout="vertical" margin={{ left: 20 }}>
              <CartesianGrid strokeDasharray="3 3" horizontal={false} />
              <XAxis type="number" fontSize={11} />
              <YAxis type="category" dataKey="value" width={90} fontSize={11} />
              <Tooltip />
              <Bar dataKey="count" fill="#6366f1" radius={[0, 4, 4, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </Card>

        <Card className="p-3">
          <h2 className="text-sm font-medium mb-2">Assets by status</h2>
          <ResponsiveContainer width="100%" height={220}>
            <PieChart>
              <Pie
                data={byType.data?.by_status ?? []}
                dataKey="count"
                nameKey="value"
                innerRadius={50}
                outerRadius={85}
                label={(entry: { value?: string }) => entry.value ?? ""}
              >
                {(byType.data?.by_status ?? []).map((_, i) => (
                  <Cell key={i} fill={DONUT_COLORS[i % DONUT_COLORS.length]} />
                ))}
              </Pie>
              <Tooltip />
            </PieChart>
          </ResponsiveContainer>
        </Card>

        <Card className="p-3">
          <h2 className="text-sm font-medium mb-2">Uploads (12 months)</h2>
          <ResponsiveContainer width="100%" height={200}>
            <LineChart data={uploadTrend.data?.trend ?? []}>
              <CartesianGrid strokeDasharray="3 3" />
              <XAxis dataKey="month" fontSize={10} />
              <YAxis fontSize={11} allowDecimals={false} />
              <Tooltip />
              <Line type="monotone" dataKey="count" stroke="#6366f1" strokeWidth={2} dot={false} />
            </LineChart>
          </ResponsiveContainer>
        </Card>

        <Card className="p-3">
          <h2 className="text-sm font-medium mb-2">Storage growth (12 months)</h2>
          <ResponsiveContainer width="100%" height={200}>
            <LineChart data={storageTrend.data?.trend ?? []}>
              <CartesianGrid strokeDasharray="3 3" />
              <XAxis dataKey="month" fontSize={10} />
              <YAxis fontSize={11} tickFormatter={(v: number) => humanBytes(v)} width={70} />
              <Tooltip formatter={(v: number) => humanBytes(v)} />
              <Line type="monotone" dataKey="bytes" stroke="#10b981" strokeWidth={2} dot={false} />
            </LineChart>
          </ResponsiveContainer>
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <DataTable
          title="Expiring assets (next 90 days)"
          rows={assetExpiring}
          empty="Nothing expiring."
          columns={[
            { header: "Asset", cell: (r: ExpiringRow) => r.file_name },
            { header: "Type", cell: (r: ExpiringRow) => r.asset_type ?? "—" },
            { header: "Brand", cell: (r: ExpiringRow) => r.brand_name ?? "—" },
            { header: "Expires", cell: (r: ExpiringRow) => r.expires_on },
            {
              header: "Days",
              cell: (r: ExpiringRow) => (
                <Badge variant="outline" className={Number(r.days_left) < 0 ? "bg-red-100 text-red-800 border-red-200" : ""}>
                  {r.days_left}
                </Badge>
              ),
            },
          ]}
        />

        <DataTable
          title="Rights expiring (next 90 days)"
          rows={rightsExpiring}
          empty="No licences or consents lapsing."
          columns={[
            { header: "Asset", cell: (r: ExpiringRow) => r.file_name },
            { header: "Kind", cell: (r: ExpiringRow) => r.kind },
            { header: "Source", cell: (r: ExpiringRow) => r.source_name ?? "—" },
            { header: "Expires", cell: (r: ExpiringRow) => r.expires_on },
          ]}
        />

        <DataTable
          title="Most used (top 10 by download)"
          rows={mostUsed.data?.assets ?? []}
          empty="No downloads recorded yet."
          columns={[
            { header: "Asset", cell: (r: UsageRow) => r.file_name },
            { header: "Brand", cell: (r: UsageRow) => r.brand_name ?? "—" },
            { header: "Downloads", cell: (r: UsageRow) => r.download_count },
          ]}
        />

        <DataTable
          title="Least used (90+ days, never downloaded)"
          rows={leastUsed.data?.assets ?? []}
          empty="Every older asset has been used at least once."
          columns={[
            { header: "Asset", cell: (r: UsageRow) => r.file_name },
            { header: "Brand", cell: (r: UsageRow) => r.brand_name ?? "—" },
            { header: "Size", cell: (r: UsageRow) => humanBytes(r.file_size) },
            { header: "Uploaded", cell: (r: UsageRow) => r.uploaded_at?.slice(0, 10) },
          ]}
        />
      </div>

      <DataTable
        title={`Pending pack shot approvals${summary.data?.pending_pack_shots ? ` (${summary.data.pending_pack_shots})` : ""}`}
        rows={pending.data?.packShots ?? []}
        empty="Nothing awaiting approval."
        columns={[
          { header: "Brand", cell: (r: PackShot) => r.brand_name ?? `#${r.brand_id}` },
          { header: "Country", cell: (r: PackShot) => r.country_code },
          { header: "Version", cell: (r: PackShot) => `v${r.version}` },
          { header: "File", cell: (r: PackShot) => r.file_name ?? "—" },
          {
            header: "",
            cell: () => (
              <span className="inline-flex items-center gap-1 text-xs text-amber-700">
                <Package className="h-3 w-3" /> awaiting review
              </span>
            ),
          },
        ]}
      />

      <ExportHistory />

      {(summary.data?.expired ?? 0) > 0 && (
        <Card className="p-3 border-red-200 bg-red-50/50 text-sm flex items-start gap-2">
          <AlertTriangle className="h-4 w-4 text-red-600 mt-0.5" />
          <span>
            {summary.data!.expired} asset(s) are past their expiry date and are blocked from download and CDN delivery.
          </span>
        </Card>
      )}
    </div>
  );
}
