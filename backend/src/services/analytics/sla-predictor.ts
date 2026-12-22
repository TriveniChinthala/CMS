/**
 * Predictive SLA Forecasting — Innovation Feature 3.
 *
 * A STATISTICAL model, not an AI/LLM call. For an in-flight document it asks:
 * "given how long comparable documents have historically spent in each of the
 * stages this one still has to pass through, when will it actually land, and is
 * that before or after its SLA deadline?"
 *
 * Method
 *   1. Find when the document entered its current stage and how long it has
 *      already been sitting there (working days).
 *   2. Walk the remaining stages on the happy path — every stage in the
 *      lifecycle with a higher order_index, up to and including the one that
 *      issues the approval code.
 *   3. Estimate each stage's duration from historical COMPLETED occupancies of
 *      that stage, narrowed to comparable documents (same content type + brand
 *      + country) and progressively widened when there is too little matching
 *      history. The median is used rather than the mean: one document that sat
 *      in Legal for four months should not move everyone else's forecast.
 *   4. Project forward from today across working days using the document's own
 *      country calendar (the same machinery expiry.ts uses).
 *   5. Compare to the SLA deadline and classify.
 *
 * EXCLUSIONS (see velocity-engine.ts for the full rationale):
 *   - parallel-review sub-decisions (`parallel_assignment_id IS NOT NULL`) are
 *     not stage moves and never define an entry or exit;
 *   - emergency-bypass transitions (`is_emergency_bypass`) ARE stage moves but
 *     are an admin force-advance. They are excluded from the historical
 *     training data — a forecast built on "an admin can always skip this
 *     stage in an afternoon" would predict a completion date nobody should
 *     plan around.
 */

import type { Db } from "../../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../../db/pg/tenantDb.js";
import { logger } from "../../lib/logger.js";
import {
  addWorkingDays,
  computeWorkingDaysRemaining,
  getHolidaysForCalendar,
  findCalendarIdForDocument,
} from "../expiry.js";
import { effectiveSlaDays } from "../taskPriority.js";
import { median, parseStamp } from "./velocity-engine.js";
import { normalizeCountry, isComparativeClaim } from "./risk-scorer.js";

// ---------------------------------------------------------------------------
// Tunables — all in one place so the model is auditable.
// ---------------------------------------------------------------------------

/** Below this many historical occupancies, widen the comparison population. */
const MIN_SAMPLE = 5;

/** Confidence bands by the sample size actually used. */
const CONFIDENCE_LOW = 0.3;    // < 5 comparable historical documents
const CONFIDENCE_MEDIUM = 0.6; // 5-20
const CONFIDENCE_HIGH = 0.85;  // 20+

/**
 * Last-resort per-stage estimate (working days) when a stage has neither
 * history nor a configured SLA. Three days matches the lifecycle default
 * (`lifecycles.default_sla_days`) this codebase already backfills.
 */
const FALLBACK_STAGE_DAYS = 3;

/**
 * Risk bands, expressed as working days of slack between the predicted
 * completion date and the SLA deadline (positive = predicted to finish early).
 * The spec did not pin exact thresholds; these are chosen so that "at_risk"
 * fires while there is still time to act, and documented here rather than
 * scattered through the code.
 */
const RISK_BANDS = {
  /** >= 2 working days of slack. */
  onTrack: 2,
  /** >= 0 working days of slack (will just about make it). */
  atRisk: 0,
  /** Predicted to overrun by no more than 3 working days. */
  likelyMiss: -3,
} as const;

export type SlaRiskLevel = "on_track" | "at_risk" | "likely_miss" | "will_miss" | "unknown";

export interface SlaRiskFactor {
  code: string;
  severity: "info" | "warning" | "critical";
  detail: string;
}

export interface SlaPrediction {
  document_id: number;
  current_stage_id: number | null;
  current_stage_name: string | null;
  /** Working days already spent in the current stage. */
  days_in_current_stage: number | null;
  predicted_completion_date: string | null;
  predicted_days_remaining: number | null;
  sla_deadline: string | null;
  /** Working days of slack: positive = early, negative = late. */
  slack_days: number | null;
  risk_level: SlaRiskLevel;
  risk_factors: SlaRiskFactor[];
  confidence: number | null;
  computed_at: string;
  /** Per-stage detail, so the UI can explain the projection. */
  remaining_stages: Array<{
    stage_id: number;
    stage_name: string;
    estimated_days: number;
    sample_size: number;
    basis: "matched" | "brand" | "content_type" | "stage" | "sla" | "fallback";
  }>;
}

// ---------------------------------------------------------------------------
// Row shapes
// ---------------------------------------------------------------------------

interface PredictDocRow {
  id: number;
  lifecycle_id: number;
  current_stage_id: number;
  created_at: string;
  brand_id: number | null;
  document_type_id: number | null;
  target_country: string | null;
  countries_json: string | null;
  priority: string | null;
  assigned_user_id: number | null;
  expiry_calendar_id: number | null;
}

interface PredictStageRow {
  id: number;
  name: string;
  order_index: number;
  sla_days: number | null;
  issues_approval_code: number;
  sla_urgent_multiplier: number | null;
  sla_high_multiplier: number | null;
}

interface OccupancyRow {
  document_id: number;
  brand_id: number | null;
  document_type_id: number | null;
  target_country: string | null;
  countries_json: string | null;
  entered_at: string;
  left_at: string;
  exit_was_bypass: boolean;
  exit_was_send_back: boolean;
}

// ---------------------------------------------------------------------------
// Historical occupancies for one stage
// ---------------------------------------------------------------------------

/**
 * Every COMPLETED occupancy of `stageId` across the tenant's history.
 *
 * A self-join on document_transitions picks each entry row and the very next
 * real transition for the same document. `parallel_assignment_id IS NULL` on
 * BOTH sides is what keeps parallel sub-decisions from inventing phantom
 * entries and zero-length exits.
 */
async function loadStageOccupancies(tdb: TenantDb, stageId: number): Promise<OccupancyRow[]> {
  return tdb.all<OccupancyRow>(
    `SELECT entry.document_id,
            d.brand_id, d.document_type_id, d.target_country, d.countries_json,
            entry.performed_at AS entered_at,
            exitt.performed_at AS left_at,
            exitt.is_emergency_bypass AS exit_was_bypass,
            CASE WHEN tr.action_type = 'send_back' OR sto.order_index < sfrom.order_index
                 THEN true ELSE false END AS exit_was_send_back
       FROM document_transitions entry
       JOIN documents d ON d.id = entry.document_id
       JOIN document_transitions exitt
         ON exitt.document_id = entry.document_id
        AND exitt.from_stage_id = entry.to_stage_id
        AND exitt.parallel_assignment_id IS NULL
        AND exitt.performed_at > entry.performed_at
       JOIN transitions tr ON tr.id = exitt.transition_id
       JOIN stages sfrom ON sfrom.id = exitt.from_stage_id
       JOIN stages sto ON sto.id = exitt.to_stage_id
      WHERE entry.to_stage_id = ?
        AND entry.parallel_assignment_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM document_transitions mid
           WHERE mid.document_id = entry.document_id
             AND mid.parallel_assignment_id IS NULL
             AND mid.performed_at > entry.performed_at
             AND mid.performed_at < exitt.performed_at
        )`,
    [stageId],
  );
}

interface StageEstimate {
  days: number;
  sampleSize: number;
  basis: SlaPrediction["remaining_stages"][number]["basis"];
}

/**
 * Median historical duration for a stage, narrowed to comparable documents and
 * progressively widened when the matched population is too small:
 *   content type + brand + country  ->  content type + brand  ->  content type
 *   ->  every document that passed through the stage  ->  the stage's SLA
 *   ->  FALLBACK_STAGE_DAYS.
 */
function estimateStageDuration(
  occupancies: OccupancyRow[],
  durations: Map<number, number>,   // occupancy row index -> working days
  subject: { brandId: number | null; documentTypeId: number | null; countries: string[] },
  stage: PredictStageRow,
): StageEstimate {
  // Bypassed exits never enter the model: they measure an admin override, not
  // a review. (They are still visible in raw activity and audit surfaces.)
  const usable = occupancies
    .map((o, i) => ({ o, days: durations.get(i) }))
    .filter((x): x is { o: OccupancyRow; days: number } => x.days != null && !x.o.exit_was_bypass);

  const sameCountry = (o: OccupancyRow) => {
    if (subject.countries.length === 0) return true;
    const theirs = occupancyCountries(o);
    return theirs.some((c) => subject.countries.includes(c));
  };

  const tiers: Array<{ basis: StageEstimate["basis"]; rows: typeof usable }> = [
    {
      basis: "matched",
      rows: usable.filter((x) =>
        subject.documentTypeId != null && x.o.document_type_id === subject.documentTypeId &&
        subject.brandId != null && x.o.brand_id === subject.brandId &&
        sameCountry(x.o)),
    },
    {
      basis: "brand",
      rows: usable.filter((x) =>
        subject.documentTypeId != null && x.o.document_type_id === subject.documentTypeId &&
        subject.brandId != null && x.o.brand_id === subject.brandId),
    },
    {
      basis: "content_type",
      rows: usable.filter((x) =>
        subject.documentTypeId != null && x.o.document_type_id === subject.documentTypeId),
    },
    { basis: "stage", rows: usable },
  ];

  for (const tier of tiers) {
    if (tier.rows.length >= MIN_SAMPLE) {
      return { days: median(tier.rows.map((r) => r.days))!, sampleSize: tier.rows.length, basis: tier.basis };
    }
  }
  // Nothing met the minimum. Use the broadest population if it has ANY data at
  // all — a weak estimate beats no estimate — and report the real sample size
  // so confidence reflects it.
  if (usable.length > 0) {
    return { days: median(usable.map((r) => r.days))!, sampleSize: usable.length, basis: "stage" };
  }
  if (stage.sla_days != null) {
    return { days: stage.sla_days, sampleSize: 0, basis: "sla" };
  }
  return { days: FALLBACK_STAGE_DAYS, sampleSize: 0, basis: "fallback" };
}

function occupancyCountries(o: Pick<OccupancyRow, "target_country" | "countries_json">): string[] {
  const out = new Set<string>();
  const primary = normalizeCountry(o.target_country);
  if (primary) out.add(primary);
  if (o.countries_json) {
    try {
      const arr = JSON.parse(o.countries_json) as unknown;
      if (Array.isArray(arr)) for (const c of arr) {
        const n = normalizeCountry(String(c));
        if (n) out.add(n);
      }
    } catch { /* ignore */ }
  }
  return [...out];
}

function confidenceFor(sampleSize: number): number {
  if (sampleSize >= 20) return CONFIDENCE_HIGH;
  if (sampleSize >= MIN_SAMPLE) return CONFIDENCE_MEDIUM;
  return CONFIDENCE_LOW;
}

export function classifyRisk(slackDays: number | null): SlaRiskLevel {
  if (slackDays == null) return "unknown";
  if (slackDays >= RISK_BANDS.onTrack) return "on_track";
  if (slackDays >= RISK_BANDS.atRisk) return "at_risk";
  if (slackDays >= RISK_BANDS.likelyMiss) return "likely_miss";
  return "will_miss";
}

// ---------------------------------------------------------------------------
// The prediction
// ---------------------------------------------------------------------------

export async function predictSLAOutcome(
  db: Db,
  documentId: number,
  tenantId: number,
  now: Date = new Date(),
): Promise<SlaPrediction> {
  const tdb = getTenantDb(db, tenantId);
  const doc = await tdb.get<PredictDocRow>(
    `SELECT id, lifecycle_id, current_stage_id, created_at, brand_id, document_type_id,
            target_country, countries_json, priority, assigned_user_id, expiry_calendar_id
       FROM documents WHERE id = ?`,
    [documentId],
  );
  if (!doc) throw new Error(`document ${documentId} not found`);

  const stages = await tdb.all<PredictStageRow>(
    `SELECT id, name, order_index, sla_days, issues_approval_code,
            sla_urgent_multiplier, sla_high_multiplier
       FROM stages WHERE lifecycle_id = ? ORDER BY order_index, id`,
    [doc.lifecycle_id],
  );
  const currentStage = stages.find((s) => s.id === doc.current_stage_id) ?? null;
  const computedAt = now.toISOString();

  const empty = (level: SlaRiskLevel, factors: SlaRiskFactor[]): SlaPrediction => ({
    document_id: documentId,
    current_stage_id: doc.current_stage_id,
    current_stage_name: currentStage?.name ?? null,
    days_in_current_stage: null,
    predicted_completion_date: null,
    predicted_days_remaining: null,
    sla_deadline: null,
    slack_days: null,
    risk_level: level,
    risk_factors: factors,
    confidence: null,
    computed_at: computedAt,
    remaining_stages: [],
  });

  if (!currentStage) return empty("unknown", []);

  // A document already at the approval stage has nothing left to forecast.
  if (currentStage.issues_approval_code === 1) {
    return empty("on_track", [{
      code: "already_approved",
      severity: "info",
      detail: "Document has reached its approval stage — nothing left to forecast.",
    }]);
  }

  // --- Calendar -------------------------------------------------------------
  const calendarId = doc.expiry_calendar_id ?? (await findCalendarIdForDocument(tdb, documentId));
  const holidays = calendarId ? await getHolidaysForCalendar(tdb, calendarId) : new Set<string>();

  // --- Where are we now? ----------------------------------------------------
  const entry = await tdb.get<{ performed_at: string }>(
    `SELECT MAX(performed_at) AS performed_at
       FROM document_transitions
      WHERE document_id = ? AND to_stage_id = ? AND parallel_assignment_id IS NULL`,
    [documentId, doc.current_stage_id],
  );
  // A document that has never transitioned is still sitting in the stage it
  // was created in, so creation time is the correct stage-entry time.
  const enteredAt = parseStamp(entry?.performed_at) ?? parseStamp(doc.created_at);
  if (!enteredAt) return empty("unknown", []);
  const daysInCurrentStage = Math.max(0, computeWorkingDaysRemaining(enteredAt, now, holidays));

  // --- Remaining path -------------------------------------------------------
  // The happy path: every stage ahead of the current one up to and including
  // the approval stage. Send-backs are not modelled as extra loops — they show
  // up instead as a risk FACTOR, because predicting "this will probably be
  // rejected once" would double-count the same uncertainty the reviewer is
  // being warned about.
  const approvalStage = stages.find((s) => s.issues_approval_code === 1) ?? null;
  // The forecast is "when does this REACH approval". The approval stage itself
  // is the finish line, not another queue to sit in, so its own duration is
  // excluded — including it would add a phantom stage's worth of days to every
  // prediction. When no stage issues an approval code the last stage in the
  // lifecycle is the finish line instead, and is excluded for the same reason.
  const pathEnd = approvalStage?.order_index ?? stages[stages.length - 1]!.order_index;
  const ahead = stages.filter(
    (s) => s.order_index > currentStage.order_index && s.order_index < pathEnd,
  );
  const toEstimate = [currentStage, ...ahead];

  const subject = {
    brandId: doc.brand_id,
    documentTypeId: doc.document_type_id,
    countries: occupancyCountries(doc),
  };

  const remaining: SlaPrediction["remaining_stages"] = [];
  let totalRemainingDays = 0;
  let smallestSample = Number.POSITIVE_INFINITY;
  let currentStageEstimate: StageEstimate | null = null;

  for (const stage of toEstimate) {
    const occupancies = await loadStageOccupancies(tdb, stage.id);
    const durations = new Map<number, number>();
    for (let i = 0; i < occupancies.length; i++) {
      const o = occupancies[i]!;
      const a = parseStamp(o.entered_at);
      const b = parseStamp(o.left_at);
      if (!a || !b) continue;
      const days = computeWorkingDaysRemaining(a, b, holidays);
      if (days >= 0) durations.set(i, days);
    }
    const est = estimateStageDuration(occupancies, durations, subject, stage);
    smallestSample = Math.min(smallestSample, est.sampleSize);

    let contribution: number;
    if (stage.id === currentStage.id) {
      currentStageEstimate = est;
      // Credit the time already served in this stage.
      contribution = Math.max(0, est.days - daysInCurrentStage);
    } else {
      contribution = est.days;
    }
    totalRemainingDays += contribution;
    remaining.push({
      stage_id: stage.id,
      stage_name: stage.name,
      estimated_days: round1(contribution),
      sample_size: est.sampleSize,
      basis: est.basis,
    });
  }
  totalRemainingDays = round1(totalRemainingDays);

  const predictedCompletion = addWorkingDays(now, Math.ceil(totalRemainingDays), holidays);

  // --- SLA deadline ---------------------------------------------------------
  // Measured from when the document entered its CURRENT stage: the SLA budget
  // for stages already cleared is spent and is not recoverable. Each stage's
  // budget is the priority-adjusted SLA (migration 051), so an urgent document
  // is judged against the compressed deadline the rest of the product shows.
  let slaBudget = 0;
  let anySla = false;
  for (const stage of toEstimate) {
    const days = effectiveSlaDays(
      {
        sla_days: stage.sla_days,
        sla_urgent_multiplier: stage.sla_urgent_multiplier,
        sla_high_multiplier: stage.sla_high_multiplier,
      },
      doc.priority,
    );
    if (days != null) { slaBudget += days; anySla = true; }
  }
  const slaDeadline = anySla ? addWorkingDays(enteredAt, slaBudget, holidays) : null;
  const slack = slaDeadline
    ? computeWorkingDaysRemaining(predictedCompletion, slaDeadline, holidays)
    : null;
  const riskLevel = classifyRisk(slack);

  // --- Why -----------------------------------------------------------------
  const factors = await buildRiskFactors(tdb, {
    doc, currentStage, currentStageEstimate, daysInCurrentStage, holidays, slack,
  });

  return {
    document_id: documentId,
    current_stage_id: doc.current_stage_id,
    current_stage_name: currentStage.name,
    days_in_current_stage: daysInCurrentStage,
    predicted_completion_date: predictedCompletion.toISOString().slice(0, 10),
    predicted_days_remaining: totalRemainingDays,
    sla_deadline: slaDeadline ? slaDeadline.toISOString().slice(0, 10) : null,
    slack_days: slack,
    risk_level: riskLevel,
    risk_factors: factors,
    confidence: confidenceFor(Number.isFinite(smallestSample) ? smallestSample : 0),
    computed_at: computedAt,
    remaining_stages: remaining,
  };
}

async function buildRiskFactors(
  tdb: TenantDb,
  ctx: {
    doc: PredictDocRow;
    currentStage: PredictStageRow;
    currentStageEstimate: StageEstimate | null;
    daysInCurrentStage: number;
    holidays: Set<string>;
    slack: number | null;
  },
): Promise<SlaRiskFactor[]> {
  const factors: SlaRiskFactor[] = [];
  const { doc, currentStage, currentStageEstimate, daysInCurrentStage } = ctx;

  // 1. Current stage already past its historical average.
  if (currentStageEstimate && currentStageEstimate.sampleSize > 0 &&
      daysInCurrentStage > currentStageEstimate.days) {
    factors.push({
      code: "stage_overrunning",
      severity: daysInCurrentStage > currentStageEstimate.days * 2 ? "critical" : "warning",
      detail: `Already ${daysInCurrentStage} working day${daysInCurrentStage === 1 ? "" : "s"} in ${currentStage.name}, against a historical median of ${currentStageEstimate.days}.`,
    });
  }

  // 2. Current stage already past its configured SLA.
  const stageSla = effectiveSlaDays(
    {
      sla_days: currentStage.sla_days,
      sla_urgent_multiplier: currentStage.sla_urgent_multiplier,
      sla_high_multiplier: currentStage.sla_high_multiplier,
    },
    doc.priority,
  );
  if (stageSla != null && daysInCurrentStage > stageSla) {
    factors.push({
      code: "stage_sla_breached",
      severity: "critical",
      detail: `${currentStage.name} SLA of ${stageSla} working days is already breached by ${daysInCurrentStage - stageSla}.`,
    });
  }

  // 3. Assigned reviewer's historical pace at this stage.
  if (doc.assigned_user_id != null) {
    const pace = await reviewerPace(tdb, doc.assigned_user_id, currentStage.id, ctx.holidays);
    if (pace && pace.sampleSize >= 3) {
      const stageMedian = currentStageEstimate?.days ?? null;
      if (stageMedian != null && pace.medianDays > stageMedian * 1.25) {
        factors.push({
          code: "reviewer_pace",
          severity: "warning",
          detail: `Assigned reviewer's median turnaround at ${currentStage.name} is ${pace.medianDays} working days against a stage median of ${stageMedian}.`,
        });
      } else if (stageMedian != null && pace.medianDays < stageMedian * 0.75) {
        factors.push({
          code: "reviewer_pace",
          severity: "info",
          detail: `Assigned reviewer clears ${currentStage.name} faster than average (${pace.medianDays} vs ${stageMedian} working days).`,
        });
      }
    }
  }

  // 4. Claim volume and comparative claims.
  const claims = await tdb.all<{ claim_type: string; claim_text: string }>(
    `SELECT c.claim_type, c.claim_text
       FROM document_claims dc JOIN claims c ON c.id = dc.claim_id
      WHERE dc.document_id = ?`,
    [doc.id],
  );
  if (claims.length >= 8) {
    factors.push({
      code: "high_claim_count",
      severity: "warning",
      detail: `${claims.length} linked claims — every one needs substantiation review.`,
    });
  }
  const comparative = claims.filter(isComparativeClaim);
  if (comparative.length > 0) {
    factors.push({
      code: "comparative_claims",
      severity: "warning",
      detail: `${comparative.length} comparative claim${comparative.length === 1 ? "" : "s"} — head-to-head claims attract the longest review.`,
    });
  }

  // 5. Historical rejection rate at this stage for this content type.
  if (doc.document_type_id != null) {
    const rate = await stageRejectionRate(tdb, currentStage.id, doc.document_type_id);
    if (rate && rate.total >= 3 && rate.pct >= 30) {
      factors.push({
        code: "stage_rejection_history",
        severity: rate.pct >= 50 ? "critical" : "warning",
        detail: `${rate.pct}% of comparable documents were sent back from ${currentStage.name} (${rate.rejected} of ${rate.total}) — a send-back would add a full extra loop.`,
      });
    }
  }

  if (factors.length === 0) {
    factors.push({
      code: "no_concerns",
      severity: "info",
      detail: "No historical or workload signal suggests this document will overrun.",
    });
  }
  return factors;
}

async function reviewerPace(
  tdb: TenantDb,
  userId: number,
  stageId: number,
  holidays: Set<string>,
): Promise<{ medianDays: number; sampleSize: number } | null> {
  const rows = await tdb.all<{ entered_at: string; left_at: string }>(
    `SELECT entry.performed_at AS entered_at, exitt.performed_at AS left_at
       FROM document_transitions entry
       JOIN document_transitions exitt
         ON exitt.document_id = entry.document_id
        AND exitt.from_stage_id = entry.to_stage_id
        AND exitt.parallel_assignment_id IS NULL
        AND exitt.performed_at > entry.performed_at
      WHERE entry.to_stage_id = ?
        AND entry.parallel_assignment_id IS NULL
        AND exitt.performed_by = ?
        AND exitt.is_emergency_bypass = false
        AND NOT EXISTS (
          SELECT 1 FROM document_transitions mid
           WHERE mid.document_id = entry.document_id
             AND mid.parallel_assignment_id IS NULL
             AND mid.performed_at > entry.performed_at
             AND mid.performed_at < exitt.performed_at
        )`,
    [stageId, userId],
  );
  const days: number[] = [];
  for (const r of rows) {
    const a = parseStamp(r.entered_at);
    const b = parseStamp(r.left_at);
    if (!a || !b) continue;
    const d = computeWorkingDaysRemaining(a, b, holidays);
    if (d >= 0) days.push(d);
  }
  if (days.length === 0) return null;
  return { medianDays: median(days)!, sampleSize: days.length };
}

async function stageRejectionRate(
  tdb: TenantDb,
  stageId: number,
  documentTypeId: number,
): Promise<{ pct: number; rejected: number; total: number } | null> {
  const row = await tdb.get<{ total: number; rejected: number }>(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN tr.action_type = 'send_back' OR sto.order_index < sfrom.order_index
                     THEN 1 ELSE 0 END) AS rejected
       FROM document_transitions dt
       JOIN documents d ON d.id = dt.document_id
       JOIN transitions tr ON tr.id = dt.transition_id
       JOIN stages sfrom ON sfrom.id = dt.from_stage_id
       JOIN stages sto ON sto.id = dt.to_stage_id
      WHERE dt.from_stage_id = ?
        AND dt.parallel_assignment_id IS NULL
        AND dt.is_emergency_bypass = false
        AND d.document_type_id = ?`,
    [stageId, documentTypeId],
  );
  const total = Number(row?.total ?? 0);
  if (total === 0) return null;
  const rejected = Number(row?.rejected ?? 0);
  return { pct: Math.round((rejected / total) * 100), rejected, total };
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

// ---------------------------------------------------------------------------
// Persistence + batch
// ---------------------------------------------------------------------------

export async function storePrediction(
  db: Db,
  tenantId: number,
  p: SlaPrediction,
): Promise<void> {
  const tdb = getTenantDb(db, tenantId);
  // `? IS NULL` with a genuinely null bound value throws "could not determine
  // data type of parameter" on this driver, so the nullable date columns are
  // branched in the SQL string rather than bound as NULL through a CAST.
  const completionSql = p.predicted_completion_date ? "CAST(? AS date)" : "NULL";
  const deadlineSql = p.sla_deadline ? "CAST(? AS date)" : "NULL";
  const params: unknown[] = [p.document_id, p.current_stage_id];
  if (p.predicted_completion_date) params.push(p.predicted_completion_date);
  params.push(p.predicted_days_remaining);
  if (p.sla_deadline) params.push(p.sla_deadline);
  params.push(p.risk_level, JSON.stringify(p.risk_factors), p.confidence);

  await tdb.run(
    `INSERT INTO sla_predictions
       (document_id, current_stage_id, predicted_completion_date, predicted_days_remaining,
        sla_deadline, risk_level, risk_factors, confidence)
     VALUES (?, ?, ${completionSql}, ?, ${deadlineSql}, ?, CAST(? AS jsonb), ?)`,
    params,
  );
}

/** The most recent stored prediction for a document, if any. */
export async function getLatestPrediction(
  tdb: TenantDb,
  documentId: number,
): Promise<StoredPrediction | undefined> {
  return tdb.get<StoredPrediction>(
    `SELECT id, document_id, current_stage_id,
            TO_CHAR(predicted_completion_date, 'YYYY-MM-DD') AS predicted_completion_date,
            predicted_days_remaining,
            TO_CHAR(sla_deadline, 'YYYY-MM-DD') AS sla_deadline,
            risk_level, risk_factors, confidence, computed_at
       FROM sla_predictions
      WHERE document_id = ?
      ORDER BY computed_at DESC, id DESC
      LIMIT 1`,
    [documentId],
  );
}

export interface StoredPrediction {
  id: number;
  document_id: number;
  current_stage_id: number | null;
  predicted_completion_date: string | null;
  predicted_days_remaining: number | null;
  sla_deadline: string | null;
  risk_level: SlaRiskLevel;
  risk_factors: unknown;
  confidence: number | null;
  computed_at: string;
}

/**
 * Every document that is neither at an approval stage nor disabled — the set
 * the nightly batch forecasts.
 */
export async function listInFlightDocumentIds(tdb: TenantDb): Promise<number[]> {
  const rows = await tdb.all<{ id: number }>(
    `SELECT d.id FROM documents d
       JOIN stages s ON s.id = d.current_stage_id
      WHERE d.is_disabled = 0 AND s.issues_approval_code = 0
      ORDER BY d.id`,
  );
  return rows.map((r) => r.id);
}

/**
 * Nightly batch across every tenant. Per-document failures are logged and
 * skipped — one unparseable document must not cost the whole night's forecast.
 * Returns the number of predictions written.
 */
export async function predictAllInFlightDocuments(db: Db, now: Date = new Date()): Promise<number> {
  const tenants = await db.all<{ id: number }>("SELECT id FROM tenants WHERE status = 'active'");
  let written = 0;
  for (const t of tenants) {
    const tdb = getTenantDb(db, t.id);
    let ids: number[];
    try {
      ids = await listInFlightDocumentIds(tdb);
    } catch (e) {
      logger.error({ err: (e as Error).message, tenantId: t.id }, "sla-forecast: tenant scan failed");
      continue;
    }
    for (const id of ids) {
      try {
        const p = await predictSLAOutcome(db, id, t.id, now);
        await storePrediction(db, t.id, p);
        written += 1;
      } catch (e) {
        logger.warn(
          { err: (e as Error).message, documentId: id, tenantId: t.id },
          "sla-forecast: prediction failed for document",
        );
      }
    }
    try {
      await prunePredictions(db, t.id);
    } catch (e) {
      logger.warn({ err: (e as Error).message, tenantId: t.id }, "sla-forecast: prune failed");
    }
  }
  return written;
}

/**
 * Keep the history bounded: drop superseded predictions older than 90 days.
 * The newest row per document is always kept, however old it is, so a document
 * that has not moved in six months still has a forecast to show.
 */
export async function prunePredictions(db: Db, tenantId: number, retainDays = 90): Promise<number> {
  const tdb = getTenantDb(db, tenantId);
  const result = await tdb.run(
    `DELETE FROM sla_predictions p
      WHERE p.computed_at < now() - CAST(? AS interval)
        AND EXISTS (
          SELECT 1 FROM sla_predictions newer
           WHERE newer.document_id = p.document_id
             AND newer.computed_at > p.computed_at
        )`,
    [`${retainDays} days`],
  );
  return result.changes ?? 0;
}

// ---------------------------------------------------------------------------
// Forecast summaries (the Insights widget)
// ---------------------------------------------------------------------------

export interface ForecastRow {
  document_id: number;
  document_number: string;
  title: string;
  current_stage_id: number | null;
  current_stage_name: string | null;
  assigned_user_id: number | null;
  assigned_user_name: string | null;
  priority: string | null;
  predicted_completion_date: string | null;
  predicted_days_remaining: number | null;
  sla_deadline: string | null;
  risk_level: SlaRiskLevel;
  risk_factors: unknown;
  confidence: number | null;
  computed_at: string;
}

export interface SlaForecastSummary {
  counts: Record<SlaRiskLevel, number>;
  total: number;
  predictions: ForecastRow[];
}

const RISK_ORDER: SlaRiskLevel[] = ["will_miss", "likely_miss", "at_risk", "on_track", "unknown"];

/**
 * Latest prediction per in-flight document. A LATERAL-free formulation
 * (`computed_at = (SELECT MAX(...))`) is used because tenantDb's AST rewriter
 * handles correlated scalar subqueries but not LATERAL joins.
 */
export async function getSlaForecast(tdb: TenantDb): Promise<SlaForecastSummary> {
  const rows = await tdb.all<ForecastRow>(
    `SELECT p.document_id, d.document_number, d.title,
            p.current_stage_id,
            (SELECT s.name FROM stages s WHERE s.id = p.current_stage_id) AS current_stage_name,
            d.assigned_user_id,
            (SELECT COALESCE(u.name, u.email) FROM users u WHERE u.id = d.assigned_user_id) AS assigned_user_name,
            d.priority,
            TO_CHAR(p.predicted_completion_date, 'YYYY-MM-DD') AS predicted_completion_date,
            p.predicted_days_remaining,
            TO_CHAR(p.sla_deadline, 'YYYY-MM-DD') AS sla_deadline,
            p.risk_level, p.risk_factors, p.confidence, p.computed_at
       FROM sla_predictions p
       JOIN documents d ON d.id = p.document_id
       JOIN stages st ON st.id = d.current_stage_id
      WHERE d.is_disabled = 0
        AND st.issues_approval_code = 0
        AND p.computed_at = (
          SELECT MAX(p2.computed_at) FROM sla_predictions p2 WHERE p2.document_id = p.document_id
        )`,
  );

  const counts: Record<SlaRiskLevel, number> = {
    on_track: 0, at_risk: 0, likely_miss: 0, will_miss: 0, unknown: 0,
  };
  for (const r of rows) counts[r.risk_level] = (counts[r.risk_level] ?? 0) + 1;

  return {
    counts,
    total: rows.length,
    predictions: rows.sort(byUrgency),
  };
}

/** Only the documents that are not on track, most urgent first. */
export async function getAtRiskForecast(tdb: TenantDb): Promise<ForecastRow[]> {
  const { predictions } = await getSlaForecast(tdb);
  return predictions.filter((p) => p.risk_level !== "on_track");
}

function byUrgency(a: ForecastRow, b: ForecastRow): number {
  const ra = RISK_ORDER.indexOf(a.risk_level);
  const rb = RISK_ORDER.indexOf(b.risk_level);
  if (ra !== rb) return ra - rb;
  // Within a band, the soonest deadline is the most urgent.
  const da = a.sla_deadline ?? "9999-12-31";
  const db2 = b.sla_deadline ?? "9999-12-31";
  if (da !== db2) return da < db2 ? -1 : 1;
  return a.document_id - b.document_id;
}
