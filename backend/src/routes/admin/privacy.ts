import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index.js";
import { requireTenantAdmin } from "../../middleware/requireTenantAdmin.js";
import { writeAudit } from "../../services/audit.js";
import {
  listConsents,
  createConsent,
  updateConsent,
  getConsent,
  listDsarRequests,
  getDsarRequest,
  createDsarRequest,
  updateDsarRequest,
  exportDsarData,
  executeErasure,
} from "../../services/dam/privacy.js";

const router: IRouter = Router();
router.use(requireTenantAdmin);

function idOf(req: Request): number | null {
  const id = Number(req.params.id);
  return Number.isInteger(id) && id > 0 ? id : null;
}

router.get("/consents", async (req: Request, res: Response) => {
  res.json({ consents: await listConsents(rawDb, req.tenantId!) });
});

router.post("/consents", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (!body.data_subject_name) { res.status(400).json({ error: "data_subject_name is required" }); return; }
  const id = await createConsent(rawDb, req.tenantId!, body);
  res.status(201).json({ consent: await getConsent(rawDb, req.tenantId!, id) });
});

router.patch("/consents/:id", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const consent = await updateConsent(rawDb, req.tenantId!, id, (req.body ?? {}) as Record<string, unknown>);
  if (!consent) { res.status(404).json({ error: "not_found" }); return; }
  void writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action: "privacy.consent.update",
    module: "compliance",
    targetType: "privacy_consent",
    targetId: id,
    tenantId: req.tenantId ?? null,
    after: { status: consent.status, withdrawn_at: consent.consent_withdrawn_at },
    source: "api",
  });
  res.json({ consent });
});

router.get("/dsar", async (req: Request, res: Response) => {
  res.json({ requests: await listDsarRequests(rawDb, req.tenantId!) });
});

router.post("/dsar", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (!body.data_subject_name) { res.status(400).json({ error: "data_subject_name is required" }); return; }
  const id = await createDsarRequest(rawDb, req.tenantId!, body);
  void writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action: "privacy.dsar.create",
    module: "compliance",
    targetType: "dsar_request",
    targetId: id,
    tenantId: req.tenantId ?? null,
    after: { request_type: body.request_type, data_subject_name: body.data_subject_name },
    source: "api",
  });
  res.status(201).json({ request: await getDsarRequest(rawDb, req.tenantId!, id) });
});

router.patch("/dsar/:id", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const request = await updateDsarRequest(rawDb, req.tenantId!, id, (req.body ?? {}) as Record<string, unknown>);
  if (!request) { res.status(404).json({ error: "not_found" }); return; }
  res.json({ request });
});

router.post("/dsar/:id/export", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const result = await exportDsarData(rawDb, req.tenantId!, id);
  if (!result) { res.status(404).json({ error: "not_found" }); return; }
  void writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action: "privacy.dsar.export",
    module: "compliance",
    targetType: "dsar_request",
    targetId: id,
    tenantId: req.tenantId ?? null,
    after: { asset_count: result.assetCount },
    source: "api",
  });
  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", `attachment; filename="${encodeURIComponent(result.fileName)}"`);
  res.setHeader("Content-Length", String(result.buffer.length));
  res.send(result.buffer);
});

router.post("/dsar/:id/erase", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const result = await executeErasure(rawDb, req.tenantId!, id);
  if (!result) { res.status(404).json({ error: "not_found" }); return; }
  void writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action: "privacy.dsar.erase",
    module: "compliance",
    targetType: "dsar_request",
    targetId: id,
    tenantId: req.tenantId ?? null,
    after: { erased: result.erased, blocked: result.blocked },
    source: "api",
  });
  res.json(result);
});

export default router;
