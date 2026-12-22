/**
 * Campaigns (F4). Mounted at /api/campaigns.
 *
 * A top-level resource rather than a participant in the hand-sequenced
 * /documents mounts, for the same reason review-meetings.ts is: a campaign is
 * not a document.
 *
 * Authorization: any tenant user may manage campaigns, the same latitude review
 * meetings and binders get — a campaign is a shared planning surface, and gating
 * it behind tenant-admin would make it useless to the marketers who run it. What
 * is gated is DOCUMENT visibility, which services/campaign.ts delegates to the
 * existing canRead in both directions.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../db/pg/index.js";
import { requireUser } from "../middleware/auth.js";
import { writeAudit } from "../services/audit.js";
import {
  CAMPAIGN_STATUSES,
  CampaignError,
  addDocumentToCampaign,
  createCampaign,
  deleteCampaign,
  getCampaign,
  listCampaignDocuments,
  listCampaigns,
  removeDocumentFromCampaign,
  updateCampaign,
} from "../services/campaign.js";

const router: IRouter = Router();
router.use(requireUser);

function parseId(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function sendCampaignError(res: Response, e: CampaignError): void {
  const status =
    e.code === "campaign_not_found" || e.code === "document_not_found" ? 404
      : e.code === "document_not_readable" ? 403
        : 400;
  res.status(status).json({ error: e.code, message: e.message });
}

function auditCtx(req: Request) {
  return {
    actorId: req.session.userId ?? null,
    actorType: "user" as const,
    tenantId: req.tenantId ?? null,
    module: "documents",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    source: "ui" as const,
  };
}

router.get("/statuses", (_req: Request, res: Response) => {
  res.json({ statuses: CAMPAIGN_STATUSES });
});

router.get("/", async (req: Request, res: Response) => {
  const status = typeof req.query.status === "string" && req.query.status !== "all"
    ? req.query.status : undefined;
  const brandId = parseId(req.query.brand_id) ?? undefined;
  res.json({ campaigns: await listCampaigns(req.tenantDb!, { status, brandId }) });
});

router.get("/:id", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const campaign = await getCampaign(req.tenantDb!, id);
  if (!campaign) { res.status(404).json({ error: "campaign_not_found" }); return; }
  try {
    const documents = await listCampaignDocuments(req.tenantDb!, id, req.session.userId!);
    res.json({ campaign, documents });
  } catch (e) {
    if (e instanceof CampaignError) { sendCampaignError(res, e); return; }
    throw e;
  }
});

router.post("/", async (req: Request, res: Response) => {
  try {
    const campaign = await createCampaign(req.tenantDb!, req.body ?? {}, req.session.userId!);
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "campaign.create",
      entityType: "campaign",
      entityId: String(campaign.id),
      entityLabel: campaign.name,
      targetType: "campaign",
      targetId: campaign.id,
      after: { id: campaign.id, name: campaign.name, status: campaign.status },
    }).catch(() => undefined);
    res.status(201).json({ campaign });
  } catch (e) {
    if (e instanceof CampaignError) { sendCampaignError(res, e); return; }
    throw e;
  }
});

router.patch("/:id", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const before = await getCampaign(req.tenantDb!, id);
  try {
    const campaign = await updateCampaign(req.tenantDb!, id, req.body ?? {});
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "campaign.update",
      entityType: "campaign",
      entityId: String(id),
      entityLabel: campaign.name,
      targetType: "campaign",
      targetId: id,
      before: before ? { name: before.name, status: before.status } : undefined,
      after: { name: campaign.name, status: campaign.status },
    }).catch(() => undefined);
    res.json({ campaign });
  } catch (e) {
    if (e instanceof CampaignError) { sendCampaignError(res, e); return; }
    throw e;
  }
});

router.delete("/:id", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const before = await getCampaign(req.tenantDb!, id);
  try {
    await deleteCampaign(req.tenantDb!, id);
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "campaign.delete",
      entityType: "campaign",
      entityId: String(id),
      entityLabel: before?.name ?? String(id),
      targetType: "campaign",
      targetId: id,
      before: before ? { id, name: before.name } : undefined,
    }).catch(() => undefined);
    res.status(204).end();
  } catch (e) {
    if (e instanceof CampaignError) { sendCampaignError(res, e); return; }
    throw e;
  }
});

router.post("/:id/documents", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const documentId = parseId(body.document_id);
  if (documentId === null) { res.status(400).json({ error: "document_id is required" }); return; }
  try {
    await addDocumentToCampaign(req.tenantDb!, id, documentId, req.session.userId!, {
      channel: body.channel,
      contentType: body.content_type,
    });
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "campaign.document.add",
      entityType: "campaign",
      entityId: String(id),
      targetType: "document",
      targetId: documentId,
      after: { campaign_id: id, document_id: documentId, channel: body.channel ?? null },
    }).catch(() => undefined);
    res.status(201).json({
      documents: await listCampaignDocuments(req.tenantDb!, id, req.session.userId!),
    });
  } catch (e) {
    if (e instanceof CampaignError) { sendCampaignError(res, e); return; }
    throw e;
  }
});

router.delete("/:id/documents/:documentId", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  const documentId = parseId(req.params.documentId);
  if (id === null || documentId === null) { res.status(400).json({ error: "invalid_id" }); return; }
  try {
    await removeDocumentFromCampaign(req.tenantDb!, id, documentId, req.session.userId!);
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "campaign.document.remove",
      entityType: "campaign",
      entityId: String(id),
      targetType: "document",
      targetId: documentId,
      before: { campaign_id: id, document_id: documentId },
    }).catch(() => undefined);
    res.status(204).end();
  } catch (e) {
    if (e instanceof CampaignError) { sendCampaignError(res, e); return; }
    throw e;
  }
});

export default router;
