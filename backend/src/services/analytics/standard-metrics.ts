/**
 * Standard Metrics Enhancement — Roadmap #70.
 *
 * "Reviewer workload, content reuse rate, period comparison, benchmarking."
 *
 * Three of the four live here. CONTENT REUSE RATE IS NOT ONE OF THEM: it
 * already shipped with the Smart Content Reuse feature as
 * services/analytics/content-reuse-engine.ts's getReuseRate, served at
 * GET /api/analytics/content-reuse. Rebuilding it would have produced a second
 * number for the same question, which is the specific way a metrics surface
 * loses its credibility.
 *
 * -------------------------------------------------------------------------
 * 1. REVIEWER WORKLOAD
 * -------------------------------------------------------------------------
 * Two numbers per reviewer: what is on their desk now, and how fast they have
 * been clearing things.
 *
 * "On their desk" reuses services/taskPriority.ts's definition exactly —
 * documents whose `assigned_user_id` is that person, not disabled, not sitting
 * at an approval-code-issuing stage — including its priority-adjusted overdue
 * rule via effectiveSlaDays. The team queue and this tenant-wide roll-up must
 * agree about how many documents a reviewer is holding, and the only way to
 * guarantee that is to compute it the same way. What is genuinely new is the
 * SCOPE: getTeamQueue answers for the members of one reviewer_teams team and is
 * gated to that team's manager, so it cannot answer "how is work distributed
 * across everyone who reviews".
 *
 * "How fast" is NOT re-derived. It is computeVelocityMetrics()'s `by_reviewer`,
 * which already applies this codebase's whole transition-filtering discipline:
 * parallel-review sub-decisions excluded (`parallel_assignment_id IS NULL`, so
 * one reviewer's individual vote at a multi-reviewer stage is never counted as
 * a stage move), emergency-bypass exits counted but never measured, and
 * turnaround in WORKING days off the document's own country calendar. Writing a
 * second throughput query here would have meant re-deriving all of that, and
 * getting any one of those three wrong makes every figure quietly wrong.
 *
 * -------------------------------------------------------------------------
 * 2. PERIOD COMPARISON
 * -------------------------------------------------------------------------
 * The same metrics over two windows, with the deltas. The convenience case —
 * "compare with the previous period of equal length" — is computed from the
 * current window's own length, so comparing a 7-day window compares it with the
 * 7 days before it and not with "last month".
 *
 * Both windows go through the SAME computeVelocityMetrics call the /velocity
 * endpoint uses, so a period comparison can never disagree with the single
 * period it is comparing.
 *
 * -------------------------------------------------------------------------
 * 3. BENCHMARKING
 * -------------------------------------------------------------------------
 * A tenant-configured target per metric (migration 084), reported beside the
 * actual with an explicit on/off-target verdict. The direction matters and is
 * stored with the target: 8 days against a 12-day cycle-time target is good, 8
 * approvals against a 12-approval target is not.
 */

import type { Db } from "../../db/pg/index.js";
import type { TenantDb } from "../../db/pg/tenantDb.js";
import { effectiveSlaDays, PRIORITY_RANK, type Priority } from "../taskPriority.js";
import {
  computeVelocityMetrics,
  type VelocityFilters,
  type VelocityMetrics,
} from "./velocity-engine.js";

const MS_PER_DAY = 86_400_000;

// ---------------------------------------------------------------------------
// 1. Reviewer workload
// ---------------------------------------------------------------------------

export interface ReviewerWorkloadRow {
  user_id: number;
  name: string;
  email: string;
  /** Documents currently assigned to this person (the taskPriority definition). */
  assigned_count: number;
  /** Of those, past their PRIORITY-ADJUSTED stage SLA. */
  overdue_count: number;
  urgent_count: number;
  /** Longest-waiting assigned document, in days. Null when nothing is assigned. */
  oldest_assigned_days: number | null;
  /** Real stage moves this person performed in the window (velocity-engine). */
  throughput: number;
  forwards: number;
  send_backs: number;
  send_back_rate: number;
  /** Working days a document waited in the stage before this person acted. */
  avg_turnaround_days: number | null;
  median_turnaround_days: number | null;
}

export interface ReviewerWorkloadReport {
  period: { from: string; to: string };
  reviewers: ReviewerWorkloadRow[];
  totals: {
    reviewer_count: number;
    assigned_count: number;
    overdue_count: number;
    throughput: number;
  };
  /**
   * How lopsided the queue is: the standard deviation of assigned_count over
   * reviewers who hold at least one document, divided by the mean. 0 means
   * perfectly even. Reported rather than judged — what counts as "too
   * unbalanced" depends on the team, and a threshold baked in here would be a
   * number this module invented.
   */
  assignment_imbalance: number | null;
}

interface AssignedRow {
  user_id: number;
  name: string;
  email: string;
  document_id: number;
  priority: string;
  sla_days: number | null;
  sla_urgent_multiplier: number | null;
  sla_high_multiplier: number | null;
  stage_entered_at: string | null;
}

/**
 * Currently-assigned work, per reviewer, tenant-wide.
 *
 * One query rather than getTeamQueue's per-member loop: this runs over every
 * reviewer in the tenant rather than the handful in one team, and N round trips
 * would be N × reviewers. The WHERE clause is deliberately character-for-
 * character the team queue's — `assigned_user_id` set, `is_disabled = 0`,
 * `s.issues_approval_code = 0` — so the two surfaces cannot disagree about what
 * "assigned" means. The `stage_entered_at` subquery carries the same
 * `parallel_assignment_id IS NULL` exclusion for the same reason it does there:
 * a parallel sub-decision is not an entry into the stage.
 */
async function loadAssignments(tdb: TenantDb): Promise<AssignedRow[]> {
  return tdb.all<AssignedRow>(
    `SELECT u.id AS user_id, u.name, u.email,
            d.id AS document_id, d.priority,
            s.sla_days, s.sla_urgent_multiplier, s.sla_high_multiplier,
            (SELECT MAX(dt.performed_at) FROM document_transitions dt
              WHERE dt.document_id = d.id AND dt.to_stage_id = d.current_stage_id
                AND dt.parallel_assignment_id IS NULL) AS stage_entered_at
       FROM documents d
       JOIN stages s ON s.id = d.current_stage_id
       JOIN users u ON u.id = d.assigned_user_id
      WHERE d.assigned_user_id IS NOT NULL
        AND d.is_disabled = 0
        AND s.issues_approval_code = 0
        AND u.status = 'active'
      ORDER BY u.id, d.id`,
  );
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

export async function getReviewerWorkload(
  db: Db,
  tdb: TenantDb,
  tenantId: number,
  dateFrom: string,
  dateTo: string,
  filters: VelocityFilters = {},
  now: Date = new Date(),
): Promise<ReviewerWorkloadReport> {
  const [assignments, velocity] = await Promise.all([
    loadAssignments(tdb),
    // Throughput and turnaround come from the ONE engine that knows this
    // codebase's transition rules — see the module header.
    computeVelocityMetrics(db, tenantId, dateFrom, dateTo, filters),
  ]);

  interface Acc {
    name: string; email: string;
    assigned: number; overdue: number; urgent: number; oldestDays: number | null;
  }
  const byUser = new Map<number, Acc>();

  for (const r of assignments) {
    let acc = byUser.get(r.user_id);
    if (!acc) {
      acc = {
        name: r.name, email: r.email,
        assigned: 0, overdue: 0, urgent: 0, oldestDays: null,
      };
      byUser.set(r.user_id, acc);
    }
    acc.assigned += 1;
    if ((r.priority as Priority) === "urgent") acc.urgent += 1;

    const enteredAt = r.stage_entered_at ? new Date(r.stage_entered_at).getTime() : null;
    const daysInStage = enteredAt != null ? (now.getTime() - enteredAt) / MS_PER_DAY : 0;
    // effectiveSlaDays, not s.sla_days: an urgent document is due sooner, and
    // the team queue already counts overdue that way.
    const effective = effectiveSlaDays(r, r.priority);
    if (effective != null && daysInStage > effective) acc.overdue += 1;
    if (acc.oldestDays == null || daysInStage > acc.oldestDays) {
      acc.oldestDays = round1(daysInStage);
    }
  }

  const throughputByUser = new Map(velocity.by_reviewer.map((m) => [m.user_id, m]));
  // Union of "holds work now" and "did work in the window": a reviewer who
  // cleared their queue is not absent from a workload report, and neither is
  // one who has just been handed their first document.
  const userIds = new Set<number>([...byUser.keys(), ...throughputByUser.keys()]);

  const reviewers: ReviewerWorkloadRow[] = [];
  for (const userId of userIds) {
    const acc = byUser.get(userId);
    const t = throughputByUser.get(userId);
    reviewers.push({
      user_id: userId,
      name: acc?.name ?? t?.name ?? "Unknown",
      email: acc?.email ?? "",
      assigned_count: acc?.assigned ?? 0,
      overdue_count: acc?.overdue ?? 0,
      urgent_count: acc?.urgent ?? 0,
      oldest_assigned_days: acc?.oldestDays ?? null,
      throughput: t?.actions ?? 0,
      forwards: t?.forwards ?? 0,
      send_backs: t?.send_backs ?? 0,
      send_back_rate: t?.send_back_rate ?? 0,
      avg_turnaround_days: t?.avg_turnaround_days ?? null,
      median_turnaround_days: t?.median_turnaround_days ?? null,
    });
  }
  // Heaviest desks first — that is what the surface is for.
  reviewers.sort(
    (a, b) =>
      b.assigned_count - a.assigned_count ||
      b.overdue_count - a.overdue_count ||
      a.name.localeCompare(b.name),
  );

  const loads = reviewers.map((r) => r.assigned_count).filter((n) => n > 0);
  let imbalance: number | null = null;
  if (loads.length > 1) {
    const mean = loads.reduce((a, b) => a + b, 0) / loads.length;
    const variance = loads.reduce((a, b) => a + (b - mean) ** 2, 0) / loads.length;
    imbalance = mean === 0 ? null : Math.round((Math.sqrt(variance) / mean) * 100) / 100;
  }

  return {
    period: { from: dateFrom, to: dateTo },
    reviewers,
    totals: {
      reviewer_count: reviewers.length,
      assigned_count: reviewers.reduce((n, r) => n + r.assigned_count, 0),
      overdue_count: reviewers.reduce((n, r) => n + r.overdue_count, 0),
      throughput: reviewers.reduce((n, r) => n + r.throughput, 0),
    },
    assignment_imbalance: imbalance,
  };
}

/** Re-exported so callers can order a queue the way my-tasks does. */
export { PRIORITY_RANK };

// ---------------------------------------------------------------------------
// The metric registry — shared by period comparison and benchmarking
// ---------------------------------------------------------------------------

export type MetricDirection = "lower_is_better" | "higher_is_better";

interface MetricDef {
  label: string;
  direction: MetricDirection;
  /** Pulled out of a VelocityMetrics payload — never computed a second way. */
  read: (m: VelocityMetrics) => number | null;
  unit: "days" | "count";
}

/**
 * Every metric that can be compared across periods or benchmarked.
 *
 * All of them are read out of ONE computeVelocityMetrics result. That is the
 * constraint that makes this registry trustworthy: adding a metric here means
 * pointing at a field the velocity engine already computes under this
 * codebase's transition rules, not writing a new aggregate that has to
 * rediscover them.
 */
export const METRICS: Record<string, MetricDef> = {
  avg_cycle_days: {
    label: "Average cycle time (working days)",
    direction: "lower_is_better",
    unit: "days",
    read: (m) => m.cycle_time.avg_days,
  },
  median_cycle_days: {
    label: "Median cycle time (working days)",
    direction: "lower_is_better",
    unit: "days",
    read: (m) => m.cycle_time.median_days,
  },
  p90_cycle_days: {
    label: "90th-percentile cycle time (working days)",
    direction: "lower_is_better",
    unit: "days",
    read: (m) => m.cycle_time.p90_days,
  },
  documents_created: {
    label: "Documents created",
    direction: "higher_is_better",
    unit: "count",
    read: (m) => m.totals.documents_created,
  },
  documents_approved: {
    label: "Documents approved",
    direction: "higher_is_better",
    unit: "count",
    read: (m) => m.totals.documents_approved,
  },
  documents_rejected: {
    label: "Documents sent back",
    direction: "lower_is_better",
    unit: "count",
    read: (m) => m.totals.documents_rejected,
  },
};

export const METRIC_KEYS = Object.keys(METRICS);

export function isMetricKey(v: unknown): v is string {
  return typeof v === "string" && Object.prototype.hasOwnProperty.call(METRICS, v);
}

export function listMetrics(): Array<{
  key: string; label: string; direction: MetricDirection; unit: string;
}> {
  return METRIC_KEYS.map((key) => ({
    key,
    label: METRICS[key]!.label,
    direction: METRICS[key]!.direction,
    unit: METRICS[key]!.unit,
  }));
}

// ---------------------------------------------------------------------------
// 2. Period comparison
// ---------------------------------------------------------------------------

export interface MetricDelta {
  key: string;
  label: string;
  unit: string;
  direction: MetricDirection;
  current: number | null;
  previous: number | null;
  /** current − previous. Null when either side has no data. */
  change: number | null;
  /** Percentage change against the previous value. Null when previous is 0. */
  change_pct: number | null;
  /**
   * Whether the change is good, read through `direction`. "unchanged" is a
   * real, distinct answer from "unknown" — the first means the number held
   * steady, the second that one of the periods had nothing to measure.
   */
  verdict: "improved" | "worsened" | "unchanged" | "unknown";
}

export interface PeriodComparison {
  current: { from: string; to: string };
  previous: { from: string; to: string };
  metrics: MetricDelta[];
}

/**
 * The equal-length window immediately before `from`.
 *
 * Inclusive dates, so a 2026-03-01..2026-03-07 window is seven days and the
 * previous period is 2026-02-22..2026-02-28 — seven days ending the day before
 * the current one starts, with no gap and no overlap. Both are the errors that
 * make a period comparison quietly wrong, so the arithmetic is done once, here,
 * and tested directly.
 */
export function previousPeriodOf(from: string, to: string): { from: string; to: string } {
  const fromMs = Date.parse(`${from}T00:00:00Z`);
  const toMs = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs < fromMs) {
    throw new Error("previousPeriodOf: invalid range");
  }
  const lengthDays = Math.round((toMs - fromMs) / MS_PER_DAY) + 1;
  const prevTo = new Date(fromMs - MS_PER_DAY);
  const prevFrom = new Date(prevTo.getTime() - (lengthDays - 1) * MS_PER_DAY);
  return {
    from: prevFrom.toISOString().slice(0, 10),
    to: prevTo.toISOString().slice(0, 10),
  };
}

function deltaFor(key: string, current: number | null, previous: number | null): MetricDelta {
  const def = METRICS[key]!;
  const base = {
    key, label: def.label, unit: def.unit, direction: def.direction, current, previous,
  };
  if (current == null || previous == null) {
    return { ...base, change: null, change_pct: null, verdict: "unknown" };
  }
  const change = round1(current - previous);
  const change_pct = previous === 0 ? null : Math.round(((current - previous) / previous) * 1000) / 10;
  let verdict: MetricDelta["verdict"];
  if (change === 0) verdict = "unchanged";
  else if (def.direction === "lower_is_better") verdict = change < 0 ? "improved" : "worsened";
  else verdict = change > 0 ? "improved" : "worsened";
  return { ...base, change, change_pct, verdict };
}

export async function comparePeriods(
  db: Db,
  tenantId: number,
  current: { from: string; to: string },
  previous: { from: string; to: string },
  filters: VelocityFilters = {},
): Promise<PeriodComparison> {
  // The same engine, twice — see the module header on why not a bespoke query.
  const [now, then] = await Promise.all([
    computeVelocityMetrics(db, tenantId, current.from, current.to, filters),
    computeVelocityMetrics(db, tenantId, previous.from, previous.to, filters),
  ]);
  return {
    current,
    previous,
    metrics: METRIC_KEYS.map((key) =>
      deltaFor(key, METRICS[key]!.read(now), METRICS[key]!.read(then)),
    ),
  };
}

// ---------------------------------------------------------------------------
// 3. Benchmarking
// ---------------------------------------------------------------------------

export interface BenchmarkRow {
  metric_key: string;
  label: string | null;
  unit: string | null;
  target_value: number;
  comparison: MetricDirection;
  updated_by: number | null;
  updated_by_name: string | null;
  updated_at: string;
  /** True when the key is no longer in METRICS — see migration 084's header. */
  unknown_metric: boolean;
}

export interface BenchmarkResult extends BenchmarkRow {
  actual: number | null;
  /** actual − target. Null when the period produced no value for the metric. */
  variance: number | null;
  variance_pct: number | null;
  status: "on_target" | "off_target" | "no_data";
}

export class BenchmarkError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "BenchmarkError";
  }
}

export async function listBenchmarks(tdb: TenantDb): Promise<BenchmarkRow[]> {
  const rows = await tdb.all<{
    metric_key: string; target_value: string | number; comparison: string;
    updated_by: number | null; updated_by_name: string | null; updated_at: string;
  }>(
    `SELECT b.metric_key, b.target_value, b.comparison, b.updated_by, b.updated_at,
            (SELECT u.name FROM users u WHERE u.id = b.updated_by) AS updated_by_name
       FROM metric_benchmarks b
      ORDER BY b.metric_key`,
  );
  return rows.map((r) => {
    const def = METRICS[r.metric_key];
    return {
      metric_key: r.metric_key,
      label: def?.label ?? null,
      unit: def?.unit ?? null,
      // numeric comes back from node-postgres as a string, to avoid the float
      // rounding that would otherwise silently move somebody's target.
      target_value: Number(r.target_value),
      comparison: r.comparison as MetricDirection,
      updated_by: r.updated_by,
      updated_by_name: r.updated_by_name,
      updated_at: r.updated_at,
      unknown_metric: def === undefined,
    };
  });
}

/**
 * Set (or replace) a tenant's target for one metric.
 *
 * `comparison` defaults to the registry's own direction for the metric, which
 * is right nearly always; it is overridable because a tenant measuring
 * "documents sent back" as a quality signal rather than a defect rate is
 * entitled to say so.
 */
export async function setBenchmark(
  tdb: TenantDb,
  userId: number,
  metricKey: unknown,
  targetValue: unknown,
  comparison?: unknown,
): Promise<BenchmarkRow> {
  if (!isMetricKey(metricKey)) {
    throw new BenchmarkError(
      "unknown_metric", `"${String(metricKey)}" is not a benchmarkable metric.`,
    );
  }
  const target = Number(targetValue);
  if (!Number.isFinite(target)) {
    throw new BenchmarkError("invalid_target", "A target must be a number.");
  }
  if (target < 0) {
    // Every metric in the registry is a count or a duration.
    throw new BenchmarkError("invalid_target", "A target cannot be negative.");
  }
  const dir: MetricDirection =
    comparison === "lower_is_better" || comparison === "higher_is_better"
      ? comparison
      : METRICS[metricKey]!.direction;

  const existing = await tdb.get<{ id: number }>(
    "SELECT id FROM metric_benchmarks WHERE metric_key = ?", [metricKey],
  );
  if (existing) {
    await tdb.run(
      `UPDATE metric_benchmarks
          SET target_value = ?, comparison = ?, updated_by = ?, updated_at = NOW()
        WHERE id = ?`,
      [target, dir, userId, existing.id],
    );
  } else {
    await tdb.run(
      `INSERT INTO metric_benchmarks (metric_key, target_value, comparison, updated_by)
       VALUES (?, ?, ?, ?)`,
      [metricKey, target, dir, userId],
    );
  }
  const all = await listBenchmarks(tdb);
  const row = all.find((b) => b.metric_key === metricKey);
  if (!row) throw new Error("benchmark could not be read back");
  return row;
}

export async function deleteBenchmark(tdb: TenantDb, metricKey: string): Promise<void> {
  const res = await tdb.run("DELETE FROM metric_benchmarks WHERE metric_key = ?", [metricKey]);
  if (res.changes === 0) throw new BenchmarkError("not_found", "No target set for that metric.");
}

/**
 * Every configured target, scored against the period's actual value.
 *
 * ONE velocity computation for all of them, because every metric in the
 * registry reads out of the same payload — so a benchmark report can never
 * disagree with the /velocity endpoint for the same window, and N targets cost
 * one query rather than N.
 */
export async function evaluateBenchmarks(
  db: Db,
  tdb: TenantDb,
  tenantId: number,
  dateFrom: string,
  dateTo: string,
  filters: VelocityFilters = {},
): Promise<{ period: { from: string; to: string }; benchmarks: BenchmarkResult[] }> {
  const targets = await listBenchmarks(tdb);
  if (targets.length === 0) {
    return { period: { from: dateFrom, to: dateTo }, benchmarks: [] };
  }
  const metrics = await computeVelocityMetrics(db, tenantId, dateFrom, dateTo, filters);

  const benchmarks: BenchmarkResult[] = targets.map((t) => {
    const def = METRICS[t.metric_key];
    const actual = def ? def.read(metrics) : null;
    if (actual == null) {
      return {
        ...t, actual: null, variance: null, variance_pct: null, status: "no_data" as const,
      };
    }
    const variance = round1(actual - t.target_value);
    const variance_pct = t.target_value === 0
      ? null
      : Math.round(((actual - t.target_value) / t.target_value) * 1000) / 10;
    // Meeting the target exactly is on target — a target is a threshold, not a
    // number to beat.
    const onTarget = t.comparison === "lower_is_better"
      ? actual <= t.target_value
      : actual >= t.target_value;
    return {
      ...t, actual, variance, variance_pct,
      status: onTarget ? ("on_target" as const) : ("off_target" as const),
    };
  });

  return { period: { from: dateFrom, to: dateTo }, benchmarks };
}
