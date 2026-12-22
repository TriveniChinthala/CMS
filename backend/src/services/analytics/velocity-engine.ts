/**
 * Content Velocity Analytics — Innovation Feature 2.
 *
 * Answers "how long does content actually take to get through MLR, where does
 * it stall, and is that getting better or worse?" from document_transitions.
 *
 * -------------------------------------------------------------------------
 * WHAT COUNTS AS A STAGE MOVE (this is the whole correctness story)
 * -------------------------------------------------------------------------
 * `document_transitions` holds three different kinds of row since migrations
 * 048/049, and only one of them is a stage move:
 *
 *  1. Real transitions — `parallel_assignment_id IS NULL`. These are the only
 *     rows that define stage entry/exit.
 *
 *  2. Parallel-review sub-decisions — one reviewer's individual approve/reject
 *     at a multi-reviewer stage, written with `from_stage_id = to_stage_id`
 *     and a non-null `parallel_assignment_id`. The document did NOT move.
 *     Counting these as entries/exits produces phantom zero-length stage
 *     occupancies and makes every average wrong. Excluded everywhere below —
 *     the same exclusion insights.ts / my-tasks.ts / expiry.ts already apply.
 *
 *  3. Emergency-bypass transitions — `is_emergency_bypass = true`. These ARE
 *     real stage moves, but they are an admin force-advance: the stage was
 *     skipped, not reviewed. Including them in "how long does Medical Review
 *     take" would mix a governance override into a measurement of review
 *     speed and drag every average toward zero.
 *
 *     DECISION: bypasses are excluded from every DURATION statistic (stage
 *     averages, cycle time, reviewer pace) but still counted in VOLUME
 *     (documents approved/rejected) and shown verbatim in raw activity and
 *     audit surfaces. The stage-metrics payload reports how many occupancies
 *     were dropped for this reason (`bypassed_exits`) so a bypass-heavy month
 *     is visible rather than silently flattering the numbers.
 *
 * -------------------------------------------------------------------------
 * Working days, not calendar days: reuses addWorkingDays /
 * computeWorkingDaysRemaining and the per-document country calendar from
 * services/expiry.ts rather than reimplementing a second calendar.
 */

import type { Db } from "../../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../../db/pg/tenantDb.js";
import { logger } from "../../lib/logger.js";
import {
  computeWorkingDaysRemaining,
  getHolidaysForCalendar,
  findCalendarIdForDocument,
} from "../expiry.js";
import { normalizeCountry } from "./risk-scorer.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface VelocityFilters {
  brandId?: number | null;
  therapyAreaId?: number | null;
  countryCode?: string | null;
  documentTypeId?: number | null;
}

export interface StageMetric {
  stage_id: number;
  stage_name: string;
  order_index: number;
  /** Completed occupancies measured (entered AND left within the data set). */
  sample_size: number;
  avg_days: number | null;
  median_days: number | null;
  p90_days: number | null;
  /** Documents that entered this stage during the window. */
  throughput: number;
  /** Share of exits from this stage that were send-backs. */
  rejection_rate: number;
  sla_days: number | null;
  /** Share of completed occupancies that exceeded the stage SLA. */
  sla_breach_rate: number | null;
  /** Occupancies dropped because the exit was an emergency bypass. */
  bypassed_exits: number;
}

export interface DimensionMetric {
  key: string;
  label: string;
  documents_approved: number;
  avg_cycle_days: number | null;
  median_cycle_days: number | null;
  p90_cycle_days: number | null;
}

export interface ReviewerMetric {
  user_id: number;
  name: string;
  /** Real (non-parallel, non-bypass) transitions performed in the window. */
  actions: number;
  forwards: number;
  send_backs: number;
  send_back_rate: number;
  /** Average working days the document sat in the stage before this user acted. */
  avg_turnaround_days: number | null;
  median_turnaround_days: number | null;
}

export interface VelocityMetrics {
  period: { from: string; to: string };
  filters: VelocityFilters;
  totals: {
    documents_created: number;
    documents_approved: number;
    documents_rejected: number;
    documents_withdrawn: number;
  };
  cycle_time: {
    sample_size: number;
    avg_days: number | null;
    median_days: number | null;
    p90_days: number | null;
  };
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

// ---------------------------------------------------------------------------
// Small statistics helpers (computed in JS, not SQL: the per-document working
// day count already has to happen in JS, so the samples are in memory anyway).
// ---------------------------------------------------------------------------

export function mean(xs: number[]): number | null {
  if (xs.length === 0) return null;
  return round1(xs.reduce((a, b) => a + b, 0) / xs.length);
}

export function percentile(xs: number[], p: number): number | null {
  if (xs.length === 0) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  if (sorted.length === 1) return round1(sorted[0]!);
  // Linear interpolation between closest ranks (the "exclusive of neither end"
  // definition Excel's PERCENTILE and numpy's default both use).
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return round1(sorted[lo]!);
  return round1(sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (idx - lo));
}

export function median(xs: number[]): number | null {
  return percentile(xs, 0.5);
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/**
 * Parse a stored timestamp.
 *
 * This schema is mixed: the older tables store `YYYY-MM-DD HH:MM:SS` TEXT in
 * UTC (documents.created_at, document_transitions.performed_at), while every
 * table added since uses real `timestamptz`, which node-postgres hands back as
 * a JS Date. Both shapes arrive here, so both are handled — a text-only
 * version of this silently threw "s.includes is not a function" on the
 * timestamptz columns.
 */
export function parseStamp(s: string | Date | null | undefined): Date | null {
  if (s == null) return null;
  if (s instanceof Date) return Number.isFinite(s.getTime()) ? s : null;
  if (typeof s !== "string" || s === "") return null;
  const iso = s.includes("T") ? s : `${s.replace(" ", "T")}Z`;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t) : null;
}

/** First day of the month containing `d`, as YYYY-MM-DD (UTC). */
export function monthStart(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-01`;
}

/**
 * YYYY-MM-DD for a value that may already be a string or may be the JS Date
 * node-postgres produces for a `date` column.
 *
 * node-postgres parses `date` into a Date at LOCAL midnight, so on any host
 * east of UTC the UTC accessors read back the previous day (2026-03-01 becomes
 * 2026-02-28T18:30Z in IST). The queries below therefore select the column as
 * TO_CHAR text and this only has to cope with a Date defensively — using the
 * local accessors, which is what that Date actually encodes.
 */
export function dateKey(v: unknown): string {
  if (v instanceof Date) {
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, "0")}-${String(v.getDate()).padStart(2, "0")}`;
  }
  return String(v).slice(0, 10);
}

/** Last day of the month containing `d`, as YYYY-MM-DD (UTC). */
export function monthEnd(d: Date): string {
  const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
  return end.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Row shapes
// ---------------------------------------------------------------------------

interface TransitionRow {
  id: number;
  document_id: number;
  from_stage_id: number;
  to_stage_id: number;
  performed_by: number;
  performed_at: string;
  is_emergency_bypass: boolean;
  action_type: string;
  from_order: number;
  to_order: number;
  to_issues_code: number;
}

interface DocRow {
  id: number;
  created_at: string;
  brand_id: number | null;
  therapy_area_id: number | null;
  document_type_id: number | null;
  target_country: string | null;
  countries_json: string | null;
  expiry_calendar_id: number | null;
}

interface StageRow {
  id: number;
  name: string;
  order_index: number;
  sla_days: number | null;
  issues_approval_code: number;
}

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

export async function computeVelocityMetrics(
  db: Db,
  tenantId: number,
  dateFrom: string,
  dateTo: string,
  filters: VelocityFilters = {},
): Promise<VelocityMetrics> {
  const tdb = getTenantDb(db, tenantId);
  const core = await computeCore(tdb, dateFrom, dateTo, filters);

  // Trend: the immediately preceding window of the same length.
  const prev = previousWindow(dateFrom, dateTo);
  let previousAvg: number | null = null;
  try {
    const prevCore = await computeCore(tdb, prev.from, prev.to, filters);
    previousAvg = prevCore.cycle_time.avg_days;
  } catch (e) {
    logger.warn({ err: (e as Error).message }, "velocity: previous-period computation failed");
  }

  const current = core.cycle_time.avg_days;
  let changePct: number | null = null;
  let direction: VelocityMetrics["trend"]["direction"] = "unknown";
  if (current != null && previousAvg != null && previousAvg > 0) {
    changePct = round1(((current - previousAvg) / previousAvg) * 100);
    // Cycle time is a "lower is better" metric, so a NEGATIVE change is an
    // improvement. ±5% is treated as noise rather than a trend.
    if (changePct <= -5) direction = "improving";
    else if (changePct >= 5) direction = "worsening";
    else direction = "stable";
  }

  return {
    ...core,
    period: { from: dateFrom, to: dateTo },
    filters,
    trend: {
      previous_period: prev,
      previous_avg_cycle_days: previousAvg,
      change_pct: changePct,
      direction,
    },
  };
}

export function previousWindow(from: string, to: string): { from: string; to: string } {
  const f = Date.parse(`${from}T00:00:00Z`);
  const t = Date.parse(`${to}T00:00:00Z`);
  const span = Math.max(1, t - f);
  const prevTo = new Date(f - 24 * 3600 * 1000);
  const prevFrom = new Date(prevTo.getTime() - span);
  return { from: prevFrom.toISOString().slice(0, 10), to: prevTo.toISOString().slice(0, 10) };
}

type CoreMetrics = Omit<VelocityMetrics, "period" | "filters" | "trend">;

async function computeCore(
  tdb: TenantDb,
  dateFrom: string,
  dateTo: string,
  filters: VelocityFilters,
): Promise<CoreMetrics> {
  const fromTs = `${dateFrom} 00:00:00`;
  const toTs = `${dateTo} 23:59:59`;

  const stages = await tdb.all<StageRow>(
    "SELECT id, name, order_index, sla_days, issues_approval_code FROM stages ORDER BY order_index, id",
  );
  const stageById = new Map(stages.map((s) => [s.id, s]));

  // --- Candidate documents (filters applied here, once) ---------------------
  const where: string[] = ["d.is_disabled = 0"];
  const params: unknown[] = [];
  if (filters.brandId != null) { where.push("d.brand_id = ?"); params.push(filters.brandId); }
  if (filters.therapyAreaId != null) { where.push("d.therapy_area_id = ?"); params.push(filters.therapyAreaId); }
  if (filters.documentTypeId != null) { where.push("d.document_type_id = ?"); params.push(filters.documentTypeId); }
  // Country matching goes through normalizeCountry in JS (stored codes are
  // alpha-2 here but callers may pass alpha-3), so it is not a SQL predicate.

  const docs = await tdb.all<DocRow>(
    `SELECT d.id, d.created_at, d.brand_id, d.therapy_area_id, d.document_type_id,
            d.target_country, d.countries_json, d.expiry_calendar_id
       FROM documents d
      WHERE ${where.join(" AND ")}`,
    params,
  );
  const wantedCountry = normalizeCountry(filters.countryCode ?? null);
  const candidates = wantedCountry
    ? docs.filter((d) => docCountries(d).includes(wantedCountry))
    : docs;
  const docById = new Map(candidates.map((d) => [d.id, d]));

  if (candidates.length === 0) return emptyCore(stages);

  // --- Every real transition for those documents ----------------------------
  // The full history is loaded (not just the window) because a stage occupancy
  // that ENDS inside the window can have STARTED before it; slicing the SQL to
  // the window would silently truncate exactly the long occupancies that
  // matter most for a bottleneck analysis.
  const docIds = candidates.map((d) => d.id);
  const placeholders = docIds.map(() => "?").join(",");
  const transitions = await tdb.all<TransitionRow>(
    `SELECT dt.id, dt.document_id, dt.from_stage_id, dt.to_stage_id, dt.performed_by,
            dt.performed_at, dt.is_emergency_bypass,
            tr.action_type,
            sf.order_index AS from_order,
            st.order_index AS to_order,
            st.issues_approval_code AS to_issues_code
       FROM document_transitions dt
       JOIN transitions tr ON tr.id = dt.transition_id
       JOIN stages sf ON sf.id = dt.from_stage_id
       JOIN stages st ON st.id = dt.to_stage_id
      WHERE dt.document_id IN (${placeholders})
        AND dt.parallel_assignment_id IS NULL
      ORDER BY dt.document_id, dt.performed_at, dt.id`,
    docIds,
  );

  const byDoc = new Map<number, TransitionRow[]>();
  for (const t of transitions) {
    const list = byDoc.get(t.document_id);
    if (list) list.push(t); else byDoc.set(t.document_id, [t]);
  }

  // Holiday sets are resolved once per document and reused for every interval.
  const holidaysFor = new Map<number, Set<string>>();
  async function holidays(doc: DocRow): Promise<Set<string>> {
    const cached = holidaysFor.get(doc.id);
    if (cached) return cached;
    let calId = doc.expiry_calendar_id;
    if (calId == null) calId = await findCalendarIdForDocument(tdb, doc.id);
    const set = calId ? await getHolidaysForCalendar(tdb, calId) : new Set<string>();
    holidaysFor.set(doc.id, set);
    return set;
  }

  // --- Volume totals --------------------------------------------------------
  let created = 0;
  for (const d of candidates) {
    if (inWindow(d.created_at, fromTs, toTs)) created += 1;
  }

  const approvedInWindow: Array<{ doc: DocRow; at: string; viaBypass: boolean }> = [];
  let rejected = 0;
  let withdrawn = 0;
  const withdrawnStageIds = await withdrawnStages(tdb);

  for (const [docId, list] of byDoc) {
    const doc = docById.get(docId);
    if (!doc) continue;
    for (const t of list) {
      if (!inWindow(t.performed_at, fromTs, toTs)) continue;
      if (t.to_issues_code === 1) {
        approvedInWindow.push({ doc, at: t.performed_at, viaBypass: t.is_emergency_bypass });
      }
      if (isSendBack(t)) rejected += 1;
      if (withdrawnStageIds.has(t.to_stage_id)) withdrawn += 1;
    }
  }

  // --- Overall cycle time (created_at -> approval), working days ------------
  const cycleSamples: number[] = [];
  const cycleByBrand = new Map<number | null, number[]>();
  const cycleByTherapy = new Map<number | null, number[]>();
  const cycleByCountry = new Map<string, number[]>();
  const cycleByContentType = new Map<number | null, number[]>();

  for (const { doc, at, viaBypass } of approvedInWindow) {
    const start = parseStamp(doc.created_at);
    const end = parseStamp(at);
    if (!start || !end) continue;
    // Emergency-bypassed approvals are a governance override, not a measured
    // review cycle — counted in the approval total above, excluded here.
    if (viaBypass) continue;
    const days = computeWorkingDaysRemaining(start, end, await holidays(doc));
    if (days < 0) continue;
    cycleSamples.push(days);
    push(cycleByBrand, doc.brand_id, days);
    push(cycleByTherapy, doc.therapy_area_id, days);
    push(cycleByContentType, doc.document_type_id, days);
    for (const c of docCountries(doc)) push(cycleByCountry, c, days);
  }

  // --- Per-stage occupancies -----------------------------------------------
  interface StageAcc {
    durations: number[];
    entries: number;
    exits: number;
    sendBackExits: number;
    bypassedExits: number;
    slaBreaches: number;
    slaMeasured: number;
  }
  const stageAcc = new Map<number, StageAcc>();
  const accFor = (id: number): StageAcc => {
    let a = stageAcc.get(id);
    if (!a) {
      a = { durations: [], entries: 0, exits: 0, sendBackExits: 0, bypassedExits: 0, slaBreaches: 0, slaMeasured: 0 };
      stageAcc.set(id, a);
    }
    return a;
  };

  // Reviewer accumulator: the turnaround attributed to a reviewer is how long
  // the document sat in the stage they acted FROM before they acted.
  interface ReviewerAcc { actions: number; forwards: number; sendBacks: number; turnarounds: number[] }
  const reviewerAcc = new Map<number, ReviewerAcc>();

  for (const [docId, list] of byDoc) {
    const doc = docById.get(docId);
    if (!doc) continue;
    const hol = await holidays(doc);

    for (let i = 0; i < list.length; i++) {
      const move = list[i]!;
      const enteredStageId = move.to_stage_id;
      const enteredAt = parseStamp(move.performed_at);
      const next = list[i + 1];

      // Entry counts against the window in which the document ARRIVED.
      if (inWindow(move.performed_at, fromTs, toTs)) accFor(enteredStageId).entries += 1;

      if (!next || !enteredAt) continue;
      const leftAt = parseStamp(next.performed_at);
      if (!leftAt) continue;
      // Attribute the occupancy to the window in which it ENDED — a stage is
      // only measurable once the document has left it.
      if (!inWindow(next.performed_at, fromTs, toTs)) continue;

      const acc = accFor(enteredStageId);
      acc.exits += 1;
      if (isSendBack(next)) acc.sendBackExits += 1;

      if (next.is_emergency_bypass) {
        // Real move, but an admin skipped the stage — the elapsed time says
        // nothing about review speed. Counted, not measured.
        acc.bypassedExits += 1;
        continue;
      }

      const days = computeWorkingDaysRemaining(enteredAt, leftAt, hol);
      if (days < 0) continue;
      acc.durations.push(days);

      const stage = stageById.get(enteredStageId);
      if (stage?.sla_days != null) {
        acc.slaMeasured += 1;
        if (days > stage.sla_days) acc.slaBreaches += 1;
      }

      // The actor on `next` is the person who cleared `enteredStageId`.
      let racc = reviewerAcc.get(next.performed_by);
      if (!racc) {
        racc = { actions: 0, forwards: 0, sendBacks: 0, turnarounds: [] };
        reviewerAcc.set(next.performed_by, racc);
      }
      racc.actions += 1;
      if (isSendBack(next)) racc.sendBacks += 1; else racc.forwards += 1;
      racc.turnarounds.push(days);
    }
  }

  const stageMetrics: StageMetric[] = stages.map((s) => {
    const a = stageAcc.get(s.id);
    const durations = a?.durations ?? [];
    return {
      stage_id: s.id,
      stage_name: s.name,
      order_index: s.order_index,
      sample_size: durations.length,
      avg_days: mean(durations),
      median_days: median(durations),
      p90_days: percentile(durations, 0.9),
      throughput: a?.entries ?? 0,
      rejection_rate: a && a.exits > 0 ? round1((a.sendBackExits / a.exits) * 100) : 0,
      sla_days: s.sla_days,
      sla_breach_rate: a && a.slaMeasured > 0 ? round1((a.slaBreaches / a.slaMeasured) * 100) : null,
      bypassed_exits: a?.bypassedExits ?? 0,
    };
  });

  // --- Bottlenecks ----------------------------------------------------------
  const measurable = stageMetrics.filter((m) => m.sample_size > 0 && m.avg_days != null);
  const slowest = measurable.reduce<StageMetric | null>(
    (best, m) => (best == null || m.avg_days! > best.avg_days! ? m : best), null,
  );
  const rejectionCandidates = stageMetrics.filter((m) => m.rejection_rate > 0);
  const mostRejected = rejectionCandidates.reduce<StageMetric | null>(
    (best, m) => (best == null || m.rejection_rate > best.rejection_rate ? m : best), null,
  );

  // --- Breakdown labels -----------------------------------------------------
  const brandNames = await labelMap(tdb, "SELECT id, name AS label FROM brands");
  const therapyNames = await labelMap(tdb, "SELECT id, name AS label FROM therapy_areas");
  const contentTypeNames = await labelMap(tdb, "SELECT id, type_label AS label FROM content_taxonomy");
  const userNames = await labelMap(tdb, "SELECT id, COALESCE(name, email) AS label FROM users");

  return {
    totals: {
      documents_created: created,
      documents_approved: approvedInWindow.length,
      documents_rejected: rejected,
      documents_withdrawn: withdrawn,
    },
    cycle_time: {
      sample_size: cycleSamples.length,
      avg_days: mean(cycleSamples),
      median_days: median(cycleSamples),
      p90_days: percentile(cycleSamples, 0.9),
    },
    stage_metrics: stageMetrics,
    by_brand: toDimension(cycleByBrand, (k) => brandNames.get(Number(k)) ?? "Unassigned"),
    by_therapy: toDimension(cycleByTherapy, (k) => therapyNames.get(Number(k)) ?? "Unassigned"),
    by_country: toDimension(cycleByCountry, (k) => String(k)),
    by_content_type: toDimension(cycleByContentType, (k) => contentTypeNames.get(Number(k)) ?? "Unassigned"),
    by_reviewer: [...reviewerAcc.entries()]
      .map(([userId, a]) => ({
        user_id: userId,
        name: userNames.get(userId) ?? `User ${userId}`,
        actions: a.actions,
        forwards: a.forwards,
        send_backs: a.sendBacks,
        send_back_rate: a.actions > 0 ? round1((a.sendBacks / a.actions) * 100) : 0,
        avg_turnaround_days: mean(a.turnarounds),
        median_turnaround_days: median(a.turnarounds),
      }))
      .sort((x, y) => y.actions - x.actions),
    bottleneck: {
      slowest_stage: slowest
        ? { stage_id: slowest.stage_id, stage_name: slowest.stage_name, avg_days: slowest.avg_days! }
        : null,
      most_rejected_stage: mostRejected
        ? { stage_id: mostRejected.stage_id, stage_name: mostRejected.stage_name, rejection_rate: mostRejected.rejection_rate }
        : null,
    },
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function emptyCore(stages: StageRow[]): CoreMetrics {
  return {
    totals: { documents_created: 0, documents_approved: 0, documents_rejected: 0, documents_withdrawn: 0 },
    cycle_time: { sample_size: 0, avg_days: null, median_days: null, p90_days: null },
    stage_metrics: stages.map((s) => ({
      stage_id: s.id, stage_name: s.name, order_index: s.order_index,
      sample_size: 0, avg_days: null, median_days: null, p90_days: null,
      throughput: 0, rejection_rate: 0, sla_days: s.sla_days, sla_breach_rate: null, bypassed_exits: 0,
    })),
    by_brand: [], by_therapy: [], by_country: [], by_content_type: [], by_reviewer: [],
    bottleneck: { slowest_stage: null, most_rejected_stage: null },
  };
}

/**
 * A send-back is either an explicitly typed `send_back` transition or any move
 * to a lower-ordered stage (some tenants label the same edge differently).
 */
function isSendBack(t: Pick<TransitionRow, "action_type" | "from_order" | "to_order">): boolean {
  return t.action_type === "send_back" || t.to_order < t.from_order;
}

function inWindow(stamp: string, fromTs: string, toTs: string): boolean {
  // All stored stamps are UTC and lexicographically ordered in either the
  // 'YYYY-MM-DD HH:MM:SS' or ISO form; normalise to the former for comparison.
  const s = stamp.includes("T") ? stamp.replace("T", " ").slice(0, 19) : stamp.slice(0, 19);
  return s >= fromTs && s <= toTs;
}

function docCountries(d: Pick<DocRow, "target_country" | "countries_json">): string[] {
  const out = new Set<string>();
  const primary = normalizeCountry(d.target_country);
  if (primary) out.add(primary);
  if (d.countries_json) {
    try {
      const arr = JSON.parse(d.countries_json) as unknown;
      if (Array.isArray(arr)) {
        for (const c of arr) {
          const n = normalizeCountry(String(c));
          if (n) out.add(n);
        }
      }
    } catch { /* ignore malformed */ }
  }
  return [...out];
}

function push<K>(m: Map<K, number[]>, key: K, value: number): void {
  const list = m.get(key);
  if (list) list.push(value); else m.set(key, [value]);
}

function toDimension<K>(m: Map<K, number[]>, label: (k: K) => string): DimensionMetric[] {
  return [...m.entries()]
    .map(([k, xs]) => ({
      key: String(k),
      label: label(k),
      documents_approved: xs.length,
      avg_cycle_days: mean(xs),
      median_cycle_days: median(xs),
      p90_cycle_days: percentile(xs, 0.9),
    }))
    .sort((a, b) => b.documents_approved - a.documents_approved);
}

async function labelMap(tdb: TenantDb, sql: string): Promise<Map<number, string>> {
  const rows = await tdb.all<{ id: number; label: string | null }>(sql);
  return new Map(rows.map((r) => [r.id, r.label ?? `#${r.id}`]));
}

/** Stage ids mapped to the Withdrawn document_state, if the tenant has one. */
async function withdrawnStages(tdb: TenantDb): Promise<Set<number>> {
  const rows = await tdb.all<{ id: number }>(
    `SELECT st.id FROM stages st
       JOIN document_states ds ON ds.id = st.document_state_id
      WHERE ds.slug = 'withdrawn'`,
  );
  return new Set(rows.map((r) => r.id));
}

// ---------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------

export interface VelocitySnapshotRow {
  snapshot_date: string;
  period_type: string;
  total_documents_created: number;
  total_documents_approved: number;
  total_documents_rejected: number;
  total_documents_withdrawn: number;
  avg_cycle_days: number | null;
  median_cycle_days: number | null;
  p90_cycle_days: number | null;
  stage_metrics: unknown;
  by_brand: unknown;
  by_therapy: unknown;
  by_country: unknown;
  by_content_type: unknown;
  by_reviewer: unknown;
  bottleneck_stage: string | null;
  bottleneck_avg_days: number | null;
}

/**
 * Compute and store one monthly snapshot. Idempotent: re-running for the same
 * month overwrites that row rather than duplicating it, so a manual catch-up
 * after a missed cron night is safe.
 */
export async function saveMonthlyVelocitySnapshot(
  db: Db,
  tenantId: number,
  monthContaining: Date,
): Promise<VelocitySnapshotRow> {
  const from = monthStart(monthContaining);
  const to = monthEnd(monthContaining);
  const m = await computeVelocityMetrics(db, tenantId, from, to);
  const tdb = getTenantDb(db, tenantId);

  await tdb.run(
    `INSERT INTO velocity_snapshots
       (snapshot_date, period_type,
        total_documents_created, total_documents_approved, total_documents_rejected, total_documents_withdrawn,
        avg_cycle_days, median_cycle_days, p90_cycle_days,
        stage_metrics, by_brand, by_therapy, by_country, by_content_type, by_reviewer,
        bottleneck_stage, bottleneck_avg_days)
     VALUES (CAST(? AS date), 'monthly', ?, ?, ?, ?, ?, ?, ?,
             CAST(? AS jsonb), CAST(? AS jsonb), CAST(? AS jsonb), CAST(? AS jsonb), CAST(? AS jsonb), CAST(? AS jsonb),
             ?, ?)
     -- lowercase excluded.* deliberately: tenantDb re-emits the statement from
     -- an AST with identifiers quoted, and a quoted "EXCLUDED" is a
     -- case-sensitive name Postgres cannot resolve. Same convention as
     -- services/mfa.ts.
     ON CONFLICT (tenant_id, snapshot_date, period_type) DO UPDATE SET
       total_documents_created = excluded.total_documents_created,
       total_documents_approved = excluded.total_documents_approved,
       total_documents_rejected = excluded.total_documents_rejected,
       total_documents_withdrawn = excluded.total_documents_withdrawn,
       avg_cycle_days = excluded.avg_cycle_days,
       median_cycle_days = excluded.median_cycle_days,
       p90_cycle_days = excluded.p90_cycle_days,
       stage_metrics = excluded.stage_metrics,
       by_brand = excluded.by_brand,
       by_therapy = excluded.by_therapy,
       by_country = excluded.by_country,
       by_content_type = excluded.by_content_type,
       by_reviewer = excluded.by_reviewer,
       bottleneck_stage = excluded.bottleneck_stage,
       bottleneck_avg_days = excluded.bottleneck_avg_days`,
    [
      from,
      m.totals.documents_created, m.totals.documents_approved,
      m.totals.documents_rejected, m.totals.documents_withdrawn,
      m.cycle_time.avg_days, m.cycle_time.median_days, m.cycle_time.p90_days,
      JSON.stringify(m.stage_metrics), JSON.stringify(m.by_brand), JSON.stringify(m.by_therapy),
      JSON.stringify(m.by_country), JSON.stringify(m.by_content_type), JSON.stringify(m.by_reviewer),
      m.bottleneck.slowest_stage?.stage_name ?? null,
      m.bottleneck.slowest_stage?.avg_days ?? null,
    ],
  );

  const stored = await tdb.get<VelocitySnapshotRow>(
    `SELECT TO_CHAR(snapshot_date, 'YYYY-MM-DD') AS snapshot_date, period_type, total_documents_created, total_documents_approved,
            total_documents_rejected, total_documents_withdrawn,
            avg_cycle_days, median_cycle_days, p90_cycle_days,
            stage_metrics, by_brand, by_therapy, by_country, by_content_type, by_reviewer,
            bottleneck_stage, bottleneck_avg_days
       FROM velocity_snapshots
      WHERE snapshot_date = CAST(? AS date) AND period_type = 'monthly'`,
    [from],
  );
  return stored!;
}

/** Runs the monthly snapshot for every tenant. Called by the cron job. */
export async function snapshotAllTenantsForPreviousMonth(db: Db, now: Date = new Date()): Promise<void> {
  // "Previous month" = the last day of the month before `now`.
  const previousMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0));
  const tenants = await db.all<{ id: number }>("SELECT id FROM tenants WHERE status = 'active'");
  for (const t of tenants) {
    try {
      await saveMonthlyVelocitySnapshot(db, t.id, previousMonth);
    } catch (e) {
      logger.error(
        { err: (e as Error).message, tenantId: t.id },
        "velocity: monthly snapshot failed for tenant",
      );
    }
  }
}

export interface VelocityTrendPoint {
  month: string;
  documents_created: number;
  documents_approved: number;
  avg_cycle_days: number | null;
  median_cycle_days: number | null;
  p90_cycle_days: number | null;
  bottleneck_stage: string | null;
  source: "snapshot" | "live";
}

/**
 * Trailing `months` of monthly figures. Stored snapshots are authoritative
 * where they exist (see the migration's note on why); months with no snapshot
 * — typically the current, still-running month, or history from before the
 * job was switched on — are computed live and labelled as such.
 */
export async function getVelocityTrend(
  db: Db,
  tenantId: number,
  months = 12,
  now: Date = new Date(),
): Promise<VelocityTrendPoint[]> {
  const tdb = getTenantDb(db, tenantId);
  const snapshots = await tdb.all<VelocitySnapshotRow>(
    `SELECT TO_CHAR(snapshot_date, 'YYYY-MM-DD') AS snapshot_date, period_type, total_documents_created, total_documents_approved,
            total_documents_rejected, total_documents_withdrawn,
            avg_cycle_days, median_cycle_days, p90_cycle_days,
            stage_metrics, by_brand, by_therapy, by_country, by_content_type, by_reviewer,
            bottleneck_stage, bottleneck_avg_days
       FROM velocity_snapshots WHERE period_type = 'monthly'`,
  );
  // node-postgres hands a `date` column back as a JS Date, not a string, so
  // String(...).slice(0,10) would yield "Sun Mar 01 2026" and never match a
  // YYYY-MM-DD key. Normalise both shapes.
  const byMonth = new Map(snapshots.map((s) => [dateKey(s.snapshot_date), s]));

  const points: VelocityTrendPoint[] = [];
  for (let i = months - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    const key = monthStart(d);
    const snap = byMonth.get(key);
    if (snap) {
      points.push({
        month: key,
        documents_created: snap.total_documents_created,
        documents_approved: snap.total_documents_approved,
        avg_cycle_days: snap.avg_cycle_days,
        median_cycle_days: snap.median_cycle_days,
        p90_cycle_days: snap.p90_cycle_days,
        bottleneck_stage: snap.bottleneck_stage,
        source: "snapshot",
      });
      continue;
    }
    const live = await computeVelocityMetrics(db, tenantId, key, monthEnd(d));
    points.push({
      month: key,
      documents_created: live.totals.documents_created,
      documents_approved: live.totals.documents_approved,
      avg_cycle_days: live.cycle_time.avg_days,
      median_cycle_days: live.cycle_time.median_days,
      p90_cycle_days: live.cycle_time.p90_days,
      bottleneck_stage: live.bottleneck.slowest_stage?.stage_name ?? null,
      source: "live",
    });
  }
  return points;
}

export type CompareDimension = "brand" | "therapy" | "country" | "content_type" | "reviewer";

/** One dimension's breakdown, for the comparison table's dimension toggle. */
export async function compareVelocity(
  db: Db,
  tenantId: number,
  dimension: CompareDimension,
  dateFrom: string,
  dateTo: string,
): Promise<{ dimension: CompareDimension; rows: DimensionMetric[] | ReviewerMetric[] }> {
  const m = await computeVelocityMetrics(db, tenantId, dateFrom, dateTo);
  switch (dimension) {
    case "brand": return { dimension, rows: m.by_brand };
    case "therapy": return { dimension, rows: m.by_therapy };
    case "country": return { dimension, rows: m.by_country };
    case "content_type": return { dimension, rows: m.by_content_type };
    case "reviewer": return { dimension, rows: m.by_reviewer };
  }
}
