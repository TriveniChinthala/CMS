import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip as RTooltip, ResponsiveContainer,
  PieChart, Pie, Cell, Legend,
} from "recharts";
import { Download } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";

export interface AdoptionSnapshot {
  generated_at: string;
  total_users: number;
  active_users_in_period: number;
  new_users_in_period: number;
  dau: number;
  wau: number;
  mau: number;
  login_success_count: number;
  login_failure_count: number;
  login_trend: Array<{ date: string; count: number }>;
  feature_usage: Array<{ action: string; count: number }>;
  support_tickets: Array<{ issue_type: string; count: number }>;
  error_summary: Array<{ severity: string; count: number }>;
}

const DONUT_COLORS = ["#4f46e5", "#0891b2", "#16a34a", "#ca8a04", "#dc2626", "#7c3aed", "#db2777", "#0d9488"];

function humanBytes(b?: number | null) {
  if (b == null) return "-";
  if (b < 1024) return `${b} B`;
  const kb = b / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${Math.round(mb * 10) / 10} MB`;
  const gb = mb / 1024;
  return `${Math.round(gb * 10) / 10} GB`;
}

function StatCard({ label, value, hint }: Readonly<{ label: string; value: string | number; hint?: string }>) {
  return (
    <Card>
      <CardHeader className="pb-2"><CardTitle className="text-sm text-muted-foreground">{label}</CardTitle></CardHeader>
      <CardContent>
        <div className="text-2xl font-semibold break-all">{value}</div>
        {hint ? <div className="text-sm text-muted-foreground mt-1">{hint}</div> : null}
      </CardContent>
    </Card>
  );
}

export type AdoptionStorageSummary =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; totalBytes: number; totalObjects: number };

export interface AdoptionStorageQuery {
  configured: boolean;
  usage: { total_bytes: number; total_objects: number } | null;
}

export function buildAdoptionStorageSummary(input: {
  isLoading: boolean;
  isError: boolean;
  data?: AdoptionStorageQuery;
}): AdoptionStorageSummary | undefined {
  if (input.isLoading) return { status: "loading" };
  if (input.isError) return { status: "error" };
  if (!input.data?.configured) return undefined;
  if (!input.data.usage) return { status: "error" };
  return {
    status: "ready",
    totalBytes: input.data.usage.total_bytes,
    totalObjects: input.data.usage.total_objects,
  };
}

export interface AdoptionReportViewProps {
  data: AdoptionSnapshot;
  periodLabel: string;
  onExport: () => void;
  exporting: boolean;
  storage?: AdoptionStorageSummary;
}

function storageCard(storage: AdoptionStorageSummary) {
  if (storage.status === "loading") {
    return (
      <Card>
        <CardHeader className="pb-2"><CardTitle className="text-sm text-muted-foreground">Total storage</CardTitle></CardHeader>
        <CardContent>
          <Skeleton className="h-8 w-28" />
          <Skeleton className="mt-2 h-4 w-20" />
        </CardContent>
      </Card>
    );
  }
  if (storage.status === "error") {
    return <StatCard label="Total storage" value="Failed to load" />;
  }
  const objectCount = storage.totalObjects;
  return (
    <StatCard
      label="Total storage"
      value={humanBytes(storage.totalBytes)}
      hint={`${objectCount} object${objectCount === 1 ? "" : "s"}`}
    />
  );
}

export function AdoptionReportView({ data, periodLabel, onExport, exporting, storage }: Readonly<AdoptionReportViewProps>) {
  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <p className="text-sm text-muted-foreground">
          Showing data for {periodLabel} · generated {new Date(data.generated_at).toLocaleString()}
        </p>
        <Button variant="outline" onClick={onExport} disabled={exporting}>
          <Download className="h-4 w-4 mr-1.5" />
          Export PDF
        </Button>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4">
        <StatCard label="Total users" value={data.total_users}/>
        <StatCard label={`Active users (${periodLabel})`} value={data.active_users_in_period} hint="Signed in during this period" />
        <StatCard label={`New users (${periodLabel})`} value={data.new_users_in_period} />
        <StatCard label="Daily active (DAU)" value={data.dau} />
        <StatCard label="Weekly active (WAU)" value={data.wau} />
        <StatCard label="Monthly active (MAU)" value={data.mau} />
      </div>

      <div className={storage ? "grid grid-cols-1 sm:grid-cols-3 gap-4" : "grid grid-cols-2 gap-4"}>
        <StatCard label="Stickiness (DAU/MAU)" value={`${data.mau > 0 ? Math.round((data.dau / data.mau) * 100) : 0}%`} />
        <StatCard
          label="Login failure rate"
          value={(() => {
            const attempts = data.login_success_count + data.login_failure_count;
            const pct = attempts > 0 ? Math.round((data.login_failure_count / attempts) * 100) : 0;
            return `${pct}% (${data.login_failure_count} of ${attempts})`;
          })()}
        />
        {storage ? storageCard(storage) : null}
      </div>

      <Card>
        <CardHeader><CardTitle className="text-base">{`Daily logins (${periodLabel})`}</CardTitle></CardHeader>
        <CardContent>
          <ResponsiveContainer width="100%" height={200}>
            <BarChart data={data.login_trend}>
              <CartesianGrid strokeDasharray="3 3" />
              <XAxis dataKey="date" tick={{ fontSize: 10 }} />
              <YAxis allowDecimals={false} />
              <RTooltip />
              <Bar dataKey="count" fill="#4f46e5" radius={[3, 3, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </CardContent>
      </Card>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <Card>
          <CardHeader><CardTitle className="text-sm">{`Most-used features (${periodLabel})`}</CardTitle></CardHeader>
          <CardContent>
            {data.feature_usage.length === 0 ? (
              <p className="text-muted-foreground text-sm">No activity recorded.</p>
            ) : (
              <ResponsiveContainer width="100%" height={Math.max(160, data.feature_usage.slice(0, 8).length * 32)}>
                <BarChart data={data.feature_usage.slice(0, 8)} layout="vertical" margin={{ left: 24 }}>
                  <CartesianGrid strokeDasharray="3 3" horizontal={false} />
                  <XAxis type="number" allowDecimals={false} />
                  <YAxis type="category" dataKey="action" width={140} tick={{ fontSize: 11 }} />
                  <RTooltip />
                  <Bar dataKey="count" fill="#4f46e5" radius={[0, 3, 3, 0]} />
                </BarChart>
              </ResponsiveContainer>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader><CardTitle className="text-sm">{`Support requests (${periodLabel})`}</CardTitle></CardHeader>
          <CardContent>
            {data.support_tickets.length === 0 ? (
              <p className="text-muted-foreground text-sm">No support requests recorded.</p>
            ) : (
              <ResponsiveContainer width="100%" height={200}>
                <PieChart>
                  <Pie data={data.support_tickets} dataKey="count" nameKey="issue_type" innerRadius={40} outerRadius={70}>
                    {data.support_tickets.map((_, i) => <Cell key={i} fill={DONUT_COLORS[i % DONUT_COLORS.length]} />)}
                  </Pie>
                  <RTooltip />
                  <Legend />
                </PieChart>
              </ResponsiveContainer>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader><CardTitle className="text-sm">{`Application errors (${periodLabel})`}</CardTitle></CardHeader>
          <CardContent>
            {data.error_summary.length === 0 ? (
              <p className="text-muted-foreground text-sm">No errors recorded.</p>
            ) : (
              <ResponsiveContainer width="100%" height={200}>
                <PieChart>
                  <Pie data={data.error_summary} dataKey="count" nameKey="severity" innerRadius={40} outerRadius={70}>
                    {data.error_summary.map((_, i) => <Cell key={i} fill={DONUT_COLORS[i % DONUT_COLORS.length]} />)}
                  </Pie>
                  <RTooltip />
                  <Legend />
                </PieChart>
              </ResponsiveContainer>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
