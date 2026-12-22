/**
 * /api/reports/schedules — scheduled report delivery (Roadmap #101).
 *
 *   GET    /api/reports/schedules[?saved_report_id=N]
 *   POST   /api/reports/schedules
 *   PATCH  /api/reports/schedules/:id
 *   DELETE /api/reports/schedules/:id
 *
 * A separate router from routes/reports.ts, mounted BEFORE it in
 * routes/index.ts, so `/reports/schedules` is claimed before that router's
 * `/:id` patterns would swallow it — the same hand-sequencing the /documents
 * mounts use, and for the same reason.
 *
 * There is deliberately NO "run this schedule now" endpoint. Delivery belongs
 * to the nightly tick in services/scheduler.ts; an on-demand trigger would be a
 * second path into the same mailer, reachable by anyone who can see a shared
 * report, and the thing it would be used for — "let me check what this
 * produces" — is already served by the report's own export endpoint, which
 * returns the file to the person asking instead of mailing it to a list.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth.js";
import { db as rawDb } from "../db/pg/index.js";
import { getUserRoleIds, isTenantAdmin } from "../services/document.js";
import {
  ReportScheduleError,
  createReportSchedule,
  deleteReportSchedule,
  listReportSchedules,
  updateReportSchedule,
  SCHEDULE_FORMATS,
  SCHEDULE_FREQUENCIES,
} from "../services/reportSchedule.js";
import { writeAudit } from "../services/audit.js";

const router: IRouter = Router();
router.use(requireUser);

function sendScheduleError(res: Response, e: unknown): boolean {
  if (e instanceof ReportScheduleError) {
    const status =
      e.code === "not_found" || e.code === "report_not_found" ? 404
      : e.code === "forbidden" ? 403
      : 400;
    res.status(status).json({ error: e.code, message: e.message });
    return true;
  }
  return false;
}

async function isAdmin(req: Request): Promise<boolean> {
  const roleIds = await getUserRoleIds(req.tenantDb!, req.session.userId!);
  return isTenantAdmin(req.tenantDb!, roleIds);
}

router.get("/", async (req: Request, res: Response) => {
  const raw = Number(req.query.saved_report_id);
  const savedReportId = Number.isInteger(raw) && raw > 0 ? raw : undefined;
  res.json({
    schedules: await listReportSchedules(req.tenantDb!, req.session.userId!, savedReportId),
    frequencies: SCHEDULE_FREQUENCIES,
    formats: SCHEDULE_FORMATS,
  });
});

router.post("/", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const reportId = Number(body.saved_report_id);
  if (!Number.isInteger(reportId) || reportId <= 0) {
    res.status(400).json({ error: "invalid_saved_report_id" });
    return;
  }
  try {
    const schedule = await createReportSchedule(req.tenantDb!, req.session.userId!, {
      savedReportId: reportId,
      frequency: body.frequency,
      recipients: body.recipient_emails ?? body.recipients,
      format: body.format,
    });
    void writeAudit(rawDb, {
      actorId: req.session.userId ?? null, actorType: "user", action: "report.schedule.create",
      tenantId: req.tenantId ?? null, module: "reporting",
      targetType: "report_schedule", targetId: schedule.id,
      ipAddress: req.ip ?? null, userAgent: req.get("user-agent") ?? null, source: "api",
    });
    res.status(201).json({ schedule });
  } catch (e) {
    if (sendScheduleError(res, e)) return;
    req.log?.error({ err: (e as Error).message }, "creating a report schedule failed");
    res.status(500).json({ error: "create_schedule_failed" });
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

router.patch("/:id", async (req: Request, res: Response) => {
  const id = idParam(req, res);
  if (id === null) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const schedule = await updateReportSchedule(
      req.tenantDb!, req.session.userId!, await isAdmin(req), id,
      {
        frequency: body.frequency,
        recipients: body.recipient_emails ?? body.recipients,
        format: body.format,
        isActive: body.is_active,
      },
    );
    void writeAudit(rawDb, {
      actorId: req.session.userId ?? null, actorType: "user", action: "report.schedule.update",
      tenantId: req.tenantId ?? null, module: "reporting",
      targetType: "report_schedule", targetId: id,
      ipAddress: req.ip ?? null, userAgent: req.get("user-agent") ?? null, source: "api",
    });
    res.json({ schedule });
  } catch (e) {
    if (sendScheduleError(res, e)) return;
    req.log?.error({ err: (e as Error).message }, "updating a report schedule failed");
    res.status(500).json({ error: "update_schedule_failed" });
  }
});

router.delete("/:id", async (req: Request, res: Response) => {
  const id = idParam(req, res);
  if (id === null) return;
  try {
    await deleteReportSchedule(req.tenantDb!, req.session.userId!, await isAdmin(req), id);
    void writeAudit(rawDb, {
      actorId: req.session.userId ?? null, actorType: "user", action: "report.schedule.delete",
      tenantId: req.tenantId ?? null, module: "reporting",
      targetType: "report_schedule", targetId: id,
      ipAddress: req.ip ?? null, userAgent: req.get("user-agent") ?? null, source: "api",
    });
    res.status(204).end();
  } catch (e) {
    if (sendScheduleError(res, e)) return;
    req.log?.error({ err: (e as Error).message }, "deleting a report schedule failed");
    res.status(500).json({ error: "delete_schedule_failed" });
  }
});

export default router;
