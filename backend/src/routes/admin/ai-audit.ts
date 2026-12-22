/**
 * Tenant-admin view of the AI interaction audit trail (F13).
 *
 * Mounted behind requireTenantAdmin in routes/admin/index.ts. That gate is
 * doing real work here rather than being boilerplate: `system_prompt` on these
 * rows deliberately contains approved claim text, PI content and brand
 * guidelines (see migration 100), so the list endpoint returns only metadata
 * and the prompts are served one row at a time from the detail endpoint.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index.js";
import {
  AI_SURFACES,
  getAiAuditDetail,
  listAiAudit,
} from "../../services/ai/audit-trail.js";
import { getModelInfo } from "../../services/ai/audit-trail.js";

const router: IRouter = Router();

function intOrUndefined(raw: unknown): number | undefined {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** The surface filter's options, plus the model currently configured (F15). */
router.get("/meta", (_req: Request, res: Response) => {
  res.json({ surfaces: AI_SURFACES, model: getModelInfo() });
});

router.get("/", async (req: Request, res: Response) => {
  const q = req.query;
  const surface = typeof q.surface === "string" && q.surface !== "all" ? q.surface : undefined;
  if (surface && !(AI_SURFACES as readonly string[]).includes(surface)) {
    res.status(400).json({ error: "unknown_surface" });
    return;
  }
  const result = await listAiAudit(rawDb, req.tenantId!, {
    surface,
    documentId: intOrUndefined(q.document_id),
    userId: intOrUndefined(q.user_id),
    status: typeof q.status === "string" && q.status !== "all" ? q.status : undefined,
    dateFrom: typeof q.date_from === "string" ? q.date_from : undefined,
    dateTo: typeof q.date_to === "string" ? q.date_to : undefined,
    page: intOrUndefined(q.page) ?? 1,
    pageSize: intOrUndefined(q.page_size) ?? 50,
  });
  res.json(result);
});

router.get("/:id", async (req: Request, res: Response) => {
  const id = intOrUndefined(req.params.id);
  if (id === undefined) { res.status(400).json({ error: "invalid_id" }); return; }
  const row = await getAiAuditDetail(rawDb, req.tenantId!, id);
  if (!row) { res.status(404).json({ error: "not_found" }); return; }
  res.json({ entry: row });
});

export default router;
