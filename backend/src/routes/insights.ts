import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth";
import { getBrandScopeForUser, getDivisionScopeForUser, getContentTypeScopeForUser, getUserRoleIds, isTenantAdmin } from "../services/document";
import { getPublishingPipeline } from "../services/publishing/publishing-analytics.js";
import {
  parseFiltersParam,
  compileFilters,
  FilterError,
  FILTER_FIELDS,
  OPS_BY_KIND,
} from "../services/insightsFilters";
import { db as rawDb } from "../db/pg/index";
import { canonicalCountrySql } from "../lib/countryCodes";
import { computeAdoptionReport } from "../services/adoptionReport";
import { buildAdoptionReportPdf } from "../services/adoptionPdf";
import { buildWorkflowInsightsPdf } from "../services/workflowInsightsPdf";
import { getAdoptionStorageSummary } from "../services/storageConfig";
import { getApproverStats } from "../services/approverStats";

const router: IRouter = Router();
router.use(requireUser);

const MAX_PERIOD_DAYS = 366;

// Parses `?start=&end=` query params (ISO date strings) into a validated
// {start, end} pair, defaulting to the last 30 days when absent, and
// rejecting a range longer than a year — a sanity bound, not a performance
// necessity (every underlying query is indexed on tenant_id + date), just to
// stop an obviously-malformed request from being silently accepted.
function parsePeriod(req: Request, res: Response): { start: Date; end: Date } | null {
  const now = new Date();
  const rawStart = typeof req.query.start === "string" ? req.query.start : null;
  const rawEnd = typeof req.query.end === "string" ? req.query.end : null;
  const end = rawEnd ? new Date(rawEnd) : now;
  // -29, not -30: computeAdoptionReport's login_trend is inclusive of both
  // endpoints, so a "default 30 days" fallback needs to span one day short
  // of 30 to actually produce 30 calendar-day bars (see the frontend's
  // matching adoption-period-filter.tsx comment for the full reasoning).
  const start = rawStart ? new Date(rawStart) : new Date(end.getTime() - 29 * 24 * 60 * 60 * 1000);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) {
    res.status(400).json({ error: "invalid_period" });
    return null;
  }
  const days = (end.getTime() - start.getTime()) / (24 * 60 * 60 * 1000);
  if (days > MAX_PERIOD_DAYS) {
    res.status(400).json({ error: "period_too_long" });
    return null;
  }
  return { start, end };
}

// ---------------------------------------------------------------------------
// Shared by the /adoption* routes below: admin gate (defined once, used by
// both GET /adoption and GET /adoption/pdf).
// ---------------------------------------------------------------------------
async function requireTenantAdminGate(req: Request, res: Response): Promise<boolean> {
  const userId = req.session!.userId!;
  const userRoleIds = await getUserRoleIds(req.tenantDb!, userId);
  if (!(await isTenantAdmin(req.tenantDb!, userRoleIds))) {
    res.status(403).json({ error: "forbidden" });
    return false;
  }
  // CMS-234: even a tenant-admin only sees this if a super-admin has
  // explicitly turned it on for this tenant (frontend/src/pages/platform/
  // TenantFormModal.tsx). Super-admins themselves are unaffected by this
  // flag — see the separate /api/platform/tenants/:tenantId/adoption routes.
  const tenant = await rawDb.get<{ adoption_report_enabled: boolean }>(
    "SELECT adoption_report_enabled FROM tenants WHERE id = ?",
    [req.tenantId],
  );
  if (!tenant?.adoption_report_enabled) {
    res.status(403).json({ error: "adoption_reporting_disabled" });
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// GET /api/insights/filter-options
// Picklist values for the Insights filter bar (tenant-scoped).
// ---------------------------------------------------------------------------
router.get("/filter-options", async (req: Request, res: Response) => {
  const tenantDb = req.tenantDb!;
  const brands = await tenantDb.all<{ id: number; name: string }>(
    "SELECT id, name FROM brands ORDER BY name",
  );
  const therapyAreas = await tenantDb.all<{ id: number; name: string }>(
    "SELECT id, name FROM therapy_areas ORDER BY name",
  );
  const molecules = await tenantDb.all<{ id: number; name: string }>(
    "SELECT id, inn_name AS name FROM molecules ORDER BY inn_name",
  );
  const divisions = await tenantDb.all<{ id: number; name: string }>(
    "SELECT id, name FROM divisions ORDER BY name",
  );
  const stages = await tenantDb.all<{ id: number; name: string; lifecycle_name: string }>(
    `SELECT s.id, s.name,
       (SELECT l.name FROM lifecycles l WHERE l.id = s.lifecycle_id) AS lifecycle_name
     FROM stages s ORDER BY s.lifecycle_id, s.order_index`,
  );
  const lifecycles = await tenantDb.all<{ id: number; name: string }>(
    "SELECT id, name FROM lifecycles WHERE applies_to = 'document' ORDER BY name, version",
  );
  const users = await tenantDb.all<{ id: number; name: string | null; email: string }>(
    "SELECT id, name, email FROM users WHERE status != 'disabled' ORDER BY name, email",
  );
  // M13 — one entry per country (canonical code), whichever spelling is stored.
  const countries = await tenantDb.all<{ code: string }>(
    `SELECT DISTINCT ${canonicalCountrySql("target_country")} AS code FROM documents
     WHERE target_country IS NOT NULL AND target_country != '' ORDER BY 1`,
  );
  const fields = Object.entries(FILTER_FIELDS).map(([key, def]) => ({
    key,
    label: def.label,
    kind: def.kind,
    ops: OPS_BY_KIND[def.kind],
  }));
  res.json({
    fields,
    brands,
    therapy_areas: therapyAreas,
    molecules,
    divisions,
    stages,
    lifecycles,
    users,
    countries,
  });
});

// ---------------------------------------------------------------------------
// GET /api/insights/summary
//
// Tenant-scoped aggregate metrics for the Insights & Analytics dashboard.
// Each section is its own query so the optimiser can use existing indexes.
// All cross-tenant-table reads use scalar subqueries (tenantDb LEFT JOIN
// pitfall — see replit.md architecture notes).
// ---------------------------------------------------------------------------

// Shared by GET /summary and GET /summary/pdf so the PDF is exactly what the
// Workflow tab shows, under the caller's own scope and filters. Throws
// FilterError for a malformed ?filters= (the routes turn it into a 400).
async function computeInsightsSummary(req: Request) {
  const tenantDb = req.tenantDb!;
  const userId = req.session!.userId!;

  // Brand DAC: a brand-scoped user (e.g. Brand Manager) must only see
  // metrics derived from documents in their assigned brands. Unscoped users
  // (scope === null, incl. tenant-admins) see the full tenant. When scoped to
  // an empty brand set, use a -1 sentinel so IN(...) matches nothing.
  const brandScope = await getBrandScopeForUser(tenantDb, userId);
  const scoped = brandScope !== null;
  const brandList = brandScope === null ? [] : brandScope.length ? brandScope : [-1];
  const dacPred = scoped ? `d.brand_id IN (${brandList.map(() => "?").join(",")})` : "1=1";
  const dacParams: number[] = scoped ? brandList : [];

  // Division scope (tenant-configurable): ANDed with the brand DAC — an
  // additional narrowing filter, never a widening one. NULL division_id is
  // treated as the shared "Common" division, visible to everyone.
  const divisionScope = await getDivisionScopeForUser(tenantDb, userId);
  let divPred = "1=1";
  const divParams: number[] = [];
  if (divisionScope !== null) {
    if (divisionScope.length > 0) {
      divPred = `(d.division_id IS NULL OR d.division_id IN (${divisionScope.map(() => "?").join(",")}))`;
      divParams.push(...divisionScope);
    } else {
      divPred = "d.division_id IS NULL";
    }
  }

  // Content-type scope: ANDed with brand DAC and division scope. An empty
  // permitted set matches nothing.
  const contentScope = await getContentTypeScopeForUser(tenantDb, userId);
  let ctPred = "1=1";
  const ctParams: string[] = [];
  if (contentScope !== null) {
    if (contentScope.length > 0) {
      ctPred = `d.content_type IN (${contentScope.map(() => "?").join(",")})`;
      ctParams.push(...contentScope);
    } else {
      ctPred = "1=0";
    }
  }

  // Operator-based report filters (see services/insightsFilters.ts). Compiled
  // to a parameterized predicate ANDed with the DAC predicate — filters can
  // narrow but never widen the brand scope. Date ops run in the user's tz.
  let fSql = "1=1";
  let fParams: Array<string | number> = [];
  const filters = parseFiltersParam(req.query.filters);
  if (filters.length > 0) {
    const tzRow = await tenantDb.get<{ timezone: string | null }>(
      "SELECT timezone FROM users WHERE id = ?",
      [userId],
    );
    const compiled = compileFilters(filters, {
      currentUserId: userId,
      timezone: tzRow?.timezone || "Asia/Kolkata",
    });
    fSql = compiled.sql;
    fParams = compiled.params;
  }

  // CMS-87 — disabled documents are excluded from every metric for non-admins,
  // matching canReadNormal / buildVisibilityPredicate.
  const userRoleIds = await getUserRoleIds(tenantDb, userId);
  const disabledPred = (await isTenantAdmin(tenantDb, userRoleIds)) ? "1=1" : "d.is_disabled = 0";

  const dPred = `(${dacPred} AND ${divPred} AND ${ctPred} AND ${fSql} AND ${disabledPred})`;
  const bp: Array<string | number> = [...dacParams, ...divParams, ...ctParams, ...fParams];

  // Terminal stage = stage with no outbound transition row.
  // "In flow" docs sit in a non-terminal stage.
  const workflowHealth = await tenantDb.get<{
    total_in_flow: number;
    total_overdue: number;
  }>(
    `SELECT
       SUM(CASE WHEN EXISTS (SELECT 1 FROM transitions t WHERE t.from_stage_id = d.current_stage_id) THEN 1 ELSE 0 END) AS total_in_flow,
       SUM(CASE
             WHEN s.sla_days IS NOT NULL
              AND EXISTS (SELECT 1 FROM transitions t WHERE t.from_stage_id = d.current_stage_id)
              AND (EXTRACT(EPOCH FROM (CAST('now' AS timestamp) - CAST(
                    (SELECT MAX(dt.performed_at) FROM document_transitions dt
                       WHERE dt.document_id = d.id AND dt.to_stage_id = d.current_stage_id
                         AND dt.parallel_assignment_id IS NULL) AS timestamp)))/86400.0) > s.sla_days
             THEN 1 ELSE 0 END) AS total_overdue
     FROM documents d
     JOIN stages s ON s.id = d.current_stage_id
     WHERE ${dPred}`,
    bp,
  );

  // Avg cycle: created_at → most recent approval_code.issued_at (final
  // approval), for docs whose latest approval landed in the last 90 days.
  const cycleRow = await tenantDb.get<{ avg_cycle_days: number | null }>(
    `SELECT AVG(EXTRACT(EPOCH FROM (CAST(last_issued AS timestamp) - CAST(d.created_at AS timestamp)))/86400.0) AS avg_cycle_days
     FROM documents d
     JOIN (
       SELECT document_id, MAX(issued_at) AS last_issued
       FROM approval_codes
       WHERE document_id IS NOT NULL
       GROUP BY document_id
     ) ac ON ac.document_id = d.id
     WHERE ac.last_issued >= to_char(now() at time zone 'utc' - interval '90 days', 'YYYY-MM-DD HH24:MI:SS')
       AND ${dPred}`,
    bp,
  );

  // ------- SLA compliance -------
  // Evaluated set = docs in a non-terminal stage with sla_days set.
  const slaRow = await tenantDb.get<{
    total_evaluated: number;
    total_overdue: number;
  }>(
    `SELECT
       SUM(CASE WHEN s.sla_days IS NOT NULL
                 AND EXISTS (SELECT 1 FROM transitions t WHERE t.from_stage_id = d.current_stage_id)
                THEN 1 ELSE 0 END) AS total_evaluated,
       SUM(CASE WHEN s.sla_days IS NOT NULL
                 AND EXISTS (SELECT 1 FROM transitions t WHERE t.from_stage_id = d.current_stage_id)
                 AND (EXTRACT(EPOCH FROM (CAST('now' AS timestamp) - CAST(
                       (SELECT MAX(dt.performed_at) FROM document_transitions dt
                          WHERE dt.document_id = d.id AND dt.to_stage_id = d.current_stage_id
                         AND dt.parallel_assignment_id IS NULL) AS timestamp)))/86400.0) > s.sla_days
                THEN 1 ELSE 0 END) AS total_overdue
     FROM documents d
     JOIN stages s ON s.id = d.current_stage_id
     WHERE ${dPred}`,
    bp,
  );

  // Recovered last 7d: count UNIQUE documents that left a from_stage in the
  // last 7d after sitting longer than that stage's SLA. For the first ever
  // departure from a stage (no prior to_stage_id=from_stage_id row), fall
  // back to the document's created_at as the stage-entry time.
  const recoveryRows = await tenantDb.all<{
    document_id: number;
    performed_at: string;
    entered_from_at: string | null;
    doc_created_at: string;
    sla_days: number | null;
  }>(
    `SELECT
       dt.document_id,
       dt.performed_at,
       (SELECT MAX(dt2.performed_at) FROM document_transitions dt2
          WHERE dt2.document_id = dt.document_id
            AND dt2.to_stage_id = dt.from_stage_id
            AND dt2.performed_at < dt.performed_at) AS entered_from_at,
       (SELECT d.created_at FROM documents d WHERE d.id = dt.document_id) AS doc_created_at,
       (SELECT s.sla_days FROM stages s WHERE s.id = dt.from_stage_id) AS sla_days
     FROM document_transitions dt
     WHERE dt.performed_at >= to_char(now() at time zone 'utc' - interval '7 days', 'YYYY-MM-DD HH24:MI:SS')
       AND dt.from_stage_id != dt.to_stage_id
       AND EXISTS (SELECT 1 FROM documents d WHERE d.id = dt.document_id AND ${dPred})`,
    bp,
  );
  const MS_PER_DAY = 86_400_000;
  const recoveredDocs = new Set<number>();
  for (const r of recoveryRows) {
    if (r.sla_days == null) continue;
    const enteredAt = r.entered_from_at ?? r.doc_created_at;
    if (!enteredAt) continue;
    const diffDays =
      (new Date(r.performed_at).getTime() - new Date(enteredAt).getTime()) / MS_PER_DAY;
    if (diffDays > r.sla_days) recoveredDocs.add(r.document_id);
  }
  const recovered = recoveredDocs.size;

  const evaluated = slaRow?.total_evaluated ?? 0;
  const overdueSla = slaRow?.total_overdue ?? 0;
  const withinSla = Math.max(0, evaluated - overdueSla);
  const percentage = evaluated > 0 ? Math.round((withinSla / evaluated) * 1000) / 10 : 100;

  // ------- Throughput by month (last 12 months, approval issuance count) -------
  const throughputRaw = await tenantDb.all<{ ym: string; cnt: number }>(
    `SELECT substr(issued_at,1,7) AS ym, COUNT(*) AS cnt
     FROM approval_codes
     WHERE issued_at >= to_char(now() at time zone 'utc' - interval '12 months', 'YYYY-MM-DD HH24:MI:SS')
       AND EXISTS (SELECT 1 FROM documents d WHERE d.id = approval_codes.document_id AND ${dPred})
     GROUP BY ym`,
    bp,
  );
  const throughputMap = new Map<string, number>(throughputRaw.map((r) => [r.ym, r.cnt]));
  const MONTH_LABELS = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
  ];
  const now = new Date();
  const throughputByMonth: Array<{ year_month: string; label: string; approved_count: number }> = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    throughputByMonth.push({
      year_month: ym,
      label: `${MONTH_LABELS[d.getMonth()]} ${d.getFullYear()}`,
      approved_count: throughputMap.get(ym) ?? 0,
    });
  }

  // ------- Stage bottlenecks (top 5 by avg days in stage, for docs currently there) -------
  const bottlenecks = await tenantDb.all<{
    stage_id: number;
    stage_name: string;
    lifecycle_name: string;
    sla_days: number | null;
    docs_in_stage: number;
    avg_days_in_stage: number | null;
  }>(
    `SELECT
       s.id AS stage_id,
       s.name AS stage_name,
       (SELECT l.name FROM lifecycles l WHERE l.id = s.lifecycle_id) AS lifecycle_name,
       s.sla_days AS sla_days,
       COUNT(d.id) AS docs_in_stage,
       AVG(EXTRACT(EPOCH FROM (CAST('now' AS timestamp) - CAST(
         (SELECT MAX(dt.performed_at) FROM document_transitions dt
            WHERE dt.document_id = d.id AND dt.to_stage_id = d.current_stage_id
               AND dt.parallel_assignment_id IS NULL) AS timestamp)))/86400.0) AS avg_days_in_stage
     FROM stages s
     JOIN documents d ON d.current_stage_id = s.id
     WHERE EXISTS (SELECT 1 FROM transitions t WHERE t.from_stage_id = s.id)
       AND ${dPred}
     GROUP BY s.id
     ORDER BY avg_days_in_stage DESC NULLS LAST
     LIMIT 5`,
    bp,
  );

  // ------- Expiring soon (next 90 days; include already-expired up to -30d) -------
  const expiring = await tenantDb.all<{
    document_id: number;
    document_number: string;
    title: string;
    brand_name: string | null;
    target_country: string | null;
    approval_code: string;
    expires_at: string;
    days_until_expiry: number;
  }>(
    `SELECT
       d.id              AS document_id,
       d.document_number AS document_number,
       d.title           AS title,
       d.target_country  AS target_country,
       (SELECT b.name FROM brands b WHERE b.id = d.brand_id) AS brand_name,
       ac.code           AS approval_code,
       ac.expiry_date    AS expires_at,
       CAST(EXTRACT(EPOCH FROM (CAST(ac.expiry_date AS timestamp) - CAST('now' AS timestamp)))/86400.0 AS INTEGER) AS days_until_expiry
     FROM approval_codes ac
     JOIN documents d ON d.id = ac.document_id
     WHERE ac.expiry_date IS NOT NULL
       AND ac.id = (SELECT MAX(ac2.id) FROM approval_codes ac2 WHERE ac2.document_id = ac.document_id)
       AND (EXTRACT(EPOCH FROM (CAST(ac.expiry_date AS timestamp) - CAST('now' AS timestamp)))/86400.0) <= 90
       AND (EXTRACT(EPOCH FROM (CAST(ac.expiry_date AS timestamp) - CAST('now' AS timestamp)))/86400.0) >= -30
       AND ${dPred}
     ORDER BY ac.expiry_date ASC
     LIMIT 10`,
    bp,
  );

  // ------- Content coverage by indication (walk current_version.data_json) -------
  // Step 20 stores indication picker as an array of indication CODES under
  // data_json["indication-disease"]. Restrict to APPROVED documents (those
  // with at least one approval_code) so the widget reflects "approved docs
  // per indication" per its subtitle.
  const versionRows = await tenantDb.all<{ data_json: string }>(
    `SELECT dv.data_json
     FROM documents d
     JOIN document_versions dv ON dv.id = d.current_version_id
     WHERE EXISTS (SELECT 1 FROM approval_codes ac WHERE ac.document_id = d.id)
       AND ${dPred}`,
    bp,
  );
  const codeCounts = new Map<string, number>();
  for (const row of versionRows) {
    try {
      const data = JSON.parse(row.data_json) as Record<string, unknown>;
      const arr = data["indication-disease"];
      if (Array.isArray(arr)) {
        for (const c of arr) {
          if (typeof c === "string" && c.length > 0) {
            codeCounts.set(c, (codeCounts.get(c) ?? 0) + 1);
          }
        }
      }
    } catch {
      // skip malformed rows
    }
  }
  let contentCoverage: Array<{
    indication_code: string;
    indication_label: string;
    document_count: number;
    molecule_name: string;
  }> = [];
  if (codeCounts.size > 0) {
    const codes = Array.from(codeCounts.keys());
    const ph = codes.map(() => "?").join(",");
    const labelRows = await tenantDb.all<{ code: string; label: string; molecule_name: string | null }>(
      `SELECT i.code, i.label,
         (SELECT m.inn_name FROM molecules m WHERE m.id = i.molecule_id) AS molecule_name
       FROM indications i
       WHERE i.code IN (${ph})`,
      codes,
    );
    const labelMap = new Map<string, { code: string; label: string; molecule_name: string | null }>(
      labelRows.map((r) => [r.code, r]),
    );
    contentCoverage = codes
      .map((code) => {
        const info = labelMap.get(code);
        return {
          indication_code: code,
          indication_label: info?.label ?? code,
          document_count: codeCounts.get(code) ?? 0,
          molecule_name: info?.molecule_name ?? "—",
        };
      })
      .sort((a, b) => b.document_count - a.document_count);
  }

  // ------- Wockhardt asset status counts (mutually exclusive by current stage) -------
  //   in_review  = current stage has any review flag
  //   approved   = current stage issues an approval code
  //   published  = current stage slug in (published, distributed)
  //   withdrawn  = current stage slug in (withdrawn, retired)
  const statusRow = await tenantDb.get<{
    total: number; in_review: number; approved: number; published: number; withdrawn: number; disabled: number;
  }>(
    `SELECT
       COUNT(*) AS total,
       SUM(CASE WHEN s.is_medical_review = 1 OR s.is_legal_review = 1 OR s.is_regulatory_review = 1 THEN 1 ELSE 0 END) AS in_review,
       SUM(CASE WHEN s.issues_approval_code = 1 THEN 1 ELSE 0 END) AS approved,
       SUM(CASE WHEN LOWER(s.slug) IN ('published', 'distributed') THEN 1 ELSE 0 END) AS published,
       SUM(CASE WHEN LOWER(s.slug) IN ('withdrawn', 'retired') THEN 1 ELSE 0 END) AS withdrawn,
       -- CMS-235: disabled docs are only IN this result set at all for an
       -- admin (disabledPred strips them out entirely for non-admins, so
       -- this always sums to 0 there) -- surfaced as its own explicit count
       -- rather than left silently folded into total/other buckets.
       SUM(CASE WHEN d.is_disabled = 1 THEN 1 ELSE 0 END) AS disabled
     FROM documents d
     JOIN stages s ON s.id = d.current_stage_id
     WHERE ${dPred}`,
    bp,
  );

  // ------- Avg MLR cycle: created_at → first medical-approval (entry to a legal-review stage) -------
  const mlrRow = await tenantDb.get<{ avg_days: number | null }>(
    `SELECT AVG(EXTRACT(EPOCH FROM (CAST(x.first_legal AS timestamp) - CAST(d.created_at AS timestamp)))/86400.0) AS avg_days
     FROM documents d
     JOIN (
       SELECT dt.document_id, MIN(dt.performed_at) AS first_legal
       FROM document_transitions dt
       JOIN stages s ON s.id = dt.to_stage_id
       WHERE s.is_legal_review = 1
       GROUP BY dt.document_id
     ) x ON x.document_id = d.id
     WHERE ${dPred}`,
    bp,
  );

  // ------- Assets by therapy area -------
  const byTherapyArea = await tenantDb.all<{ name: string | null; document_count: number }>(
    `SELECT (SELECT ta.name FROM therapy_areas ta WHERE ta.id = d.therapy_area_id) AS name,
            COUNT(*) AS document_count
     FROM documents d
     WHERE d.therapy_area_id IS NOT NULL
       AND ${dPred}
     GROUP BY d.therapy_area_id
     ORDER BY document_count DESC`,
    bp,
  );

  // ------- Assets by current stage -------
  // Stage names are only unique WITHIN a lifecycle (e.g. every workflow has
  // a "Draft" and an "Approved" stage) -- lifecycle_name is
  // included so the frontend can disambiguate colliding labels instead of
  // rendering multiple identically-labelled bars. Grouped by s.id (not
  // s.name) so same-named stages from different workflows stay separate
  // rows; ordered by lifecycle first so each workflow's stages stay
  // together left-to-right instead of interleaving by order_index alone.
  const byStage = await tenantDb.all<{
    stage_name: string; color: string | null; document_count: number; lifecycle_name: string;
  }>(
    `SELECT s.name AS stage_name, s.color AS color, COUNT(*) AS document_count, l.name AS lifecycle_name
     FROM documents d
     JOIN stages s ON s.id = d.current_stage_id
     JOIN lifecycles l ON l.id = s.lifecycle_id
     WHERE ${dPred}
     GROUP BY s.id, l.name
     ORDER BY l.name, s.order_index`,
    bp,
  );

  // ------- Documents by workflow (lifecycle) + stage -------
  // Lists every active workflow with its stages and current occupancy, so
  // parallel workflows (e.g. Wockhardt MLR V1 vs V2) are visible side by side.
  // Correlated COUNT subquery keeps empty stages (0 docs) in the result and
  // respects the brand DAC predicate.
  const workflowStageRows = await tenantDb.all<{
    lifecycle_id: number;
    lifecycle_name: string;
    lifecycle_version: number;
    stage_id: number;
    stage_name: string;
    color: string | null;
    document_count: number;
  }>(
    `SELECT
       l.id AS lifecycle_id,
       l.name AS lifecycle_name,
       l.version AS lifecycle_version,
       s.id AS stage_id,
       s.name AS stage_name,
       s.color AS color,
       (SELECT COUNT(*) FROM documents d WHERE d.current_stage_id = s.id AND ${dPred}) AS document_count
     FROM stages s
     JOIN lifecycles l ON l.id = s.lifecycle_id
     WHERE l.is_active = 1
     ORDER BY l.version ASC, l.id ASC, s.order_index ASC`,
    bp,
  );
  type WorkflowBreakdown = {
    lifecycle_id: number;
    lifecycle_name: string;
    lifecycle_version: number;
    total: number;
    stages: Array<{ stage_id: number; stage_name: string; color: string | null; document_count: number }>;
  };
  const workflowMap = new Map<number, WorkflowBreakdown>();
  const documentsByWorkflow: WorkflowBreakdown[] = [];
  for (const r of workflowStageRows) {
    let wf = workflowMap.get(r.lifecycle_id);
    if (!wf) {
      wf = {
        lifecycle_id: r.lifecycle_id,
        lifecycle_name: r.lifecycle_name,
        lifecycle_version: r.lifecycle_version,
        total: 0,
        stages: [],
      };
      workflowMap.set(r.lifecycle_id, wf);
      documentsByWorkflow.push(wf);
    }
    wf.stages.push({
      stage_id: r.stage_id,
      stage_name: r.stage_name,
      color: r.color,
      document_count: r.document_count,
    });
    wf.total += r.document_count;
  }

  const publishingPipeline = await getPublishingPipeline(tenantDb);

  return {
    asset_status_counts: {
      total: statusRow?.total ?? 0,
      in_review: statusRow?.in_review ?? 0,
      approved: statusRow?.approved ?? 0,
      published: statusRow?.published ?? 0,
      withdrawn: statusRow?.withdrawn ?? 0,
      disabled: statusRow?.disabled ?? 0,
    },
    avg_mlr_cycle_days:
      mlrRow?.avg_days != null ? Math.max(0, Math.round(mlrRow.avg_days * 10) / 10) : 0,
    assets_by_therapy_area: byTherapyArea
      .filter((r) => r.name)
      .map((r) => ({ name: r.name as string, document_count: r.document_count })),
    assets_by_stage: byStage.map((r) => ({
      stage_name: r.stage_name,
      color: r.color,
      document_count: r.document_count,
      lifecycle_name: r.lifecycle_name,
    })),
    workflow_health: {
      total_in_flow: workflowHealth?.total_in_flow ?? 0,
      total_overdue: workflowHealth?.total_overdue ?? 0,
      avg_cycle_days:
        cycleRow?.avg_cycle_days != null
          ? Math.max(0, Math.round(cycleRow.avg_cycle_days * 10) / 10)
          : 0,
    },
    sla_compliance: {
      total_evaluated: evaluated,
      total_within_sla: withinSla,
      total_overdue: overdueSla,
      percentage,
      recovered_last_7_days: recovered,
    },
    throughput_by_month: throughputByMonth,
    stage_bottlenecks: bottlenecks.map((b) => ({
      stage_id: b.stage_id,
      stage_name: b.stage_name,
      lifecycle_name: b.lifecycle_name ?? "Lifecycle",
      sla_days: b.sla_days,
      avg_days_in_stage:
        b.avg_days_in_stage != null
          ? Math.round(b.avg_days_in_stage * 10) / 10
          : 0,
      docs_in_stage: b.docs_in_stage,
    })),
    expiring_soon: expiring,
    content_coverage_by_indication: contentCoverage,
    documents_by_workflow: documentsByWorkflow,
    // Publishing pipeline (migration 091). A cheap, separate query rather than
    // the full publishing dashboard: this endpoint loads for every user on
    // every visit to Insights and must not pay for the pending queue's LATERAL
    // join and the calendar's three scans to render five numbers.
    //
    // Deliberately NOT narrowed by the brand/division/content-type DAC
    // predicates above. Those scope DOCUMENT metrics, and publication_records
    // has no brand column to scope by; applying them would mean either a join
    // that changes the meaning of every count or a filter that silently agrees
    // with the unscoped Publishing dashboard for some users and not others.
    // These are tenant-level operational counts, in the same family as
    // asset_status_counts above.
    publishing_pipeline: publishingPipeline,
  };
}

// Runs `compute` and answers a malformed ?filters= with 400, as /summary
// always has.
async function withFilterErrors(res: Response, compute: () => Promise<void>): Promise<void> {
  try {
    await compute();
  } catch (e) {
    if (e instanceof FilterError) {
      res.status(400).json({ error: e.message });
      return;
    }
    throw e;
  }
}

router.get("/summary", async (req: Request, res: Response) => {
  await withFilterErrors(res, async () => {
    res.json(await computeInsightsSummary(req));
  });
});

// ---------------------------------------------------------------------------
// GET /api/insights/summary/pdf — the Workflow tab as a PDF. Same ?filters=
// and the same caller scope as /summary, so the download matches the screen.
// ---------------------------------------------------------------------------
router.get("/summary/pdf", async (req: Request, res: Response) => {
  await withFilterErrors(res, async () => {
    const summary = await computeInsightsSummary(req);
    const isAdmin = await isTenantAdmin(req.tenantDb!, await getUserRoleIds(req.tenantDb!, req.session!.userId!));
    const tenant = await rawDb.get<{ name: string }>("SELECT name FROM tenants WHERE id = ?", [req.tenantId]);
    const pdfBytes = await buildWorkflowInsightsPdf(tenant?.name ?? "Tenant", {
      ...summary,
      generated_at: new Date().toISOString(),
      filters_applied: parseFiltersParam(req.query.filters).length,
      show_disabled: isAdmin,
    });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="workflow-insights-report.pdf"`);
    res.send(Buffer.from(pdfBytes));
  });
});

// ---------------------------------------------------------------------------
// GET /api/insights/approvers?division_id=&user_ids=1,2,3 — CMS-267. Users
// with approval access and how many approvals each has made (all-time).
// Tenant admins only; not tied to the adoption-report switch. A single
// ?user_id= is still accepted.
// ---------------------------------------------------------------------------
const MAX_APPROVER_FILTER_USERS = 200;

router.get("/approvers", async (req: Request, res: Response) => {
  const userRoleIds = await getUserRoleIds(req.tenantDb!, req.session!.userId!);
  if (!(await isTenantAdmin(req.tenantDb!, userRoleIds))) {
    res.status(403).json({ error: "forbidden" });
    return;
  }
  const isId = (s: string) => /^[1-9]\d{0,9}$/.test(s);
  const rawDivision = req.query.division_id;
  if (rawDivision !== undefined && rawDivision !== "" && (typeof rawDivision !== "string" || !isId(rawDivision))) {
    res.status(400).json({ error: "invalid_filter", message: "division_id must be a positive integer." });
    return;
  }
  // user_ids=1,2,3 (or repeated), plus the older single user_id.
  const rawUsers = [req.query.user_ids, req.query.user_id].flat().filter((v) => v !== undefined && v !== "");
  const userParts = rawUsers.flatMap((v) => (typeof v === "string" ? v.split(",") : [null])).map((s) => s?.trim() ?? null);
  if (userParts.some((s) => s === null || !isId(s)) || userParts.length > MAX_APPROVER_FILTER_USERS) {
    res.status(400).json({
      error: "invalid_filter",
      message: `user_ids must be up to ${MAX_APPROVER_FILTER_USERS} positive integers, comma-separated.`,
    });
    return;
  }
  res.json(await getApproverStats(req.tenantDb!, {
    divisionId: rawDivision ? Number(rawDivision) : null,
    userIds: [...new Set(userParts.map(Number))],
  }));
});

// ---------------------------------------------------------------------------
// GET /api/insights/adoption — live adoption/usage report for the caller's
// own tenant, over the requested period (?start=&end=, ISO dates; defaults
// to the last 30 days). Computed fresh on every call — see
// services/adoptionReport.ts's doc comment for why that's safe at this
// project's real scale.
// ---------------------------------------------------------------------------
router.get("/adoption", async (req: Request, res: Response) => {
  if (!(await requireTenantAdminGate(req, res))) return;
  const period = parsePeriod(req, res);
  if (!period) return;
  const tenantDb = req.tenantDb!;
  const report = await computeAdoptionReport(tenantDb, req.tenantId!, period);
  res.json(report);
});

// ---------------------------------------------------------------------------
// GET /api/insights/adoption/pdf — same computation as above, rendered as a
// PDF. Takes the same ?start=&end= params so the exported report matches
// whatever period is currently on screen.
// ---------------------------------------------------------------------------
router.get("/adoption/pdf", async (req: Request, res: Response) => {
  if (!(await requireTenantAdminGate(req, res))) return;
  const period = parsePeriod(req, res);
  if (!period) return;
  const tenantDb = req.tenantDb!;
  const [report, storage] = await Promise.all([
    computeAdoptionReport(tenantDb, req.tenantId!, period),
    getAdoptionStorageSummary(tenantDb),
  ]);
  const tenant = await rawDb.get<{ name: string }>("SELECT name FROM tenants WHERE id = ?", [req.tenantId]);
  const pdfBytes = await buildAdoptionReportPdf(tenant?.name ?? "Tenant", {
    ...report,
    storage: storage.configured && storage.usage ? storage.usage : null,
  });
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="adoption-report.pdf"`);
  res.send(Buffer.from(pdfBytes));
});

// GET /api/insights/storage — live S3 usage for the caller's tenant. Hidden
// on the Adoption tab unless this tenant has a complete S3 config.
router.get("/storage", async (req: Request, res: Response) => {
  if (!(await requireTenantAdminGate(req, res))) return;
  const tenantDb = req.tenantDb!;
  try {
    res.json(await getAdoptionStorageSummary(tenantDb));
  } catch (e) {
    req.log.error({ err: e }, "insights storage error");
    res.status(500).json({ error: "server_error" });
  }
});

export default router;
