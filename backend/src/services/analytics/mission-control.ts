/**
 * Mission Control — Innovation Feature 6.
 *
 * One aggregate read for the live operations dashboard: what is in flight right
 * now, where it is sitting, whether it is on time, who is working, what just
 * happened, and what needs someone's attention.
 *
 * Everything here is READ-ONLY and computed live. The dashboard polls it every
 * 30 seconds, so each section is a small, separately-indexed query rather than
 * one large join — the same shape routes/insights.ts already uses, and for the
 * same reason (the tenantDb LEFT JOIN pitfall, see replit.md).
 */

import type { TenantDb } from "../../db/pg/tenantDb.js";
import { listActivity, type ActivityRow } from "./activity-logger.js";
import { getSlaForecast, type SlaRiskLevel } from "./sla-predictor.js";
import { riskLevel, type RiskLevel } from "./risk-scorer.js";
import { effectiveSlaDays } from "../taskPriority.js";
import { computeWorkingDaysRemaining } from "../expiry.js";
import { parseStamp } from "./velocity-engine.js";

export type Period = "today" | "week" | "month";

const PERIOD_DAYS: Record<Period, number> = { today: 1, week: 7, month: 30 };

export function isPeriod(v: unknown): v is Period {
  return v === "today" || v === "week" || v === "month";
}

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

export interface LiveStat {
  key: string;
  label: string;
  value: number;
  /** Same metric over the immediately preceding window, for the trend arrow. */
  previous: number | null;
  /** up | down | flat — direction of change, NOT whether that is good news. */
  direction: "up" | "down" | "flat";
  /** True when "up" is the desirable direction for this metric. */
  higher_is_better: boolean;
}

export interface StageDistributionRow {
  stage_id: number;
  stage_name: string;
  color: string | null;
  lifecycle_name: string;
  document_count: number;
  overdue_count: number;
}

export interface SlaHealth {
  on_time: number;
  at_risk: number;
  breached: number;
  total: number;
  on_time_pct: number;
  /** One point per day for the last 30 days: documents breaching SLA that day. */
  chart: Array<{ date: string; breached: number; created: number }>;
}

export interface ReviewerStatusRow {
  user_id: number;
  name: string;
  role_names: string[];
  open_tasks: number;
  overdue_tasks: number;
  /** active = acted in the last 2h, idle = last 24h, offline = beyond that. */
  status: "active" | "idle" | "offline";
  last_action_at: string | null;
}

export interface AlertRow {
  kind: "sla_breach" | "at_risk_prediction" | "overloaded_reviewer" | "expiring_asset";
  severity: "warning" | "critical";
  title: string;
  detail: string;
  document_id: number | null;
  user_id: number | null;
  asset_id: number | null;
}

export interface MissionControl {
  period: Period;
  generated_at: string;
  live_stats: LiveStat[];
  stage_distribution: StageDistributionRow[];
  sla_health: SlaHealth;
  reviewer_status: ReviewerStatusRow[];
  recent_activity: ActivityRow[];
  alerts: AlertRow[];
  risk_summary: Array<{ level: RiskLevel; count: number }>;
}

// ---------------------------------------------------------------------------
// The aggregate
// ---------------------------------------------------------------------------

export async function getMissionControl(
  tdb: TenantDb,
  period: Period = "today",
  now: Date = new Date(),
): Promise<MissionControl> {
  const days = PERIOD_DAYS[period];
  const [liveStats, stageDistribution, slaHealth, reviewerStatus, activity, riskSummary] =
    await Promise.all([
      buildLiveStats(tdb, days),
      buildStageDistribution(tdb, now),
      buildSlaHealth(tdb, now),
      buildReviewerStatus(tdb, now),
      listActivity(tdb, { limit: 50 }),
      buildRiskSummary(tdb),
    ]);

  const alerts = await buildAlerts(tdb, reviewerStatus, now);

  return {
    period,
    generated_at: now.toISOString(),
    live_stats: liveStats,
    stage_distribution: stageDistribution,
    sla_health: slaHealth,
    reviewer_status: reviewerStatus,
    recent_activity: activity.events,
    alerts,
    risk_summary: riskSummary,
  };
}

// --- Live stats -------------------------------------------------------------

async function buildLiveStats(tdb: TenantDb, days: number): Promise<LiveStat[]> {
  // `documents.created_at` is TEXT in this schema, so windows are compared with
  // an explicit CAST rather than a native timestamp comparison.
  const createdNow = await countDocsCreated(tdb, days, 0);
  const createdPrev = await countDocsCreated(tdb, days, days);

  const approvedNow = await countActivity(tdb, "document_approved", days, 0);
  const approvedPrev = await countActivity(tdb, "document_approved", days, days);
  const rejectedNow = await countActivity(tdb, "document_rejected", days, 0);
  const rejectedPrev = await countActivity(tdb, "document_rejected", days, days);
  const uploadsNow = await countActivity(tdb, "asset_uploaded", days, 0);
  const uploadsPrev = await countActivity(tdb, "asset_uploaded", days, days);
  const commentsNow = await countActivity(tdb, "comment_added", days, 0);
  const commentsPrev = await countActivity(tdb, "comment_added", days, days);
  const signaturesNow = await countActivity(tdb, "esignature_applied", days, 0);
  const signaturesPrev = await countActivity(tdb, "esignature_applied", days, days);

  const inFlight = Number((await tdb.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM documents d
       JOIN stages s ON s.id = d.current_stage_id
      WHERE d.is_disabled = 0 AND s.issues_approval_code = 0`,
  ))?.n ?? 0);

  const activeUsers = Number((await tdb.get<{ n: number }>(
    `SELECT COUNT(DISTINCT actor_user_id) AS n FROM activity_feed
      WHERE actor_user_id IS NOT NULL AND created_at >= now() - CAST(? AS interval)`,
    [`${days} days`],
  ))?.n ?? 0);

  const stat = (
    key: string, label: string, value: number, previous: number | null, higherIsBetter: boolean,
  ): LiveStat => ({
    key, label, value, previous,
    direction: previous == null || value === previous ? "flat" : value > previous ? "up" : "down",
    higher_is_better: higherIsBetter,
  });

  return [
    stat("in_flight", "In flight", inFlight, null, false),
    stat("created", "Created", createdNow, createdPrev, true),
    stat("approved", "Approved", approvedNow, approvedPrev, true),
    stat("rejected", "Sent back", rejectedNow, rejectedPrev, false),
    stat("assets_uploaded", "Assets uploaded", uploadsNow, uploadsPrev, true),
    stat("comments", "Comments", commentsNow, commentsPrev, true),
    stat("esignatures", "e-Signatures", signaturesNow, signaturesPrev, true),
    stat("active_users", "Active users", activeUsers, null, true),
  ];
}

async function countDocsCreated(tdb: TenantDb, days: number, offsetDays: number): Promise<number> {
  const row = await tdb.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM documents
      WHERE is_disabled = 0
        AND CAST(created_at AS timestamp) >= (now() at time zone 'utc') - CAST(? AS interval)
        AND CAST(created_at AS timestamp) <  (now() at time zone 'utc') - CAST(? AS interval)`,
    [`${days + offsetDays} days`, `${offsetDays} days`],
  );
  return Number(row?.n ?? 0);
}

async function countActivity(
  tdb: TenantDb, eventType: string, days: number, offsetDays: number,
): Promise<number> {
  const row = await tdb.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM activity_feed
      WHERE event_type = ?
        AND created_at >= now() - CAST(? AS interval)
        AND created_at <  now() - CAST(? AS interval)`,
    [eventType, `${days + offsetDays} days`, `${offsetDays} days`],
  );
  return Number(row?.n ?? 0);
}

// --- Stage distribution -----------------------------------------------------

async function buildStageDistribution(tdb: TenantDb, now: Date): Promise<StageDistributionRow[]> {
  const rows = await tdb.all<{
    stage_id: number; stage_name: string; color: string | null; lifecycle_name: string;
    document_count: number;
  }>(
    `SELECT s.id AS stage_id, s.name AS stage_name, s.color,
            (SELECT l.name FROM lifecycles l WHERE l.id = s.lifecycle_id) AS lifecycle_name,
            COUNT(d.id) AS document_count
       FROM stages s
       JOIN documents d ON d.current_stage_id = s.id AND d.is_disabled = 0
      GROUP BY s.id, s.name, s.color, s.lifecycle_id, s.order_index
      ORDER BY s.lifecycle_id, s.order_index`,
  );

  const overdue = await overdueByStage(tdb, now);
  return rows.map((r) => ({
    ...r,
    document_count: Number(r.document_count),
    overdue_count: overdue.get(r.stage_id) ?? 0,
  }));
}

interface OverdueDoc {
  id: number;
  document_number: string;
  title: string;
  current_stage_id: number;
  stage_name: string;
  entered_at: string | null;
  sla_days: number | null;
  sla_urgent_multiplier: number | null;
  sla_high_multiplier: number | null;
  priority: string | null;
  assigned_user_id: number | null;
  overdue_days: number;
}

/**
 * Documents past their priority-adjusted stage SLA right now.
 *
 * Stage entry is the latest transition INTO the current stage, EXCLUDING
 * parallel-review sub-decisions (`parallel_assignment_id IS NOT NULL`) — those
 * are not stage moves and would reset the clock every time one reviewer of a
 * multi-reviewer gate signs off, hiding genuinely overdue work. This is the
 * same exclusion expiry.ts's SLA breach notifier already applies.
 */
async function loadOverdue(tdb: TenantDb, now: Date): Promise<OverdueDoc[]> {
  const rows = await tdb.all<Omit<OverdueDoc, "overdue_days">>(
    `SELECT d.id, d.document_number, d.title, d.current_stage_id,
            s.name AS stage_name, s.sla_days, s.sla_urgent_multiplier, s.sla_high_multiplier,
            d.priority, d.assigned_user_id,
            (SELECT MAX(dt.performed_at) FROM document_transitions dt
              WHERE dt.document_id = d.id AND dt.to_stage_id = d.current_stage_id
                AND dt.parallel_assignment_id IS NULL) AS entered_at
       FROM documents d
       JOIN stages s ON s.id = d.current_stage_id
      WHERE d.is_disabled = 0 AND s.issues_approval_code = 0 AND s.sla_days IS NOT NULL`,
  );

  const out: OverdueDoc[] = [];
  const noHolidays = new Set<string>();
  for (const r of rows) {
    const sla = effectiveSlaDays(
      { sla_days: r.sla_days, sla_urgent_multiplier: r.sla_urgent_multiplier, sla_high_multiplier: r.sla_high_multiplier },
      r.priority,
    );
    if (sla == null) continue;
    const entered = parseStamp(r.entered_at);
    if (!entered) continue;
    const elapsed = computeWorkingDaysRemaining(entered, now, noHolidays);
    if (elapsed > sla) out.push({ ...r, overdue_days: elapsed - sla });
  }
  return out.sort((a, b) => b.overdue_days - a.overdue_days);
}

async function overdueByStage(tdb: TenantDb, now: Date): Promise<Map<number, number>> {
  const map = new Map<number, number>();
  for (const d of await loadOverdue(tdb, now)) {
    map.set(d.current_stage_id, (map.get(d.current_stage_id) ?? 0) + 1);
  }
  return map;
}

// --- SLA health -------------------------------------------------------------

async function buildSlaHealth(tdb: TenantDb, now: Date): Promise<SlaHealth> {
  const total = Number((await tdb.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM documents d
       JOIN stages s ON s.id = d.current_stage_id
      WHERE d.is_disabled = 0 AND s.issues_approval_code = 0`,
  ))?.n ?? 0);

  const overdue = await loadOverdue(tdb, now);
  const breached = overdue.length;

  // "At risk" is the forecast's own judgement (Feature 3) for documents that
  // have not yet breached — reusing the model rather than inventing a second,
  // inconsistent notion of risk on the same dashboard.
  let atRisk = 0;
  try {
    const forecast = await getSlaForecast(tdb);
    const breachedIds = new Set(overdue.map((d) => d.id));
    atRisk = forecast.predictions.filter(
      (p) => !breachedIds.has(p.document_id) && riskIsElevated(p.risk_level),
    ).length;
  } catch { /* the forecast is optional decoration on this panel */ }

  const onTime = Math.max(0, total - breached - atRisk);

  // 30-day chart, built from the feed (which is exactly 30 days deep).
  const chartRows = await tdb.all<{ day: string; breached: number; created: number }>(
    `SELECT TO_CHAR(created_at, 'YYYY-MM-DD') AS day,
            SUM(CASE WHEN event_type = 'sla_breach' THEN 1 ELSE 0 END) AS breached,
            SUM(CASE WHEN event_type = 'document_created' THEN 1 ELSE 0 END) AS created
       FROM activity_feed
      WHERE created_at >= now() - CAST('30 days' AS interval)
      GROUP BY TO_CHAR(created_at, 'YYYY-MM-DD')
      ORDER BY 1`,
  );
  const byDay = new Map(chartRows.map((r) => [r.day, r]));
  const chart: SlaHealth["chart"] = [];
  for (let i = 29; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 86400000);
    const key = d.toISOString().slice(0, 10);
    const row = byDay.get(key);
    chart.push({
      date: key,
      breached: Number(row?.breached ?? 0),
      created: Number(row?.created ?? 0),
    });
  }

  return {
    on_time: onTime,
    at_risk: atRisk,
    breached,
    total,
    on_time_pct: total === 0 ? 100 : Math.round((onTime / total) * 100),
    chart,
  };
}

function riskIsElevated(level: SlaRiskLevel): boolean {
  return level === "at_risk" || level === "likely_miss" || level === "will_miss";
}

// --- Reviewer status --------------------------------------------------------

/** Acted within 2 hours = active; within 24 hours = idle; beyond = offline. */
const ACTIVE_HOURS = 2;
const IDLE_HOURS = 24;

async function buildReviewerStatus(tdb: TenantDb, now: Date): Promise<ReviewerStatusRow[]> {
  // Only users who actually own work: holders of a role that owns a stage, or
  // who currently have a document assigned to them. Listing every user would
  // make the panel unreadable in a large tenant.
  const users = await tdb.all<{ id: number; name: string }>(
    `SELECT DISTINCT u.id, COALESCE(u.name, u.email) AS name
       FROM users u
      WHERE u.status = 'active'
        AND (
          EXISTS (
            SELECT 1 FROM user_roles ur
             JOIN stages s ON s.owner_role_id = ur.role_id
            WHERE ur.user_id = u.id
          )
          OR EXISTS (SELECT 1 FROM documents d WHERE d.assigned_user_id = u.id AND d.is_disabled = 0)
        )
      ORDER BY 2`,
  );
  if (users.length === 0) return [];

  const overdue = await loadOverdue(tdb, now);
  const overdueByUser = new Map<number, number>();
  for (const d of overdue) {
    if (d.assigned_user_id == null) continue;
    overdueByUser.set(d.assigned_user_id, (overdueByUser.get(d.assigned_user_id) ?? 0) + 1);
  }

  const openRows = await tdb.all<{ assigned_user_id: number; n: number }>(
    `SELECT d.assigned_user_id, COUNT(*) AS n
       FROM documents d JOIN stages s ON s.id = d.current_stage_id
      WHERE d.is_disabled = 0 AND s.issues_approval_code = 0 AND d.assigned_user_id IS NOT NULL
      GROUP BY d.assigned_user_id`,
  );
  const openByUser = new Map(openRows.map((r) => [r.assigned_user_id, Number(r.n)]));

  const lastRows = await tdb.all<{ actor_user_id: number; last_at: string }>(
    `SELECT actor_user_id, MAX(created_at) AS last_at FROM activity_feed
      WHERE actor_user_id IS NOT NULL GROUP BY actor_user_id`,
  );
  const lastByUser = new Map(lastRows.map((r) => [r.actor_user_id, r.last_at]));

  const roleRows = await tdb.all<{ user_id: number; name: string }>(
    "SELECT ur.user_id, r.name FROM user_roles ur JOIN roles r ON r.id = ur.role_id",
  );
  const rolesByUser = new Map<number, string[]>();
  for (const r of roleRows) {
    const list = rolesByUser.get(r.user_id);
    if (list) list.push(r.name); else rolesByUser.set(r.user_id, [r.name]);
  }

  return users.map((u): ReviewerStatusRow => {
    const lastRaw = lastByUser.get(u.id) ?? null;
    const last = lastRaw ? new Date(lastRaw) : null;
    const hoursAgo = last ? (now.getTime() - last.getTime()) / 3_600_000 : Number.POSITIVE_INFINITY;
    return {
      user_id: u.id,
      name: u.name,
      role_names: rolesByUser.get(u.id) ?? [],
      open_tasks: openByUser.get(u.id) ?? 0,
      overdue_tasks: overdueByUser.get(u.id) ?? 0,
      status: hoursAgo <= ACTIVE_HOURS ? "active" : hoursAgo <= IDLE_HOURS ? "idle" : "offline",
      last_action_at: lastRaw,
    };
  }).sort((a, b) => b.overdue_tasks - a.overdue_tasks || b.open_tasks - a.open_tasks);
}

// --- Alerts -----------------------------------------------------------------

/** A reviewer holding more than this many open documents is flagged. */
const OVERLOAD_THRESHOLD = 10;
/** Assets expiring inside this many days are flagged. */
const ASSET_EXPIRY_WARNING_DAYS = 30;
const MAX_ALERTS_PER_KIND = 10;

async function buildAlerts(
  tdb: TenantDb,
  reviewers: ReviewerStatusRow[],
  now: Date,
): Promise<AlertRow[]> {
  const alerts: AlertRow[] = [];

  for (const d of (await loadOverdue(tdb, now)).slice(0, MAX_ALERTS_PER_KIND)) {
    alerts.push({
      kind: "sla_breach",
      severity: d.overdue_days >= 3 ? "critical" : "warning",
      title: `${d.document_number} is ${d.overdue_days} working day${d.overdue_days === 1 ? "" : "s"} over SLA`,
      detail: `Sitting in ${d.stage_name}. ${d.title}`,
      document_id: d.id,
      user_id: d.assigned_user_id,
      asset_id: null,
    });
  }

  try {
    const forecast = await getSlaForecast(tdb);
    const atRisk = forecast.predictions
      .filter((p) => p.risk_level === "will_miss" || p.risk_level === "likely_miss")
      .slice(0, MAX_ALERTS_PER_KIND);
    for (const p of atRisk) {
      alerts.push({
        kind: "at_risk_prediction",
        severity: p.risk_level === "will_miss" ? "critical" : "warning",
        title: `${p.document_number} is forecast to miss its deadline`,
        detail: `Predicted ${p.predicted_completion_date ?? "unknown"} against a deadline of ${p.sla_deadline ?? "unknown"}.`,
        document_id: p.document_id,
        user_id: p.assigned_user_id,
        asset_id: null,
      });
    }
  } catch { /* forecast is optional */ }

  for (const r of reviewers.filter((x) => x.open_tasks > OVERLOAD_THRESHOLD).slice(0, MAX_ALERTS_PER_KIND)) {
    alerts.push({
      kind: "overloaded_reviewer",
      severity: r.overdue_tasks > 0 ? "critical" : "warning",
      title: `${r.name} is holding ${r.open_tasks} open documents`,
      detail: r.overdue_tasks > 0
        ? `${r.overdue_tasks} of them are already over SLA.`
        : "None overdue yet, but the queue is deep enough to become a bottleneck.",
      document_id: null,
      user_id: r.user_id,
      asset_id: null,
    });
  }

  const expiring = await tdb.all<{ id: number; file_name: string; expiry_date: string }>(
    `SELECT id, file_name, TO_CHAR(expiry_date, 'YYYY-MM-DD') AS expiry_date
       FROM assets
      WHERE deleted_at IS NULL
        AND expiry_date IS NOT NULL
        AND expiry_date <= CURRENT_DATE + CAST(? AS interval)
        AND expiry_date >= CURRENT_DATE
      ORDER BY expiry_date
      LIMIT ${MAX_ALERTS_PER_KIND}`,
    [`${ASSET_EXPIRY_WARNING_DAYS} days`],
  );
  for (const a of expiring) {
    alerts.push({
      kind: "expiring_asset",
      severity: "warning",
      title: `${a.file_name} expires ${a.expiry_date}`,
      detail: "Rights or approval lapse on this date — renew or withdraw it.",
      document_id: null,
      user_id: null,
      asset_id: a.id,
    });
  }

  // Critical first, so the panel's first screen is the part that matters.
  return alerts.sort((a, b) =>
    (a.severity === b.severity ? 0 : a.severity === "critical" ? -1 : 1));
}

// --- Risk summary -----------------------------------------------------------

async function buildRiskSummary(tdb: TenantDb): Promise<Array<{ level: RiskLevel; count: number }>> {
  const rows = await tdb.all<{ score: number; n: number }>(
    `SELECT compliance_risk_score AS score, COUNT(*) AS n
       FROM documents
      WHERE is_disabled = 0 AND compliance_risk_score IS NOT NULL
      GROUP BY compliance_risk_score`,
  );
  const counts = new Map<RiskLevel, number>([["low", 0], ["medium", 0], ["high", 0], ["critical", 0]]);
  for (const r of rows) {
    const level = riskLevel(Number(r.score));
    if (level) counts.set(level, (counts.get(level) ?? 0) + Number(r.n));
  }
  return [...counts.entries()].map(([level, count]) => ({ level, count }));
}
