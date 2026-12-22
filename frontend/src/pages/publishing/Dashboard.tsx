import { useState } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Send, AlertTriangle, Clock, CheckCircle2, XCircle, CalendarDays,
} from "lucide-react";
import {
  CalendarGrid, CalendarLegend, MonthNav, monthBounds,
  type CalendarRow,
} from "@/components/publishing/PublicationCalendar";

interface Summary {
  total_published: number;
  active: number;
  scheduled: number;
  expired: number;
  recalled: number;
  failed: number;
  published_this_week: number;
  published_this_month: number;
  documents_live: number;
  channels_live: number;
}

interface ChannelRow {
  channel_id: number; channel_code: string; channel_name: string;
  channel_type: string; total: number; active: number; recalled: number; expired: number;
}
interface CountryRow { country_code: string; total: number; active: number }
interface PendingRow {
  document_id: number; document_number: string; title: string;
  brand_name: string | null; content_type: string | null;
  approved_at: string | null; approval_code: string | null;
  expires_at: string | null; days_since_approval: number | null;
  is_crm_email?: boolean;
}
interface ExpiringRow {
  publication_id: number; document_id: number; document_number: string;
  title: string; channel_name: string; expires_at: string; days_remaining: number;
}
interface RecentRow {
  publication_id: number; document_id: number; document_number: string;
  title: string; channel_name: string; status: string;
  published_at: string | null; published_by_name: string | null;
}
interface RecallRow {
  publication_id: number; document_id: number; document_number: string;
  title: string; channel_name: string; recall_reason: string | null;
  recalled_at: string | null; recalled_by_name: string | null;
}
interface DashboardData {
  summary: Summary;
  by_channel: ChannelRow[];
  by_country: CountryRow[];
  pending_queue: PendingRow[];
  expiring_soon: ExpiringRow[];
  recent_publications: RecentRow[];
  recent_recalls: RecallRow[];
  calendar: CalendarRow[];
}

function fmtDate(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleDateString();
}

/**
 * The publishing dashboard.
 *
 * Deliberately leads with the PENDING QUEUE alongside the live counts, because
 * the number this page exists to move is "approved material nobody published" —
 * a full MLR cycle that reached nobody is the most expensive thing an
 * organisation running this system can do.
 */
export default function PublishingDashboard() {
  const today = new Date();
  const [cursor, setCursor] = useState({
    year: today.getUTCFullYear(), month: today.getUTCMonth(),
  });
  const bounds = monthBounds(cursor.year, cursor.month);

  const q = useQuery({
    queryKey: ["analytics", "publishing", bounds.start],
    queryFn: () => apiFetch<DashboardData>(
      `/api/analytics/publishing?month_start=${encodeURIComponent(bounds.start)}`
      + `&month_end=${encodeURIComponent(bounds.end)}`,
    ),
  });

  const maxChannel = Math.max(1, ...(q.data?.by_channel ?? []).map((c) => c.total));

  const d = q.data;

  return (
    <div className="p-8 space-y-8">
      <div>
        <h1 className="text-xl font-semibold flex items-center gap-2">
          <Send className="h-5 w-5" /> Publishing
        </h1>
        <p className="text-sm text-muted-foreground mt-1">
          What is in market, what is waiting to go out, and what is about to fall out of it.
        </p>
      </div>

      {q.isLoading && <Card className="p-4 text-sm text-muted-foreground">Loading…</Card>}
      {q.isError && (
        <Card className="p-4 text-sm text-destructive">
          Could not load the dashboard: {(q.error as Error).message}
        </Card>
      )}

      {d && (
        <>
          {/* Summary cards. "Live material" and "live publications" are shown
              as separate numbers on purpose — one document on three channels is
              one piece of material and three publications, and collapsing them
              inflates the page. */}
          <div className="grid gap-3 grid-cols-2 lg:grid-cols-4 xl:grid-cols-6">
            <SummaryCard
              label="Live material"
              value={d.summary.documents_live}
              sub={`${d.summary.active} publication${d.summary.active === 1 ? "" : "s"} on ${d.summary.channels_live} channel${d.summary.channels_live === 1 ? "" : "s"}`}
              icon={<CheckCircle2 className="h-4 w-4 text-emerald-600" />}
            />
            <SummaryCard
              label="Ready to publish"
              value={d.pending_queue.length}
              sub="approved, not in market"
              icon={<Clock className="h-4 w-4 text-sky-600" />}
            />
            <SummaryCard
              label="Scheduled"
              value={d.summary.scheduled}
              sub="awaiting their date"
              icon={<CalendarDays className="h-4 w-4 text-sky-600" />}
            />
            <SummaryCard
              label="Expiring soon"
              value={d.expiring_soon.length}
              sub="within 30 days"
              icon={<AlertTriangle className="h-4 w-4 text-amber-600" />}
            />
            <SummaryCard
              label="Recalled"
              value={d.summary.recalled}
              sub="withdrawn from market"
              icon={<XCircle className="h-4 w-4 text-destructive" />}
            />
            <SummaryCard
              label="Published this week"
              value={d.summary.published_this_week}
              sub={`${d.summary.published_this_month} in 30 days`}
              icon={<Send className="h-4 w-4 text-muted-foreground" />}
            />
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            {/* Channel distribution */}
            <Card className="p-4">
              <h2 className="text-sm font-semibold mb-3">Publications by channel</h2>
              <div className="space-y-2">
                {d.by_channel.map((c) => (
                  <div key={c.channel_id} className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <span>{c.channel_name}</span>
                      <span className="tabular-nums text-muted-foreground">
                        {c.active} live{c.total !== c.active && ` / ${c.total} total`}
                      </span>
                    </div>
                    <div className="h-2 rounded bg-muted overflow-hidden">
                      <div
                        className="h-full bg-primary"
                        style={{ width: `${(c.total / maxChannel) * 100}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>
              {d.by_country.length > 0 && (
                <>
                  <h3 className="text-xs font-semibold mt-4 mb-2 text-muted-foreground">
                    By market
                  </h3>
                  <div className="flex flex-wrap gap-1.5">
                    {d.by_country.map((c) => (
                      <Badge key={c.country_code} variant="secondary" className="text-[10px]">
                        {c.country_code}: {c.active}
                      </Badge>
                    ))}
                  </div>
                </>
              )}
            </Card>

            {/* Recent activity */}
            <Card className="p-4">
              <h2 className="text-sm font-semibold mb-3">Recent activity</h2>
              {d.recent_publications.length === 0 && (
                <p className="text-sm text-muted-foreground">Nothing published yet.</p>
              )}
              <div className="divide-y">
                {d.recent_publications.map((p) => (
                  <div key={p.publication_id} className="py-2 flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <Link
                        to={`/app/documents/${p.document_id}?tab=publications`}
                        className="text-sm font-medium hover:underline"
                      >
                        {p.document_number}
                      </Link>
                      <div className="text-xs text-muted-foreground truncate">
                        {p.channel_name} · {p.published_by_name ?? "—"}
                      </div>
                    </div>
                    <div className="text-xs text-muted-foreground flex-shrink-0 text-right">
                      <Badge variant="outline" className="text-[10px]">{p.status}</Badge>
                      <div>{fmtDate(p.published_at)}</div>
                    </div>
                  </div>
                ))}
              </div>
              {d.recent_recalls.length > 0 && (
                <>
                  <h3 className="text-xs font-semibold mt-4 mb-2 text-destructive">Recent recalls</h3>
                  <div className="divide-y">
                    {d.recent_recalls.map((r) => (
                      <div key={r.publication_id} className="py-2">
                        <Link
                          to={`/app/documents/${r.document_id}?tab=publications`}
                          className="text-sm font-medium hover:underline"
                        >
                          {r.document_number}
                        </Link>
                        <div className="text-xs text-muted-foreground">
                          {r.channel_name} · {fmtDate(r.recalled_at)} · {r.recalled_by_name ?? "—"}
                        </div>
                        {r.recall_reason && (
                          <div className="text-xs text-muted-foreground mt-0.5">{r.recall_reason}</div>
                        )}
                      </div>
                    ))}
                  </div>
                </>
              )}
            </Card>
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            {/* Pending queue */}
            <Card className="p-4">
              <h2 className="text-sm font-semibold mb-1">Ready to publish</h2>
              <p className="text-xs text-muted-foreground mb-3">
                Approved material with nothing live and nothing booked. Every row here is a full
                MLR cycle that has not reached anybody yet.
              </p>
              {d.pending_queue.length === 0 && (
                <p className="text-sm text-muted-foreground">
                  Nothing waiting — every approved document is in market or scheduled.
                </p>
              )}
              <div className="divide-y">
                {d.pending_queue.slice(0, 12).map((p) => (
                  <div key={p.document_id} className="py-2 flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <Link
                        to={`/app/documents/${p.document_id}`}
                        className="text-sm font-medium hover:underline"
                      >
                        {p.document_number}
                      </Link>
                      <div className="text-xs text-muted-foreground truncate">{p.title}</div>
                      <div className="text-xs text-muted-foreground">
                        {[p.brand_name, p.content_type].filter(Boolean).join(" · ")}
                      </div>
                    </div>
                    <div className="text-xs text-muted-foreground flex-shrink-0 text-right">
                      {p.days_since_approval != null && (
                        <div>{p.days_since_approval}d since approval</div>
                      )}
                      <Button variant="outline" size="sm" className="mt-1" asChild>
                        {/* An Approved Email goes to the CRM: straight to its publish checklist in CRM Publishing. */}
                        <Link
                          to={p.is_crm_email
                            ? `/app/publishing/queue?tab=email&documentId=${p.document_id}&publish=1`
                            : `/app/documents/${p.document_id}`}
                          data-testid={`button-publish-pending-${p.document_id}`}
                        >
                          {p.is_crm_email ? "Publish to CRM" : "Publish"}
                        </Link>
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            </Card>

            {/* Expiring */}
            <Card className="p-4">
              <h2 className="text-sm font-semibold mb-1">Expiring within 30 days</h2>
              <p className="text-xs text-muted-foreground mb-3">
                These are unpublished automatically on their expiry date.
              </p>
              {d.expiring_soon.length === 0 && (
                <p className="text-sm text-muted-foreground">Nothing expires in the next 30 days.</p>
              )}
              <div className="divide-y">
                {d.expiring_soon.slice(0, 12).map((e) => (
                  <div key={e.publication_id} className="py-2 flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <Link
                        to={`/app/documents/${e.document_id}?tab=publications`}
                        className="text-sm font-medium hover:underline"
                      >
                        {e.document_number}
                      </Link>
                      <div className="text-xs text-muted-foreground truncate">{e.channel_name}</div>
                    </div>
                    <div className="text-xs flex-shrink-0 text-right">
                      <Badge
                        variant="outline"
                        className={e.days_remaining <= 7 ? "text-[10px] border-destructive text-destructive" : "text-[10px]"}
                      >
                        {e.days_remaining}d
                      </Badge>
                      <div className="text-muted-foreground">{fmtDate(e.expires_at)}</div>
                    </div>
                  </div>
                ))}
              </div>
            </Card>
          </div>

          {/* Calendar */}
          <Card className="p-4">
            <div className="flex items-center justify-between mb-3">
              <h2 className="text-sm font-semibold flex items-center gap-1.5">
                <CalendarDays className="h-4 w-4" /> Publication calendar
              </h2>
              <MonthNav year={cursor.year} month={cursor.month} onChange={setCursor} />
            </div>

            <div className="mb-3"><CalendarLegend /></div>

            <CalendarGrid year={cursor.year} month={cursor.month} events={d.calendar} />
          </Card>
        </>
      )}
    </div>
  );
}

function SummaryCard({
  label, value, sub, icon,
}: { label: string; value: number; sub: string; icon: React.ReactNode }) {
  return (
    <Card className="p-3">
      <div className="flex items-center justify-between">
        <span className="text-xs text-muted-foreground">{label}</span>
        {icon}
      </div>
      <div className="text-2xl font-semibold tabular-nums mt-1">{value}</div>
      <div className="text-xs text-muted-foreground">{sub}</div>
    </Card>
  );
}
