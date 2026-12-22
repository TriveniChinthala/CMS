/**
 * /api/reports — the Custom Report Builder (Roadmap #69).
 *
 *   GET    /api/reports/fields?entity=documents  — the field picker's vocabulary
 *   GET    /api/reports                          — my reports + the tenant's shared ones
 *   POST   /api/reports                          — save a new one
 *   GET    /api/reports/:id                      — one saved definition
 *   PATCH  /api/reports/:id                      — rename / redefine / (un)share
 *   DELETE /api/reports/:id
 *   POST   /api/reports/run                      — run an UNSAVED definition (the preview)
 *   GET    /api/reports/:id/run                  — run a saved one
 *   GET    /api/reports/:id/export?format=csv|pdf
 *
 * Its own router rather than an addition to routes/analytics.ts: that file is
 * a set of fixed, purpose-built aggregates, and this one is a generic query
 * surface with its own CRUD. They share no shapes.
 *
 * AUTHORIZATION, IN ONE PLACE
 * ---------------------------
 * Every run — preview, saved, scheduled, exported — goes through
 * services/reportBuilder.ts's runReport, which applies the SAME document
 * visibility predicate the documents list uses and the SAME brand DAC scope the
 * claims surfaces use. There is deliberately no second execution path and no
 * report-specific access rule; the export endpoints below run the report and
 * then render it, rather than reading rows any other way.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth.js";
import { db as rawDb } from "../db/pg/index.js";
import { getUserRoleIds, isTenantAdmin } from "../services/document.js";
import { resolveEffectiveRoles } from "../services/delegation.js";
import {
  isReportEntity,
  listReportFields,
  runReport,
  FILTER_OPS,
  MAX_REPORT_ROWS,
  REPORT_ENTITIES,
  ReportDefinitionError,
  ReportUnavailableError,
  type ReportResult,
} from "../services/reportBuilder.js";
import {
  SavedReportError,
  createSavedReport,
  definitionOf,
  deleteSavedReport,
  getSavedReport,
  listSavedReports,
  normaliseReportName,
  updateSavedReport,
} from "../services/savedReport.js";
import {
  ReportExportError,
  renderReportCsv,
  renderReportPdf,
  reportFileStem,
} from "../services/reportExport.js";
import { writeAudit } from "../services/audit.js";

const router: IRouter = Router();
router.use(requireUser);

/**
 * The caller's identity, resolved once per request.
 *
 * Effective roles (not raw roles): a user acting under an inbound delegation
 * sees what the delegator's roles let them see everywhere else in this
 * application, and a report is not the place to diverge from that.
 */
async function actor(req: Request): Promise<{
  userId: number; roleIds: number[]; admin: boolean;
}> {
  const userId = req.session.userId!;
  const { effectiveRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  // isTenantAdmin is asked of the user's OWN roles: administering someone
  // else's saved report is not something a delegation should convey.
  const ownRoleIds = await getUserRoleIds(req.tenantDb!, userId);
  return {
    userId,
    roleIds: effectiveRoleIds,
    admin: await isTenantAdmin(req.tenantDb!, ownRoleIds),
  };
}

/** Map the service's typed errors onto status codes, in one place. */
function sendServiceError(res: Response, e: unknown): boolean {
  if (e instanceof ReportDefinitionError) {
    res.status(400).json({ error: e.code, message: e.message });
    return true;
  }
  if (e instanceof ReportUnavailableError) {
    res.status(403).json({ error: e.message });
    return true;
  }
  if (e instanceof SavedReportError) {
    const status = e.code === "not_found" ? 404 : e.code === "forbidden" ? 403 : 400;
    res.status(status).json({ error: e.code, message: e.message });
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// The field vocabulary
// ---------------------------------------------------------------------------

router.get("/fields", (req: Request, res: Response) => {
  const entity = req.query.entity;
  if (!isReportEntity(entity)) {
    res.status(400).json({ error: "unknown_entity", entities: REPORT_ENTITIES });
    return;
  }
  res.json({
    entity,
    fields: listReportFields(entity),
    operators: FILTER_OPS,
    max_rows: MAX_REPORT_ROWS,
  });
});

// ---------------------------------------------------------------------------
// Saved report CRUD
// ---------------------------------------------------------------------------

router.get("/", async (req: Request, res: Response) => {
  const me = await actor(req);
  res.json({ reports: await listSavedReports(req.tenantDb!, me.userId, me.admin) });
});

router.post("/", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const me = await actor(req);
    const report = await createSavedReport(
      req.tenantDb!,
      me.userId,
      normaliseReportName(body.name),
      body.definition ?? body,
      body.is_shared === true || body.is_shared === "true",
    );
    void writeAudit(rawDb, {
      actorId: me.userId, actorType: "user", action: "report.create",
      tenantId: req.tenantId ?? null, module: "reporting",
      targetType: "saved_report", targetId: report.id,
      ipAddress: req.ip ?? null, userAgent: req.get("user-agent") ?? null, source: "api",
    });
    res.status(201).json({ report });
  } catch (e) {
    if (sendServiceError(res, e)) return;
    req.log?.error({ err: (e as Error).message }, "creating a saved report failed");
    res.status(500).json({ error: "create_report_failed" });
  }
});

function idParam(req: Request, res: Response): number | null {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "invalid_id" });
    return null;
  }
  return id;
}

router.get("/:id", async (req: Request, res: Response) => {
  const id = idParam(req, res);
  if (id === null) return;
  const me = await actor(req);
  const report = await getSavedReport(req.tenantDb!, me.userId, me.admin, id);
  if (!report) { res.status(404).json({ error: "not_found" }); return; }
  res.json({ report });
});

router.patch("/:id", async (req: Request, res: Response) => {
  const id = idParam(req, res);
  if (id === null) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const me = await actor(req);
    const report = await updateSavedReport(req.tenantDb!, me.userId, me.admin, id, {
      name: body.name,
      definition: body.definition,
      isShared: body.is_shared,
    });
    void writeAudit(rawDb, {
      actorId: me.userId, actorType: "user", action: "report.update",
      tenantId: req.tenantId ?? null, module: "reporting",
      targetType: "saved_report", targetId: id,
      ipAddress: req.ip ?? null, userAgent: req.get("user-agent") ?? null, source: "api",
    });
    res.json({ report });
  } catch (e) {
    if (sendServiceError(res, e)) return;
    req.log?.error({ err: (e as Error).message }, "updating a saved report failed");
    res.status(500).json({ error: "update_report_failed" });
  }
});

router.delete("/:id", async (req: Request, res: Response) => {
  const id = idParam(req, res);
  if (id === null) return;
  try {
    const me = await actor(req);
    await deleteSavedReport(req.tenantDb!, me.userId, me.admin, id);
    void writeAudit(rawDb, {
      actorId: me.userId, actorType: "user", action: "report.delete",
      tenantId: req.tenantId ?? null, module: "reporting",
      targetType: "saved_report", targetId: id,
      ipAddress: req.ip ?? null, userAgent: req.get("user-agent") ?? null, source: "api",
    });
    res.status(204).end();
  } catch (e) {
    if (sendServiceError(res, e)) return;
    req.log?.error({ err: (e as Error).message }, "deleting a saved report failed");
    res.status(500).json({ error: "delete_report_failed" });
  }
});

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

function runOpts(req: Request): { limit?: number; offset?: number } {
  const limit = Number(req.query.limit);
  const offset = Number(req.query.offset);
  return {
    limit: Number.isInteger(limit) && limit > 0 ? limit : undefined,
    offset: Number.isInteger(offset) && offset > 0 ? offset : undefined,
  };
}

/**
 * Run a definition that has not been saved — the builder's live preview.
 *
 * POST rather than GET because the definition is a structured body, not a query
 * string, and it is a read either way: nothing is persisted.
 */
router.post("/run", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const me = await actor(req);
    const result = await runReport(
      rawDb, req.tenantDb!, req.tenantId!, me.userId, me.roleIds,
      body.definition ?? body,
      runOpts(req),
    );
    res.json(result);
  } catch (e) {
    if (sendServiceError(res, e)) return;
    req.log?.error({ err: (e as Error).message }, "running a report failed");
    res.status(500).json({ error: "run_report_failed" });
  }
});

router.get("/:id/run", async (req: Request, res: Response) => {
  const id = idParam(req, res);
  if (id === null) return;
  try {
    const me = await actor(req);
    const report = await getSavedReport(req.tenantDb!, me.userId, me.admin, id);
    if (!report) { res.status(404).json({ error: "not_found" }); return; }
    const result = await runReport(
      rawDb, req.tenantDb!, req.tenantId!, me.userId, me.roleIds,
      definitionOf(report), runOpts(req),
    );
    res.json({ report: { id: report.id, name: report.name }, ...result });
  } catch (e) {
    if (sendServiceError(res, e)) return;
    req.log?.error({ err: (e as Error).message }, "running a saved report failed");
    res.status(500).json({ error: "run_report_failed" });
  }
});

const EXPORT_FORMATS = ["csv", "pdf"] as const;

/**
 * Export a saved report.
 *
 * The rows are produced by the same runReport call the on-screen run uses, so
 * an export can never contain a row the user could not see in the UI — the
 * export is a rendering of the run, not a second way to read the data.
 */
router.get("/:id/export", async (req: Request, res: Response) => {
  const id = idParam(req, res);
  if (id === null) return;
  const raw = req.query.format;
  const format = raw === undefined ? "csv" : String(raw).toLowerCase();
  if (!(EXPORT_FORMATS as readonly string[]).includes(format)) {
    res.status(400).json({ error: "invalid_format", message: "format must be csv or pdf" });
    return;
  }

  try {
    const me = await actor(req);
    const report = await getSavedReport(req.tenantDb!, me.userId, me.admin, id);
    if (!report) { res.status(404).json({ error: "not_found" }); return; }

    // Exports take the full row cap rather than the screen's page size: the
    // point of a CSV is the whole answer.
    const result: ReportResult = await runReport(
      rawDb, req.tenantDb!, req.tenantId!, me.userId, me.roleIds,
      definitionOf(report), { limit: MAX_REPORT_ROWS },
    );

    const stem = reportFileStem(report.name);
    void writeAudit(rawDb, {
      actorId: me.userId, actorType: "user", action: `report.export.${format}`,
      tenantId: req.tenantId ?? null, module: "reporting",
      targetType: "saved_report", targetId: id,
      ipAddress: req.ip ?? null, userAgent: req.get("user-agent") ?? null, source: "api",
    });

    if (format === "pdf") {
      const runner = await req.tenantDb!.get<{ name: string }>(
        "SELECT name FROM users WHERE id = ?", [me.userId],
      );
      const pdf = await renderReportPdf({
        reportName: report.name,
        result,
        generatedAt: new Date(),
        runByName: runner?.name ?? null,
      });
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${stem}.pdf"`);
      res.send(pdf);
      return;
    }

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${stem}.csv"`);
    res.send(renderReportCsv(result));
  } catch (e) {
    if (e instanceof ReportExportError) {
      // CSV export still works — this environment simply has no LibreOffice.
      res.status(503).json({ error: e.code, message: e.message });
      return;
    }
    if (sendServiceError(res, e)) return;
    req.log?.error({ err: (e as Error).message }, "exporting a report failed");
    res.status(500).json({ error: "export_report_failed" });
  }
});

export default router;
