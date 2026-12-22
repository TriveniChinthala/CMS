/**
 * Binder templates — tenant-admin console (Veeva "Managing Binder Templates").
 * Mounted at /api/admin/binder-templates behind requireTenantAdmin.
 *
 * Users pick an ACTIVE template from the "new binder" dialog through
 * GET /api/document-binders/templates; everything here is administration:
 * list (all statuses), create, edit structure, enable/disable, Save As (copy),
 * delete. See services/binderTemplates.ts for the structure format, the
 * validation and the caps.
 */
import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index.js";
import { requireTenantAdmin } from "../../middleware/requireTenantAdmin.js";
import { BinderValidationError, type BinderAuditActor } from "../../services/documentBinder.js";
import {
  copyTemplate,
  createTemplate,
  deleteTemplate,
  getTemplate,
  listTemplates,
  updateTemplate,
} from "../../services/binderTemplates.js";

const router: IRouter = Router();
router.use(requireTenantAdmin);

function actorOf(req: Request): BinderAuditActor {
  return {
    actorId: req.session.userId ?? null,
    tenantId: req.tenantId!,
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    source: "api",
  };
}

function idOf(req: Request): number | null {
  const n = Number(req.params.id);
  return Number.isInteger(n) && n > 0 ? n : null;
}

async function handle(req: Request, res: Response, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof BinderValidationError) {
      const status = e.code === "template_not_found" ? 404
        : e.code === "template_name_taken" || e.code === "rule_cap_reached" ? 409 : 400;
      res.status(status).json({ error: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) });
      return;
    }
    req.log?.error({ err: (e as Error).message }, "binder template request failed");
    res.status(500).json({ error: "binder_template_request_failed" });
  }
}

router.get("/", async (req: Request, res: Response) => {
  await handle(req, res, async () => { res.json({ templates: await listTemplates(req.tenantDb!) }); });
});

router.post("/", async (req: Request, res: Response) => {
  await handle(req, res, async () => {
    res.status(201).json({ template: await createTemplate(req.tenantDb!, rawDb, actorOf(req), (req.body ?? {}) as Record<string, unknown>) });
  });
});

router.get("/:id", async (req: Request, res: Response) => {
  await handle(req, res, async () => {
    const id = idOf(req);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
    const t = await getTemplate(req.tenantDb!, id);
    if (!t) { res.status(404).json({ error: "template_not_found" }); return; }
    res.json({ template: t });
  });
});

router.put("/:id", async (req: Request, res: Response) => {
  await handle(req, res, async () => {
    const id = idOf(req);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
    res.json({ template: await updateTemplate(req.tenantDb!, rawDb, actorOf(req), id, (req.body ?? {}) as Record<string, unknown>) });
  });
});

router.post("/:id/copy", async (req: Request, res: Response) => {
  await handle(req, res, async () => {
    const id = idOf(req);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
    res.status(201).json({ template: await copyTemplate(req.tenantDb!, rawDb, actorOf(req), id, (req.body ?? {}) as Record<string, unknown>) });
  });
});

router.delete("/:id", async (req: Request, res: Response) => {
  await handle(req, res, async () => {
    const id = idOf(req);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
    await deleteTemplate(req.tenantDb!, rawDb, actorOf(req), id);
    res.status(204).end();
  });
});

export default router;
