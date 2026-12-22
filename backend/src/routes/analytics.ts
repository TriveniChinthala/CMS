/**
 * /api/analytics — the innovation analytics surface.
 *
 * Deliberately separate from routes/insights.ts: Insights is the existing
 * operational dashboard with its own filter-bar/adoption machinery, and these
 * endpoints are read-only aggregates over new tables. Keeping them apart means
 * neither surface's query shapes constrain the other.
 *
 * Note on mounting order (routes/index.ts): documentTranslationsRouter already
 * claims /analytics/translation-coverage at the top level and is mounted
 * BEFORE this router, so that path keeps its existing owner.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth.js";
import { db as rawDb } from "../db/pg/index.js";
import { getRiskDistribution } from "../services/analytics/risk-scorer.js";
import { getAiGeneratedStats } from "../services/ai/influence.js";
import { listActivity, ACTIVITY_EVENT_TYPES } from "../services/analytics/activity-logger.js";
import { getMissionControl, isPeriod } from "../services/analytics/mission-control.js";
import {
  findContentGaps,
  getReuseRate,
} from "../services/analytics/content-reuse-engine.js";
import {
  getSlaForecast,
  getAtRiskForecast,
} from "../services/analytics/sla-predictor.js";
import {
  computeVelocityMetrics,
  getVelocityTrend,
  compareVelocity,
  monthStart,
  monthEnd,
  type CompareDimension,
  type VelocityFilters,
} from "../services/analytics/velocity-engine.js";
import {
  BenchmarkError,
  comparePeriods,
  deleteBenchmark,
  evaluateBenchmarks,
  getReviewerWorkload,
  listBenchmarks,
  listMetrics,
  previousPeriodOf,
  setBenchmark,
} from "../services/analytics/standard-metrics.js";
import {
  getPendingQueue,
  getPublishingDashboard,
} from "../services/publishing/publishing-analytics.js";
import {
  getDocumentEngagement,
  getPerformanceReport,
} from "../services/publishing/tracking-service.js";
import { TEXT_ASSET_TYPES, type TextAssetStatus } from "../services/textAssets.js";
import { canRead, getUserRoleIds, isTenantAdmin, type DocumentRow } from "../services/document.js";
import { resolveEffectiveRoles } from "../services/delegation.js";
import { writeAudit } from "../services/audit.js";

const router: IRouter = Router();
router.use(requireUser);

// ---------------------------------------------------------------------------
// GET /api/analytics/risk-distribution — tenant-wide compliance-risk spread.
// ---------------------------------------------------------------------------
router.get("/risk-distribution", async (req: Request, res: Response) => {
  res.json(await getRiskDistribution(req.tenantDb!));
});

// ---------------------------------------------------------------------------
// Content velocity (Innovation Feature 2)
// ---------------------------------------------------------------------------

/**
 * CMS-304: the longest explicit from/to window, in days (inclusive). 366 is the
 * longest named period the UI offers (last_12_months / ytd, leap year
 * included); a longer window made previousPeriodOf return years like -009998.
 */
const MAX_RANGE_DAYS = 366;
const RANGE_MESSAGE =
  `from and to must be real dates (YYYY-MM-DD), from on or before to, at most ${MAX_RANGE_DAYS} days apart.`;

/** A real calendar day in YYYY-MM-DD (2026-02-31 and 2026-13-01 are not). */
function isCalendarDate(s: string | null): s is string {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const ms = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === s;
}

/** The one from/to check every analytics endpoint shares (CMS-304). */
function isValidRange(from: string | null, to: string | null): boolean {
  if (!isCalendarDate(from) || !isCalendarDate(to) || from > to) return false;
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 + 1;
  return days <= MAX_RANGE_DAYS;
}

/**
 * `period` accepts a named window (this_month / last_month / last_3_months /
 * last_6_months / last_12_months / ytd) or an explicit from/to pair.
 */
function resolvePeriod(req: Request): { from: string; to: string } | { error: string; message: string } {
  const fromQ = typeof req.query.from === "string" ? req.query.from : null;
  const toQ = typeof req.query.to === "string" ? req.query.to : null;
  if (fromQ || toQ) {
    if (!isValidRange(fromQ, toQ)) return { error: "invalid_date_range", message: RANGE_MESSAGE };
    return { from: fromQ!, to: toQ! };
  }
  const now = new Date();
  const period = typeof req.query.period === "string" ? req.query.period : "last_3_months";
  const backMonths = (n: number) =>
    monthStart(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - n, 1)));
  switch (period) {
    case "this_month": return { from: monthStart(now), to: monthEnd(now) };
    case "last_month": {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
      return { from: monthStart(d), to: monthEnd(d) };
    }
    case "last_6_months": return { from: backMonths(5), to: monthEnd(now) };
    case "last_12_months": return { from: backMonths(11), to: monthEnd(now) };
    case "ytd": return { from: `${now.getUTCFullYear()}-01-01`, to: monthEnd(now) };
    case "last_3_months":
    default: return { from: backMonths(2), to: monthEnd(now) };
  }
}

function resolveFilters(req: Request): VelocityFilters {
  const num = (v: unknown) => {
    const n = Number(v);
    return Number.isInteger(n) && n > 0 ? n : null;
  };
  return {
    brandId: num(req.query.brand_id),
    therapyAreaId: num(req.query.therapy_id),
    documentTypeId: num(req.query.content_type),
    countryCode: typeof req.query.country_code === "string" && req.query.country_code
      ? req.query.country_code
      : null,
  };
}

router.get("/velocity", async (req: Request, res: Response) => {
  const period = resolvePeriod(req);
  if ("error" in period) { res.status(400).json(period); return; }
  res.json(await computeVelocityMetrics(
    rawDb, req.tenantId!, period.from, period.to, resolveFilters(req),
  ));
});

router.get("/velocity/trend", async (req: Request, res: Response) => {
  const raw = Number(req.query.months);
  const months = Number.isInteger(raw) && raw >= 1 && raw <= 36 ? raw : 12;
  res.json({ months, points: await getVelocityTrend(rawDb, req.tenantId!, months) });
});

const COMPARE_DIMENSIONS: CompareDimension[] = ["brand", "therapy", "country", "content_type", "reviewer"];

router.get("/velocity/compare", async (req: Request, res: Response) => {
  const dimension = String(req.query.dimension ?? "brand") as CompareDimension;
  if (!COMPARE_DIMENSIONS.includes(dimension)) {
    res.status(400).json({ error: "invalid_dimension", allowed: COMPARE_DIMENSIONS });
    return;
  }
  const period = resolvePeriod(req);
  if ("error" in period) { res.status(400).json(period); return; }
  res.json({
    period,
    ...(await compareVelocity(rawDb, req.tenantId!, dimension, period.from, period.to)),
  });
});

// ---------------------------------------------------------------------------
// Standard Metrics Enhancement (Roadmap #70)
//
//   GET    /api/analytics/reviewer-workload  — who is holding what, and pace
//   GET    /api/analytics/period-comparison  — this window vs. the last one
//   GET    /api/analytics/benchmarks         — actual vs. tenant target
//   GET    /api/analytics/benchmarks/config  — the configured targets
//   PUT    /api/analytics/benchmarks/config  — set one (tenant admin)
//   DELETE /api/analytics/benchmarks/config/:metric
//
// Deliberately NOT here: content reuse rate. It already exists above, at
// /content-reuse, from the Smart Content Reuse feature — Roadmap #70 lists it
// among its four metrics, but three of the four were the real gap.
//
// These endpoints follow the mission-control precedent on scoping: tenant-
// scoped through req.tenantDb / req.tenantId, and within the tenant NOT
// brand-DAC filtered. They are an operations overview whose purpose is the
// cross-brand picture, and they expose counts, durations and reviewer names
// rather than document content. Reviewer workload deliberately names people —
// that is the metric — and it is the same information the team-queue surface
// already shows a manager, widened from one team to the tenant.
// ---------------------------------------------------------------------------

router.get("/reviewer-workload", async (req: Request, res: Response) => {
  const period = resolvePeriod(req);
  if ("error" in period) { res.status(400).json(period); return; }
  res.json(await getReviewerWorkload(
    rawDb, req.tenantDb!, req.tenantId!, period.from, period.to, resolveFilters(req),
  ));
});

/**
 * Two windows and their deltas.
 *
 * `compare_from` / `compare_to` name the baseline explicitly; omitting them
 * means "the equal-length period immediately before this one", which is the
 * case almost every caller wants and the one that is easiest to get subtly
 * wrong by hand.
 */
router.get("/period-comparison", async (req: Request, res: Response) => {
  const current = resolvePeriod(req);
  if ("error" in current) { res.status(400).json(current); return; }

  const cf = typeof req.query.compare_from === "string" ? req.query.compare_from : null;
  const ct = typeof req.query.compare_to === "string" ? req.query.compare_to : null;
  let previous: { from: string; to: string };
  if (cf || ct) {
    if (!isValidRange(cf, ct)) {
      res.status(400).json({ error: "invalid_compare_range", message: RANGE_MESSAGE.replace("from and to", "compare_from and compare_to") });
      return;
    }
    previous = { from: cf!, to: ct! };
  } else {
    previous = previousPeriodOf(current.from, current.to);
  }

  res.json(await comparePeriods(
    rawDb, req.tenantId!, current, previous, resolveFilters(req),
  ));
});

router.get("/benchmarks", async (req: Request, res: Response) => {
  const period = resolvePeriod(req);
  if ("error" in period) { res.status(400).json(period); return; }
  res.json({
    ...(await evaluateBenchmarks(
      rawDb, req.tenantDb!, req.tenantId!, period.from, period.to, resolveFilters(req),
    )),
    available_metrics: listMetrics(),
  });
});

router.get("/benchmarks/config", async (req: Request, res: Response) => {
  res.json({
    benchmarks: await listBenchmarks(req.tenantDb!),
    available_metrics: listMetrics(),
  });
});

/**
 * Setting a target is tenant-admin-only.
 *
 * Reading a benchmark is an ordinary analytics read, but WRITING one changes
 * what "on target" means for everybody in the tenant — including on any report
 * or dashboard that cites it. That is configuration, and configuration in this
 * application is tenant-admin work.
 */
async function requireAdmin(req: Request, res: Response): Promise<boolean> {
  const roleIds = await getUserRoleIds(req.tenantDb!, req.session.userId!);
  if (await isTenantAdmin(req.tenantDb!, roleIds)) return true;
  res.status(403).json({
    error: "forbidden",
    message: "Only a tenant administrator can change performance targets.",
  });
  return false;
}

router.put("/benchmarks/config", async (req: Request, res: Response) => {
  if (!(await requireAdmin(req, res))) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const benchmark = await setBenchmark(
      req.tenantDb!, req.session.userId!, body.metric_key, body.target_value, body.comparison,
    );
    void writeAudit(rawDb, {
      actorId: req.session.userId ?? null, actorType: "user", action: "analytics.benchmark.set",
      tenantId: req.tenantId ?? null, module: "analytics",
      targetType: "metric_benchmark", entityLabel: benchmark.metric_key,
      ipAddress: req.ip ?? null, userAgent: req.get("user-agent") ?? null, source: "api",
    });
    res.json({ benchmark });
  } catch (e) {
    if (e instanceof BenchmarkError) {
      res.status(400).json({ error: e.code, message: e.message });
      return;
    }
    req.log?.error({ err: (e as Error).message }, "setting a benchmark failed");
    res.status(500).json({ error: "set_benchmark_failed" });
  }
});

router.delete("/benchmarks/config/:metric", async (req: Request, res: Response) => {
  if (!(await requireAdmin(req, res))) return;
  try {
    await deleteBenchmark(req.tenantDb!, String(req.params.metric));
    void writeAudit(rawDb, {
      actorId: req.session.userId ?? null, actorType: "user", action: "analytics.benchmark.delete",
      tenantId: req.tenantId ?? null, module: "analytics",
      targetType: "metric_benchmark", entityLabel: String(req.params.metric),
      ipAddress: req.ip ?? null, userAgent: req.get("user-agent") ?? null, source: "api",
    });
    res.status(204).end();
  } catch (e) {
    if (e instanceof BenchmarkError) {
      res.status(e.code === "not_found" ? 404 : 400).json({ error: e.code, message: e.message });
      return;
    }
    req.log?.error({ err: (e as Error).message }, "deleting a benchmark failed");
    res.status(500).json({ error: "delete_benchmark_failed" });
  }
});

// ---------------------------------------------------------------------------
// Predictive SLA forecasting (Innovation Feature 3)
//
// Both endpoints read the STORED predictions written by the nightly batch —
// the model scans the full transition history per remaining stage and is far
// too heavy to run for every in-flight document on a dashboard render. The
// per-document endpoint (GET /api/documents/:id/sla-prediction) is the one
// place a fresh computation is offered.
// ---------------------------------------------------------------------------

router.get("/sla-forecast", async (req: Request, res: Response) => {
  res.json(await getSlaForecast(req.tenantDb!));
});

router.get("/sla-forecast/at-risk", async (req: Request, res: Response) => {
  res.json({ predictions: await getAtRiskForecast(req.tenantDb!) });
});

// ---------------------------------------------------------------------------
// Smart content reuse (Innovation Feature 5)
// ---------------------------------------------------------------------------

router.get("/content-gaps", async (req: Request, res: Response) => {
  const raw = req.query.country_codes;
  const codes = Array.isArray(raw) ? raw.map(String)
    : typeof raw === "string" && raw ? raw.split(",").map((s) => s.trim()).filter(Boolean)
    : undefined;
  res.json(await findContentGaps(req.tenantDb!, codes));
});

router.get("/content-reuse", async (req: Request, res: Response) => {
  const raw = Number(req.query.days);
  const days = Number.isInteger(raw) && raw >= 1 && raw <= 3650 ? raw : 365;
  res.json(await getReuseRate(req.tenantDb!, days));
});

// ---------------------------------------------------------------------------
// Mission Control (Innovation Feature 6)
//
// GET /api/analytics/mission-control          — the whole dashboard payload
// GET /api/analytics/mission-control/activity — the paginated, filterable feed
//
// Both are tenant-scoped through req.tenantDb, so a user can never see another
// tenant's operational picture. Within a tenant the dashboard is deliberately
// NOT brand-DAC filtered: it is an operations overview whose whole purpose is
// the cross-brand view, and it exposes counts, stage names and activity
// headlines rather than document content. Brand-scoped users following a link
// into a document still hit the normal canRead gate on arrival.
// ---------------------------------------------------------------------------

router.get("/mission-control", async (req: Request, res: Response) => {
  const period = isPeriod(req.query.period) ? req.query.period : "today";
  res.json(await getMissionControl(req.tenantDb!, period));
});

router.get("/mission-control/activity", async (req: Request, res: Response) => {
  const limitRaw = Number(req.query.limit);
  const beforeRaw = Number(req.query.before);
  const typesRaw = req.query.event_types;
  const eventTypes = Array.isArray(typesRaw) ? typesRaw.map(String)
    : typeof typesRaw === "string" && typesRaw ? typesRaw.split(",").map((t) => t.trim()).filter(Boolean)
    : undefined;
  const docRaw = Number(req.query.document_id);

  res.json({
    ...(await listActivity(req.tenantDb!, {
      limit: Number.isInteger(limitRaw) ? limitRaw : 50,
      before: Number.isInteger(beforeRaw) && beforeRaw > 0 ? beforeRaw : null,
      eventTypes,
      documentId: Number.isInteger(docRaw) && docRaw > 0 ? docRaw : null,
    })),
    available_event_types: ACTIVITY_EVENT_TYPES,
  });
});

// ---------------------------------------------------------------------------
// GET /api/analytics/publishing — the publishing dashboard, in one round trip.
//
// Open to any tenant user, like the other read-only aggregates in this file.
// The underlying rows ARE per-document access-controlled elsewhere, but an
// aggregate count of what a tenant has in market is not per-document
// information, and gating the dashboard would put it out of reach of exactly
// the marketing operations people it is for. The pending queue does list
// document numbers and titles — which is the same metadata the documents list
// already shows to any tenant user under the visibility rules — so it carries
// no more than that.
// ---------------------------------------------------------------------------
router.get("/publishing", async (req: Request, res: Response) => {
  const q = req.query as Record<string, string | undefined>;
  res.json(await getPublishingDashboard(req.tenantDb!, {
    monthStart: q.month_start,
    monthEnd: q.month_end,
  }));
});

// Approved-but-unpublished, on its own for the "Publish Content" workspace,
// which is the pending queue and nothing else.
router.get("/publishing/pending", async (req: Request, res: Response) => {
  const limit = Number(req.query.limit);
  res.json({
    documents: await getPendingQueue(
      req.tenantDb!,
      Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : undefined,
    ),
  });
});

// ---------------------------------------------------------------------------
// GET /api/analytics/publishing/performance — engagement rollups.
//
// Rates are OPENS OVER DELIVERIES, both counted as EVENTS rather than as
// unique recipients. The two readings give different numbers and a report that
// silently switched between them would be unusable; events is the right choice
// because the same publication genuinely reaches the same person more than
// once. See ratesFrom() in services/publishing/tracking-service.ts.
// ---------------------------------------------------------------------------
router.get("/publishing/performance", async (req: Request, res: Response) => {
  const q = req.query as Record<string, string | undefined>;
  const asId = (v: string | undefined) => {
    const n = Number(v);
    return Number.isInteger(n) && n > 0 ? n : null;
  };
  res.json(await getPerformanceReport(req.tenantDb!, {
    documentId: asId(q.document_id),
    channelId: asId(q.channel_id),
    dateFrom: q.date_from ?? null,
    dateTo: q.date_to ?? null,
  }));
});

// Per-channel and per-recipient engagement for ONE document.
//
// This one DOES expose per-recipient rows (who opened what), so unlike the
// tenant-wide rollups above it is gated on being able to read the document —
// the same rule routes/publications.ts applies to a publication's recipient
// list, and for the same reason.
router.get("/publishing/document/:id/engagement", async (req: Request, res: Response) => {
  const documentId = Number(req.params.id);
  if (!Number.isInteger(documentId) || documentId <= 0) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  const tdb = req.tenantDb!;
  const doc = await tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [documentId]);
  if (!doc) { res.status(404).json({ error: "document_not_found" }); return; }
  const { effectiveRoleIds } = await resolveEffectiveRoles(tdb, req.session.userId!);
  if (!(await canRead(tdb, effectiveRoleIds, doc, req.session.userId!))) {
    res.status(403).json({ error: "forbidden" });
    return;
  }
  res.json(await getDocumentEngagement(tdb, documentId));
});

// ---------------------------------------------------------------------------
// Modular content analytics (Roadmap #97)
//
//   GET /api/analytics/modules          — the module library at a glance
//   GET /api/analytics/modules/coverage — brand × type matrix, split by status
//
// Scoped exactly like the other read-only aggregates above: tenant-scoped
// through req.tenantDb and deliberately NOT brand-DAC filtered. What these
// return is module NAMES and COUNTS — the same metadata the module library
// screen already shows any tenant user — and never the approved copy itself,
// while the whole purpose of the surface is the cross-brand picture of what the
// library holds and how much of it is actually being reused.
//
// ASSEMBLY COUNT vs USAGE COUNT — the one genuine judgment call here, and the
// reason both numbers are exposed side by side rather than one being picked:
//
//   assembly_count = rows in document_modules. How many document POSITIONS
//     currently carry this module. It is CURRENT and it goes DOWN when a module
//     is removed from a document or the document is deleted. It answers "what
//     would I break by withdrawing this?".
//
//   usage_count = rows in text_asset_usages. How many insertion EVENTS have
//     ever happened. The log is append-only and deliberately not deduplicated
//     (see pg-migrations/089_modular_content.sql and 073_text_assets.sql), so it
//     only ever goes UP. It answers "how much has this module been reached for
//     over its life?" — including in documents that have since been rewritten.
//
// The two legitimately disagree, and neither is wrong. Collapsing them into one
// "usage" column would mean a dashboard that silently answers a different
// question depending on which table someone happened to query, which is exactly
// the failure mode migration 089's header set out to avoid. So both ship, named
// after the table each comes from.
//
// One consequence worth knowing when reading the rankings: assembleDocument
// REWRITES a document's whole composition, and every rewrite writes fresh usage
// rows. A single heavily-edited email therefore inflates its modules'
// usage_count without anything having been reused anywhere new. That is why the
// rankings below sort on document_count — distinct documents, immune to
// re-assembly noise — and not on usage_count.
// ---------------------------------------------------------------------------

/**
 * The four states migration 073 defines, spelled out rather than derived from
 * whatever rows happen to exist. A status nobody has used yet must still render
 * as a zero: on a dashboard a missing bar and a zero bar read very differently.
 */
const MODULE_STATUSES: readonly TextAssetStatus[] = [
  "draft", "under_review", "approved", "withdrawn",
];

/** Rows in brand × type coverage with no brand — see the coverage route below. */
const UNSCOPED_BRAND_LABEL = "Unscoped (all brands)";

const toCount = (v: unknown) => Number(v ?? 0);

interface ModuleRankRow {
  id: number;
  name: string;
  asset_type: string;
  approval_status: string;
  assembly_count: number | string;
  usage_count: number | string;
  document_count: number | string;
}

/**
 * The three reuse numbers, per module.
 *
 * Correlated scalar subqueries rather than two LEFT JOINs with a GROUP BY:
 * joining both document_modules and text_asset_usages to text_assets in one
 * query multiplies their rows together, and each COUNT would then be the other
 * table's row count times its own. services/textAssets.ts computes its usage
 * columns the same way, for the same reason.
 */
const MODULE_RANKING_SELECT = `
  SELECT t.id, t.name, t.asset_type, t.approval_status,
         (SELECT COUNT(*) FROM document_modules dm WHERE dm.text_asset_id = t.id)
           AS assembly_count,
         (SELECT COUNT(*) FROM text_asset_usages u WHERE u.text_asset_id = t.id)
           AS usage_count,
         (SELECT COUNT(DISTINCT u2.document_id) FROM text_asset_usages u2 WHERE u2.text_asset_id = t.id)
           AS document_count
    FROM text_assets t
`;

function rankRow(r: ModuleRankRow) {
  return {
    id: r.id,
    name: r.name,
    asset_type: r.asset_type,
    approval_status: r.approval_status,
    assembly_count: toCount(r.assembly_count),
    usage_count: toCount(r.usage_count),
    document_count: toCount(r.document_count),
  };
}

/** `YYYY-MM` keys for the last `count` months, oldest first, in UTC. */
function lastMonthKeys(count: number): string[] {
  const now = new Date();
  const keys: string[] = [];
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    keys.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
  }
  return keys;
}

router.get("/modules", async (req: Request, res: Response) => {
  const tdb = req.tenantDb!;

  const limitRaw = Number(req.query.limit);
  const limit = Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 50 ? limitRaw : 10;
  const monthsRaw = Number(req.query.months);
  const months = Number.isInteger(monthsRaw) && monthsRaw >= 1 && monthsRaw <= 36 ? monthsRaw : 12;
  const monthKeys = lastMonthKeys(months);
  const trendFrom = `${monthKeys[0]}-01`;

  const [totals, statusRows, typeRows, mostUsed, leastUsed, recentlyApproved, trendRows, velocity] =
    await Promise.all([
      // total_module_families counts VERSION FAMILIES, not rows: migration 094
      // makes a new version a new row, so a module revised four times would
      // otherwise read as four modules in the library. `root_asset_id ?? id` is
      // the family key that migration defines — the same COALESCE the assets
      // table's version counting already uses.
      tdb.get<{ total: number | string; families: number | string }>(
        `SELECT COUNT(*) AS total,
                COUNT(DISTINCT COALESCE(t.root_asset_id, t.id)) AS families
           FROM text_assets t`,
      ),
      tdb.all<{ approval_status: string; n: number | string }>(
        `SELECT approval_status, COUNT(*) AS n FROM text_assets GROUP BY approval_status`,
      ),
      tdb.all<{ asset_type: string; n: number | string }>(
        `SELECT asset_type, COUNT(*) AS n FROM text_assets GROUP BY asset_type`,
      ),
      // Every status, not just approved: a module that was used heavily and has
      // since been WITHDRAWN is the single most important row on this table —
      // it is approved copy still sitting in live documents — and filtering it
      // out would hide exactly the thing a reviewer opens this page to find.
      tdb.all<ModuleRankRow>(
        `${MODULE_RANKING_SELECT}
          ORDER BY document_count DESC, assembly_count DESC, usage_count DESC, t.id
          LIMIT ?`,
        [limit],
      ),
      // Approved only, and that asymmetry is deliberate: recordTextAssetUsage
      // REFUSES to record a use of anything not approved, so every draft in the
      // library necessarily has zero of everything. An unfiltered "least used"
      // list would just be a list of drafts, which says nothing about reuse.
      // Approved-and-unused is the real finding: content that cleared MLR and
      // that nobody has reached for since.
      tdb.all<ModuleRankRow>(
        `${MODULE_RANKING_SELECT}
          WHERE t.approval_status = 'approved'
          ORDER BY document_count ASC, assembly_count ASC, usage_count ASC, t.id
          LIMIT ?`,
        [limit],
      ),
      tdb.all<{ id: number; name: string; asset_type: string; approval_status: string; approved_at: string }>(
        `SELECT id, name, asset_type, approval_status, approved_at
           FROM text_assets
          WHERE approved_at IS NOT NULL
          ORDER BY approved_at DESC, id DESC
          LIMIT ?`,
        [limit],
      ),
      // Aliased `created_month`, not `month`: MONTH is a keyword to the SQL
      // grammar tenantDb re-parses this statement with, and a bare `month` in
      // both the projection and the GROUP BY is not worth finding out about at
      // runtime. Grouping on the output alias (a Postgres extension) keeps the
      // to_char expression written once.
      tdb.all<{ created_month: string; n: number | string }>(
        `SELECT to_char(created_at, 'YYYY-MM') AS created_month, COUNT(*) AS n
           FROM text_assets
          WHERE created_at >= CAST(? AS timestamptz)
          GROUP BY created_month
          ORDER BY created_month`,
        [trendFrom],
      ),
      // Keyed on approved_at IS NOT NULL rather than approval_status =
      // 'approved'. Withdrawal does not clear approved_at (services/
      // textAssets.ts), and how long a module took to clear review is a fact
      // about the review that stays true after the module is retired —
      // excluding those rows would quietly bias the average towards whatever
      // is still live today.
      tdb.get<{ n: number | string; avg_days: number | null }>(
        `SELECT COUNT(*) AS n,
                AVG(EXTRACT(EPOCH FROM (approved_at - created_at)) / 86400.0) AS avg_days
           FROM text_assets
          WHERE approved_at IS NOT NULL`,
      ),
    ]);

  const statusCounts = new Map<string, number>(
    statusRows.map((r) => [r.approval_status, toCount(r.n)] as const),
  );
  const typeCounts = new Map<string, number>(
    typeRows.map((r) => [r.asset_type, toCount(r.n)] as const),
  );
  // Months with no module created still have to be points on the line;
  // dropping them would compress the x-axis and make a quiet quarter look
  // like a busy one.
  const trendCounts = new Map<string, number>(
    trendRows.map((r) => [r.created_month, toCount(r.n)] as const),
  );
  const avgDays = velocity?.avg_days == null ? null : Math.round(Number(velocity.avg_days) * 10) / 10;

  res.json({
    total_modules: toCount(totals?.total),
    total_module_families: toCount(totals?.families),
    by_status: MODULE_STATUSES.map((approval_status) => ({
      approval_status,
      count: statusCounts.get(approval_status) ?? 0,
    })),
    by_type: TEXT_ASSET_TYPES.map((asset_type) => ({
      asset_type,
      count: typeCounts.get(asset_type) ?? 0,
    })),
    most_used: mostUsed.map(rankRow),
    least_used: leastUsed.map(rankRow),
    recently_approved: recentlyApproved,
    creation_trend: monthKeys.map((month) => ({ month, count: trendCounts.get(month) ?? 0 })),
    approval_velocity: {
      sample_size: toCount(velocity?.n),
      avg_days: avgDays,
    },
  });
});

/**
 * GET /api/analytics/modules/coverage — where the module library is thin.
 *
 * One row per brand, one cell per asset_type, each cell broken down by
 * approval_status. Two decisions worth stating:
 *
 *   * BRANDS WITH NO MODULES AT ALL STILL GET A ROW. A brand whose library is
 *     empty is the largest gap this page can show, and a report that only lists
 *     brands it found rows for can never show it. This deliberately differs
 *     from the content gap map (services/analytics/content-reuse-engine.ts),
 *     which builds rows only from combinations the tenant already works in —
 *     but that grid is brand × format × country and would have been mostly
 *     empty space, whereas a tenant's brand list is short and bounded.
 *
 *   * THE UNSCOPED ROW APPEARS ONLY WHEN IT HAS CONTENT. text_assets.brand_id
 *     NULL means "not scoped to a brand", so those modules are in scope for
 *     EVERY brand (see listTextAssets) and must not be silently dropped into
 *     nothing or double-counted into each brand's row — they get their own row.
 *     An empty one, though, is not a gap: it is an empty bucket, and it would
 *     read as a brand with no content, which is the opposite of what it means.
 */
router.get("/modules/coverage", async (req: Request, res: Response) => {
  const tdb = req.tenantDb!;

  const [cells, brands] = await Promise.all([
    // LEFT JOIN so unscoped modules (brand_id NULL) survive with a NULL
    // brand_name instead of being dropped by an inner join — the wrapper puts
    // the tenant predicate for an outer-joined table in its ON clause, so this
    // stays an outer join after rewriting.
    tdb.all<{
      brand_id: number | null; brand_name: string | null;
      asset_type: string; approval_status: string; n: number | string;
    }>(
      `SELECT t.brand_id, b.name AS brand_name, t.asset_type, t.approval_status, COUNT(*) AS n
         FROM text_assets t
         LEFT JOIN brands b ON b.id = t.brand_id
        GROUP BY t.brand_id, b.name, t.asset_type, t.approval_status`,
    ),
    tdb.all<{ id: number; name: string }>(`SELECT id, name FROM brands ORDER BY name`),
  ]);

  const emptyStatusMap = () =>
    Object.fromEntries(MODULE_STATUSES.map((s) => [s, 0])) as Record<TextAssetStatus, number>;

  interface BrandAccumulator {
    brand_id: number | null;
    brand_name: string;
    is_unscoped: boolean;
    total: number;
    byType: Map<string, { total: number; by_status: Record<TextAssetStatus, number> }>;
  }
  const newAccumulator = (brand_id: number | null, brand_name: string): BrandAccumulator => ({
    brand_id,
    brand_name,
    is_unscoped: brand_id === null,
    total: 0,
    byType: new Map<string, { total: number; by_status: Record<TextAssetStatus, number> }>(
      TEXT_ASSET_TYPES.map((t) => [t, { total: 0, by_status: emptyStatusMap() }] as const),
    ),
  });

  // Seeded from the brand list, so a brand with an empty library still has a row.
  const byBrand = new Map<number | null, BrandAccumulator>();
  for (const b of brands) byBrand.set(b.id, newAccumulator(b.id, b.name));

  const typeTotals = new Map<string, number>(TEXT_ASSET_TYPES.map((t) => [t, 0] as const));
  const statusTotals = emptyStatusMap();
  let grandTotal = 0;

  for (const row of cells) {
    const count = toCount(row.n);
    const key = row.brand_id ?? null;
    let acc = byBrand.get(key);
    if (!acc) {
      // Either the unscoped bucket, or — defensively — a brand row the second
      // query did not return. Labelling it rather than dropping the count is
      // the point of this endpoint.
      acc = newAccumulator(key, key === null ? UNSCOPED_BRAND_LABEL : row.brand_name ?? `Brand ${key}`);
      byBrand.set(key, acc);
    }
    const cell = acc.byType.get(row.asset_type);
    // An asset_type outside TEXT_ASSET_TYPES cannot exist (the CHECK constraint
    // in migration 089 enforces the same six), so a miss here means the list and
    // the constraint have drifted; count it into the totals rather than lose it.
    if (cell) {
      cell.total += count;
      if (row.approval_status in cell.by_status) {
        cell.by_status[row.approval_status as TextAssetStatus] += count;
      }
    }
    acc.total += count;
    typeTotals.set(row.asset_type, (typeTotals.get(row.asset_type) ?? 0) + count);
    if (row.approval_status in statusTotals) {
      statusTotals[row.approval_status as TextAssetStatus] += count;
    }
    grandTotal += count;
  }

  // Brands alphabetically, then the unscoped row LAST: it is not a brand, and
  // sorting it into the alphabet would imply that it is one.
  const matrix = [...byBrand.values()]
    .sort((a, b) =>
      a.is_unscoped !== b.is_unscoped
        ? (a.is_unscoped ? 1 : -1)
        : a.brand_name.localeCompare(b.brand_name))
    .map((acc) => ({
      brand_id: acc.brand_id,
      brand_name: acc.brand_name,
      is_unscoped: acc.is_unscoped,
      total: acc.total,
      cells: TEXT_ASSET_TYPES.map((asset_type) => {
        const cell = acc.byType.get(asset_type)!;
        return { asset_type, total: cell.total, by_status: cell.by_status };
      }),
    }));

  res.json({
    asset_types: TEXT_ASSET_TYPES,
    statuses: MODULE_STATUSES,
    matrix,
    totals: {
      total: grandTotal,
      by_asset_type: TEXT_ASSET_TYPES.map((asset_type) => ({
        asset_type,
        count: typeTotals.get(asset_type) ?? 0,
      })),
      by_status: MODULE_STATUSES.map((approval_status) => ({
        approval_status,
        count: statusTotals[approval_status],
      })),
    },
  });
});

/**
 * GET /api/analytics/ai-generated — F14.
 *
 * `approvals_on_ai_content` is the number that matters and the reason the flag
 * is copied onto document_transitions: it counts APPROVAL ACTS signed against
 * AI-drafted content, read from an append-only hash-chained table, rather than
 * counting documents that happen to be flagged AI today.
 */
router.get("/ai-generated", async (req: Request, res: Response) => {
  res.json(await getAiGeneratedStats(rawDb, req.tenantId!));
});

export default router;
