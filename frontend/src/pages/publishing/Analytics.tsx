import { useState } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { BarChart3, MailOpen, MousePointerClick, Send, Timer } from "lucide-react";

interface Totals {
  deliveries: number;
  opens: number;
  clicks: number;
  views: number;
  downloads: number;
  open_rate: number;
  click_rate: number;
  avg_duration_seconds: number | null;
}
interface ChannelRow extends Totals { channel: string }
interface CountryRow extends Totals { country_code: string }
interface DocumentRow extends Totals {
  document_id: number; document_number: string; title: string;
}
interface TrendPoint { date: string; deliveries: number; opens: number; clicks: number }

interface Performance {
  overall: Totals;
  by_channel: ChannelRow[];
  by_country: CountryRow[];
  by_document: DocumentRow[];
  engagement_trend: TrendPoint[];
}

interface Channel { id: number; channel_code: string; channel_name: string }

function pct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

/**
 * Publishing analytics.
 *
 * Every rate on this page is OPENS OVER DELIVERIES, counting EVENTS rather than
 * unique recipients — the label under each figure says so, because the other
 * reading gives different numbers and a report that does not say which it means
 * is not a report.
 *
 * Tracking data is INHERENTLY INCOMPLETE and the page says that too: a mail
 * client that blocks remote images never fires the pixel, so an open rate is a
 * floor rather than a measurement. Presenting it without that caveat invites
 * somebody to draw a conclusion the data cannot support.
 */
export default function PublishingAnalytics() {
  const [channelId, setChannelId] = useState("all");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");

  const channelsQ = useQuery({
    queryKey: ["admin", "publishing-channels"],
    queryFn: () => apiFetch<{ channels: Channel[] }>("/api/admin/publishing-channels"),
    // Tenant-admin only; an author without it simply gets no channel filter
    // rather than an error banner on an otherwise working page.
    retry: false,
  });

  const params = new URLSearchParams();
  if (channelId !== "all") params.set("channel_id", channelId);
  if (dateFrom) params.set("date_from", new Date(dateFrom).toISOString());
  if (dateTo) params.set("date_to", new Date(`${dateTo}T23:59:59Z`).toISOString());

  const q = useQuery({
    queryKey: ["analytics", "publishing", "performance", params.toString()],
    queryFn: () => apiFetch<Performance>(
      `/api/analytics/publishing/performance${params.toString() ? `?${params}` : ""}`,
    ),
  });

  const d = q.data;
  const maxTrend = Math.max(1, ...(d?.engagement_trend ?? []).map((t) => t.deliveries));

  return (
    <div className="p-8 space-y-8">
      <div>
        <h1 className="text-xl font-semibold flex items-center gap-2">
          <BarChart3 className="h-5 w-5" /> Publishing Analytics
        </h1>
        <p className="text-sm text-muted-foreground mt-1">
          Engagement with material that has gone out. Rates are events over deliveries — see the
          note below the summary.
        </p>
      </div>

      <Card className="p-4">
        <div className="grid gap-3 sm:grid-cols-3">
          <div className="space-y-1.5">
            <Label>Channel</Label>
            <Select value={channelId} onValueChange={setChannelId}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All channels</SelectItem>
                {(channelsQ.data?.channels ?? []).map((c) => (
                  <SelectItem key={c.id} value={String(c.id)}>{c.channel_name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="from">From</Label>
            <Input id="from" type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="to">To</Label>
            <Input id="to" type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} />
          </div>
        </div>
      </Card>

      {q.isLoading && <Card className="p-4 text-sm text-muted-foreground">Loading…</Card>}
      {q.isError && (
        <Card className="p-4 text-sm text-destructive">
          Could not load analytics: {(q.error as Error).message}
        </Card>
      )}

      {d && (
        <>
          <div className="grid gap-3 grid-cols-2 lg:grid-cols-5">
            <Stat label="Deliveries" value={String(d.overall.deliveries)} icon={<Send className="h-4 w-4 text-muted-foreground" />} />
            <Stat label="Opens" value={String(d.overall.opens)} sub={pct(d.overall.open_rate)} icon={<MailOpen className="h-4 w-4 text-emerald-600" />} />
            <Stat label="Clicks" value={String(d.overall.clicks)} sub={pct(d.overall.click_rate)} icon={<MousePointerClick className="h-4 w-4 text-sky-600" />} />
            <Stat label="Views" value={String(d.overall.views)} sub={`${d.overall.downloads} downloads`} icon={<BarChart3 className="h-4 w-4 text-muted-foreground" />} />
            <Stat
              label="Avg. time"
              value={d.overall.avg_duration_seconds != null ? `${d.overall.avg_duration_seconds}s` : "—"}
              sub="where reported"
              icon={<Timer className="h-4 w-4 text-muted-foreground" />}
            />
          </div>

          <p className="text-xs text-muted-foreground">
            Rates divide <strong>events</strong> by deliveries, not unique recipients — the same
            person opening twice counts twice. Open tracking depends on a mail client loading a
            remote image, and many block it by default, so an open rate is a <strong>floor</strong>
            {" "}rather than a measurement.
          </p>

          <div className="grid gap-4 lg:grid-cols-2">
            <Card className="p-4">
              <h2 className="text-sm font-semibold mb-3">Engagement by channel</h2>
              {d.by_channel.length === 0 && (
                <p className="text-sm text-muted-foreground">No tracked activity in this window.</p>
              )}
              <div className="space-y-3">
                {d.by_channel.map((c) => (
                  <div key={c.channel} className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <span>{(channelsQ.data?.channels ?? []).find((ch) => ch.channel_code === c.channel)?.channel_name ?? c.channel}</span>
                      <span className="tabular-nums text-muted-foreground">
                        {c.opens}/{c.deliveries} · {pct(c.open_rate)}
                      </span>
                    </div>
                    <div className="h-2 rounded bg-muted overflow-hidden">
                      <div
                        className="h-full bg-emerald-500"
                        style={{ width: `${Math.min(100, c.open_rate * 100)}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>

              {d.by_country.length > 0 && (
                <>
                  <h3 className="text-xs font-semibold mt-4 mb-2 text-muted-foreground">By market</h3>
                  <div className="space-y-1">
                    {d.by_country.map((c) => (
                      <div key={c.country_code} className="flex justify-between text-xs">
                        <span>{c.country_code}</span>
                        <span className="tabular-nums text-muted-foreground">
                          {c.deliveries} delivered · {pct(c.open_rate)} opened
                        </span>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </Card>

            <Card className="p-4">
              <h2 className="text-sm font-semibold mb-3">Daily trend</h2>
              {d.engagement_trend.length === 0 && (
                <p className="text-sm text-muted-foreground">Nothing to plot yet.</p>
              )}
              <div className="flex items-end gap-1 h-40">
                {d.engagement_trend.map((t) => (
                  <div
                    key={t.date}
                    className="flex-1 flex flex-col justify-end gap-0.5 min-w-1"
                    title={`${t.date}: ${t.deliveries} delivered, ${t.opens} opened, ${t.clicks} clicked`}
                  >
                    <div
                      className="bg-sky-500 rounded-sm"
                      style={{ height: `${(t.clicks / maxTrend) * 100}%` }}
                    />
                    <div
                      className="bg-emerald-500 rounded-sm"
                      style={{ height: `${(t.opens / maxTrend) * 100}%` }}
                    />
                    <div
                      className="bg-muted-foreground/40 rounded-sm"
                      style={{ height: `${(t.deliveries / maxTrend) * 100}%` }}
                    />
                  </div>
                ))}
              </div>
              <div className="flex gap-3 text-xs text-muted-foreground mt-2">
                <span className="flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-sm bg-muted-foreground/40" /> delivered
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-sm bg-emerald-500" /> opened
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-sm bg-sky-500" /> clicked
                </span>
              </div>
            </Card>
          </div>

          <Card>
            <div className="p-4 pb-0">
              <h2 className="text-sm font-semibold">Top performing content</h2>
            </div>
            {d.by_document.length === 0 ? (
              <p className="p-4 text-sm text-muted-foreground">No tracked activity in this window.</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Document</TableHead>
                    <TableHead className="text-right">Delivered</TableHead>
                    <TableHead className="text-right">Opened</TableHead>
                    <TableHead className="text-right">Open rate</TableHead>
                    <TableHead className="text-right">Clicked</TableHead>
                    <TableHead className="text-right hidden md:table-cell">Avg. time</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {d.by_document.map((r) => (
                    <TableRow key={r.document_id}>
                      <TableCell>
                        <Link
                          to={`/app/documents/${r.document_id}?tab=publications`}
                          className="font-medium hover:underline"
                        >
                          {r.document_number}
                        </Link>
                        <div className="text-xs text-muted-foreground truncate max-w-xs">{r.title}</div>
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{r.deliveries}</TableCell>
                      <TableCell className="text-right tabular-nums">{r.opens}</TableCell>
                      <TableCell className="text-right tabular-nums">{pct(r.open_rate)}</TableCell>
                      <TableCell className="text-right tabular-nums">{r.clicks}</TableCell>
                      <TableCell className="text-right tabular-nums hidden md:table-cell">
                        {r.avg_duration_seconds != null ? `${r.avg_duration_seconds}s` : "—"}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </Card>
        </>
      )}
    </div>
  );
}

function Stat({
  label, value, sub, icon,
}: { label: string; value: string; sub?: string; icon: React.ReactNode }) {
  return (
    <Card className="p-3">
      <div className="flex items-center justify-between">
        <span className="text-xs text-muted-foreground">{label}</span>
        {icon}
      </div>
      <div className="text-2xl font-semibold tabular-nums mt-1">{value}</div>
      {sub && <div className="text-xs text-muted-foreground">{sub}</div>}
    </Card>
  );
}
