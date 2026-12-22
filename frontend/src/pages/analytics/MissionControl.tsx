import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import {
  PieChart, Pie, Cell, ResponsiveContainer, Tooltip as RTooltip,
  AreaChart, Area, XAxis, YAxis,
} from "recharts";
import { apiFetch } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import {
  Activity, TrendingUp, TrendingDown, Minus, AlertTriangle, ShieldAlert,
  Circle, RadioTower, UserCog, FileWarning, Clock, Sparkles,
} from "lucide-react";

// Innovation Feature 6 — real-time Mission Control dashboard.

const REFRESH_MS = 30_000;

type Period = "today" | "week" | "month";

interface LiveStat {
  key: string; label: string; value: number; previous: number | null;
  direction: "up" | "down" | "flat"; higher_is_better: boolean;
}
interface StageRow {
  stage_id: number; stage_name: string; color: string | null;
  lifecycle_name: string; document_count: number; overdue_count: number;
}
interface SlaHealth {
  on_time: number; at_risk: number; breached: number; total: number; on_time_pct: number;
  chart: Array<{ date: string; breached: number; created: number }>;
}
interface ReviewerRow {
  user_id: number; name: string; role_names: string[];
  open_tasks: number; overdue_tasks: number;
  status: "active" | "idle" | "offline"; last_action_at: string | null;
}
interface ActivityRow {
  id: number; event_type: string; event_data: unknown;
  actor_user_id: number | null; actor_name: string | null;
  document_id: number | null; document_title: string | null; created_at: string;
}
interface AlertRow {
  kind: "sla_breach" | "at_risk_prediction" | "overloaded_reviewer" | "expiring_asset";
  severity: "warning" | "critical";
  title: string; detail: string;
  document_id: number | null; user_id: number | null; asset_id: number | null;
}
interface MissionControlData {
  period: Period;
  generated_at: string;
  live_stats: LiveStat[];
  stage_distribution: StageRow[];
  sla_health: SlaHealth;
  reviewer_status: ReviewerRow[];
  recent_activity: ActivityRow[];
  alerts: AlertRow[];
  risk_summary: Array<{ level: string; count: number }>;
}

const EVENT_META: Record<string, { label: string; tone: string }> = {
  document_created: { label: "Created", tone: "bg-sky-500" },
  document_transitioned: { label: "Moved", tone: "bg-indigo-500" },
  document_approved: { label: "Approved", tone: "bg-emerald-500" },
  document_rejected: { label: "Sent back", tone: "bg-amber-500" },
  document_withdrawn: { label: "Withdrawn", tone: "bg-slate-500" },
  asset_uploaded: { label: "Asset", tone: "bg-violet-500" },
  claim_linked: { label: "Claim", tone: "bg-teal-500" },
  comment_added: { label: "Comment", tone: "bg-cyan-500" },
  user_logged_in: { label: "Login", tone: "bg-slate-400" },
  translation_created: { label: "Translation", tone: "bg-fuchsia-500" },
  brief_submitted: { label: "Brief", tone: "bg-lime-500" },
  esignature_applied: { label: "e-Sign", tone: "bg-emerald-600" },
  sla_breach: { label: "SLA breach", tone: "bg-red-600" },
};

const STATUS_DOT: Record<ReviewerRow["status"], string> = {
  active: "text-emerald-500 fill-emerald-500",
  idle: "text-amber-500 fill-amber-500",
  offline: "text-muted-foreground fill-muted-foreground",
};

const ALERT_ICON: Record<AlertRow["kind"], React.ReactNode> = {
  sla_breach: <Clock className="h-3.5 w-3.5" />,
  at_risk_prediction: <AlertTriangle className="h-3.5 w-3.5" />,
  overloaded_reviewer: <UserCog className="h-3.5 w-3.5" />,
  expiring_asset: <FileWarning className="h-3.5 w-3.5" />,
};

const RISK_HEX: Record<string, string> = {
  low: "#10b981", medium: "#f59e0b", high: "#f97316", critical: "#dc2626",
};

export default function MissionControlPage() {
  const navigate = useNavigate();
  const [period, setPeriod] = useState<Period>("today");
  const [eventFilter, setEventFilter] = useState<string>("all");

  const q = useQuery({
    queryKey: ["analytics", "mission-control", period],
    queryFn: () => apiFetch<MissionControlData>(`/api/analytics/mission-control?period=${period}`),
    // Live dashboard: poll rather than hold a socket open. 30s matches the
    // spec and keeps the aggregate query well inside a comfortable budget.
    refetchInterval: REFRESH_MS,
    refetchIntervalInBackground: false,
  });

  const data = q.data;

  const activity = useMemo(() => {
    const events = data?.recent_activity ?? [];
    return eventFilter === "all" ? events : events.filter((e) => e.event_type === eventFilter);
  }, [data, eventFilter]);

  const slaDonut = data ? [
    { name: "On time", value: data.sla_health.on_time, hex: "#10b981" },
    { name: "At risk", value: data.sla_health.at_risk, hex: "#f59e0b" },
    { name: "Breached", value: data.sla_health.breached, hex: "#dc2626" },
  ].filter((d) => d.value > 0) : [];

  const maxStage = Math.max(1, ...(data?.stage_distribution ?? []).map((s) => s.document_count));

  return (
    <div className="p-6 space-y-4 min-h-screen">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-2xl font-semibold flex items-center gap-2">
            <RadioTower className="h-6 w-6" /> Mission Control
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Everything in flight right now. Refreshes every 30 seconds
            {data && <> · last updated {new Date(data.generated_at).toLocaleTimeString()}</>}.
          </p>
        </div>
        <Select value={period} onValueChange={(v) => setPeriod(v as Period)}>
          <SelectTrigger className="w-[140px]"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="today">Today</SelectItem>
            <SelectItem value="week">This week</SelectItem>
            <SelectItem value="month">This month</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {q.isLoading && <Skeleton className="h-32 w-full" />}

      {data && (
        <>
          {/* 8 live-stat cards */}
          <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-8 gap-3">
            {data.live_stats.map((s) => (
              <Card key={s.key} className="p-3">
                <div className="text-xs text-muted-foreground truncate" title={s.label}>{s.label}</div>
                <div className="flex items-baseline gap-1.5 mt-1">
                  <span className="text-2xl font-semibold tabular-nums">{s.value}</span>
                  <TrendArrow stat={s} />
                </div>
                {s.previous != null && (
                  <div className="text-[10px] text-muted-foreground">was {s.previous}</div>
                )}
              </Card>
            ))}
          </div>

          <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)] gap-4">
            <div className="space-y-4 min-w-0">
              {/* Stage distribution */}
              <Card className="p-4">
                <h2 className="font-medium text-sm mb-3">Stage distribution</h2>
                {data.stage_distribution.length === 0 ? (
                  <p className="text-sm text-muted-foreground">Nothing in the workflow yet.</p>
                ) : (
                  <div className="space-y-1.5">
                    {data.stage_distribution.map((s) => (
                      <button
                        key={s.stage_id}
                        className="w-full flex items-center gap-2 group text-left"
                        title={`${s.lifecycle_name} · ${s.stage_name}`}
                        onClick={() => navigate(`/app/documents?stage_id=${s.stage_id}`)}
                      >
                        <span className="w-40 text-xs truncate group-hover:underline">{s.stage_name}</span>
                        <span className="flex-1 h-5 bg-muted/40 rounded-sm overflow-hidden relative">
                          <span
                            className="absolute inset-y-0 left-0 rounded-sm"
                            style={{
                              width: `${(s.document_count / maxStage) * 100}%`,
                              backgroundColor: s.color ?? "hsl(var(--primary))",
                            }}
                          />
                        </span>
                        <span className="w-8 text-right text-sm font-semibold tabular-nums">
                          {s.document_count}
                        </span>
                        <span className="w-16 text-right">
                          {s.overdue_count > 0 && (
                            <Badge variant="destructive" className="text-[9px]">{s.overdue_count} over</Badge>
                          )}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </Card>

              {/* SLA health */}
              <Card className="p-4">
                <h2 className="font-medium text-sm mb-3">
                  SLA health
                  <span className="ml-2 text-xs font-normal text-muted-foreground">
                    {data.sla_health.on_time_pct}% of {data.sla_health.total} in flight on time
                  </span>
                </h2>
                <div className="grid grid-cols-1 md:grid-cols-[160px_minmax(0,1fr)] gap-4">
                  <div className="h-36">
                    {slaDonut.length === 0 ? (
                      <p className="text-xs text-muted-foreground">Nothing in flight.</p>
                    ) : (
                      <ResponsiveContainer width="100%" height="100%">
                        <PieChart>
                          <Pie data={slaDonut} dataKey="value" nameKey="name" innerRadius={34} outerRadius={58} paddingAngle={2}>
                            {slaDonut.map((d) => <Cell key={d.name} fill={d.hex} />)}
                          </Pie>
                          <RTooltip />
                        </PieChart>
                      </ResponsiveContainer>
                    )}
                  </div>
                  <div className="h-36">
                    <div className="text-[11px] text-muted-foreground mb-1">SLA breaches, last 30 days</div>
                    <ResponsiveContainer width="100%" height="85%">
                      <AreaChart data={data.sla_health.chart}>
                        <XAxis dataKey="date" tick={{ fontSize: 9 }} interval={6} tickFormatter={(d: string) => d.slice(5)} />
                        <YAxis tick={{ fontSize: 9 }} width={22} allowDecimals={false} />
                        <RTooltip />
                        <Area type="monotone" dataKey="breached" stroke="#dc2626" fill="#dc2626" fillOpacity={0.2} />
                      </AreaChart>
                    </ResponsiveContainer>
                  </div>
                </div>
              </Card>

              {/* Reviewer status */}
              <Card className="p-4">
                <h2 className="font-medium text-sm mb-3">Reviewer status</h2>
                {data.reviewer_status.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No reviewers own a stage yet.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead className="text-muted-foreground">
                        <tr className="border-b">
                          <th className="text-left py-1.5 font-medium">Reviewer</th>
                          <th className="text-left py-1.5 font-medium">Roles</th>
                          <th className="text-right py-1.5 font-medium">Open</th>
                          <th className="text-right py-1.5 font-medium">Overdue</th>
                          <th className="text-right py-1.5 font-medium">Last action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.reviewer_status.map((r) => (
                          <tr
                            key={r.user_id}
                            className={cn("border-b last:border-b-0", r.overdue_tasks > 0 && "bg-red-50/60")}
                          >
                            <td className="py-1.5">
                              <span className="inline-flex items-center gap-1.5">
                                <Circle className={cn("h-2 w-2", STATUS_DOT[r.status])} />
                                {r.name}
                              </span>
                            </td>
                            <td className="py-1.5 text-muted-foreground truncate max-w-[180px]">
                              {r.role_names.join(", ") || "—"}
                            </td>
                            <td className="py-1.5 text-right tabular-nums">{r.open_tasks}</td>
                            <td className={cn("py-1.5 text-right tabular-nums", r.overdue_tasks > 0 && "text-red-700 font-semibold")}>
                              {r.overdue_tasks}
                            </td>
                            <td className="py-1.5 text-right text-muted-foreground">
                              {r.last_action_at ? new Date(r.last_action_at).toLocaleString() : "never"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>
            </div>

            {/* Right rail: alerts + live feed */}
            <div className="space-y-4 min-w-0">
              <Card className="p-4">
                <h2 className="font-medium text-sm flex items-center gap-2 mb-2">
                  <ShieldAlert className="h-4 w-4" /> Alerts
                  {data.alerts.length > 0 && (
                    <Badge variant="destructive" className="text-[10px]">{data.alerts.length}</Badge>
                  )}
                </h2>
                {data.alerts.length === 0 ? (
                  <p className="text-xs text-muted-foreground">Nothing needs attention right now.</p>
                ) : (
                  <div className="space-y-1.5 max-h-72 overflow-y-auto pr-1">
                    {data.alerts.map((a, i) => (
                      <button
                        key={`${a.kind}-${i}`}
                        className={cn(
                          "w-full text-left rounded border p-2 text-xs hover:bg-muted/50",
                          a.severity === "critical"
                            ? "border-red-300 bg-red-50/60"
                            : "border-amber-300 bg-amber-50/60",
                        )}
                        onClick={() => {
                          if (a.document_id) navigate(`/app/documents/${a.document_id}`);
                          else if (a.asset_id) navigate(`/app/dam/assets?asset_id=${a.asset_id}`);
                          else if (a.user_id) navigate(`/app/team-queue?user_id=${a.user_id}`);
                        }}
                      >
                        <span className="flex items-start gap-1.5">
                          <span className={a.severity === "critical" ? "text-red-700" : "text-amber-700"}>
                            {ALERT_ICON[a.kind]}
                          </span>
                          <span className="flex-1 min-w-0">
                            <span className="block font-medium">{a.title}</span>
                            <span className="block text-muted-foreground">{a.detail}</span>
                          </span>
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </Card>

              <Card className="p-4">
                <div className="flex items-center justify-between gap-2 mb-2">
                  <h2 className="font-medium text-sm flex items-center gap-2">
                    <Activity className="h-4 w-4" /> Live activity
                  </h2>
                  <Select value={eventFilter} onValueChange={setEventFilter}>
                    <SelectTrigger className="h-7 w-[140px] text-[11px]"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All events</SelectItem>
                      {Object.entries(EVENT_META).map(([k, m]) => (
                        <SelectItem key={k} value={k}>{m.label}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                {activity.length === 0 ? (
                  <p className="text-xs text-muted-foreground">No activity in the last 30 days.</p>
                ) : (
                  <div className="space-y-1 max-h-[26rem] overflow-y-auto pr-1">
                    {activity.map((e) => {
                      const meta = EVENT_META[e.event_type] ?? { label: e.event_type, tone: "bg-muted-foreground" };
                      return (
                        <div key={e.id} className="flex items-start gap-2 text-xs py-1 border-b last:border-b-0">
                          <span className={cn("h-1.5 w-1.5 rounded-full mt-1.5 flex-shrink-0", meta.tone)} />
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="font-medium">{meta.label}</span>
                              <span className="text-muted-foreground">{e.actor_name ?? "System"}</span>
                            </div>
                            {e.document_title && (
                              e.document_id ? (
                                <Link
                                  to={`/app/documents/${e.document_id}`}
                                  className="text-muted-foreground hover:underline truncate block"
                                  title={e.document_title}
                                >
                                  {e.document_title}
                                </Link>
                              ) : (
                                <span className="text-muted-foreground truncate block">{e.document_title}</span>
                              )
                            )}
                          </div>
                          <span className="text-[10px] text-muted-foreground flex-shrink-0">
                            {new Date(e.created_at).toLocaleTimeString()}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
                <Button
                  variant="ghost" size="sm" className="mt-2 h-7 text-[11px] w-full"
                  onClick={() => navigate("/app/analytics/velocity")}
                >
                  Open Content Velocity
                </Button>
              </Card>

              <Card className="p-4">
                <h2 className="font-medium text-sm mb-2">Compliance risk spread</h2>
                <div className="space-y-1">
                  {data.risk_summary.map((r) => (
                    <div key={r.level} className="flex items-center gap-2 text-xs">
                      <span className="h-2 w-2 rounded-full" style={{ backgroundColor: RISK_HEX[r.level] }} />
                      <span className="capitalize flex-1">{r.level}</span>
                      <span className="tabular-nums font-medium">{r.count}</span>
                    </div>
                  ))}
                </div>
              </Card>

              <AiContentCard />
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function TrendArrow({ stat }: { stat: LiveStat }) {
  if (stat.previous == null || stat.direction === "flat") {
    return <Minus className="h-3.5 w-3.5 text-muted-foreground" />;
  }
  // The arrow shows DIRECTION; the colour shows whether that direction is good
  // for this particular metric (more approvals good, more send-backs bad).
  const good = stat.direction === "up" ? stat.higher_is_better : !stat.higher_is_better;
  const cls = good ? "text-emerald-600" : "text-red-600";
  return stat.direction === "up"
    ? <TrendingUp className={cn("h-3.5 w-3.5", cls)} />
    : <TrendingDown className={cn("h-3.5 w-3.5", cls)} />;
}

/**
 * F14 — AI content provenance, on Mission Control because this is the page an
 * MLR lead opens to see the state of the library as a whole.
 *
 * "Approvals signed on AI content" is the number that matters and is not the
 * same as "AI documents approved": it counts APPROVAL ACTS, read from the
 * append-only, hash-chained document_transitions table, so it cannot be changed
 * afterwards by editing a document's provenance flag.
 */
function AiContentCard() {
  const q = useQuery({
    queryKey: ["analytics", "ai-generated"],
    queryFn: () => apiFetch<{
      total_documents: number;
      ai_generated_count: number;
      ai_generated_approved_count: number;
      approvals_on_ai_content: number;
      by_surface: { surface: string; count: number }[];
    }>("/api/analytics/ai-generated"),
  });

  if (!q.data) return null;
  const d = q.data;
  const pct = d.total_documents > 0
    ? Math.round((d.ai_generated_count / d.total_documents) * 100)
    : 0;

  return (
    <Card className="p-4">
      <h2 className="font-medium text-sm mb-2 flex items-center gap-1.5">
        <Sparkles className="h-3.5 w-3.5 text-violet-600" /> AI Content
      </h2>
      {d.ai_generated_count === 0 ? (
        <p className="text-xs text-muted-foreground">
          No documents in this library were AI-generated.
        </p>
      ) : (
        <>
          <div className="space-y-1 text-xs">
            <div className="flex items-center gap-2">
              <span className="flex-1">AI-generated documents</span>
              <span className="tabular-nums font-medium">
                {d.ai_generated_count} <span className="text-muted-foreground">({pct}%)</span>
              </span>
            </div>
            <div className="flex items-center gap-2">
              <span className="flex-1">…currently approved</span>
              <span className="tabular-nums font-medium">{d.ai_generated_approved_count}</span>
            </div>
            <div className="flex items-center gap-2">
              <span className="flex-1">Approvals signed on AI content</span>
              <span className="tabular-nums font-medium">{d.approvals_on_ai_content}</span>
            </div>
          </div>
          {d.by_surface.length > 0 && (
            <div className="mt-2 border-t pt-2 space-y-0.5">
              {d.by_surface.map((s) => (
                <div key={s.surface} className="flex items-center gap-2 text-[11px] text-muted-foreground">
                  <span className="flex-1 capitalize">{s.surface.replace(/_/g, " ")}</span>
                  <span className="tabular-nums">{s.count}</span>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </Card>
  );
}
