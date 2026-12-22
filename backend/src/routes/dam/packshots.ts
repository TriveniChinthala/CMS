import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index.js";
import { requireUser } from "../../middleware/auth.js";
import { writeAudit } from "../../services/audit.js";
import {
  listPackShots,
  getPackShot,
  getPackShotVersions,
  createPackShot,
  supersedePackShot,
  getPackShotUsage,
  getOutdatedPackShotUsage,
  submitPackShot,
  approvePackShot,
  rejectPackShot,
  listPendingApproval,
  isPackShotReviewer,
} from "../../services/dam/packshot-service.js";

const router: IRouter = Router();
router.use(requireUser);

function idOf(req: Request): number | null {
  const id = Number(req.params.id);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function audit(req: Request, action: string, packShotId: number, after: unknown): void {
  void writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action,
    module: "dam",
    targetType: "pack_shot",
    targetId: packShotId,
    entityType: "pack_shot",
    entityId: String(packShotId),
    tenantId: req.tenantId ?? null,
    after,
    source: "api",
  });
}

// Literal paths first — Express would otherwise match them as /:id.
router.get("/pending-approval", async (req: Request, res: Response) => {
  res.json({ packShots: await listPendingApproval(rawDb, req.tenantId!) });
});

router.get("/outdated-usage", async (req: Request, res: Response) => {
  res.json({ outdated: await getOutdatedPackShotUsage(rawDb, req.tenantId!) });
});

router.get("/", async (req: Request, res: Response) => {
  const brandId = req.query.brand_id != null ? Number(req.query.brand_id) : undefined;
  const isCurrentRaw = req.query.is_current;
  res.json({
    packShots: await listPackShots(rawDb, req.tenantId!, {
      brandId: Number.isInteger(brandId) ? brandId : undefined,
      countryCode: typeof req.query.country_code === "string" ? req.query.country_code : undefined,
      isCurrent: isCurrentRaw == null ? undefined : isCurrentRaw === "true" || isCurrentRaw === "1",
      approvalStatus:
        typeof req.query.approval_status === "string" ? req.query.approval_status : undefined,
    }),
  });
});

router.get("/:id", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const packShot = await getPackShot(rawDb, req.tenantId!, id);
  if (!packShot) { res.status(404).json({ error: "not_found" }); return; }
  const [usage, versions] = await Promise.all([
    getPackShotUsage(rawDb, req.tenantId!, id),
    getPackShotVersions(rawDb, req.tenantId!, packShot.brand_id, packShot.country_code),
  ]);
  res.json({ packShot, usage, versions });
});

router.get("/:id/usage", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  res.json({ usage: await getPackShotUsage(rawDb, req.tenantId!, id) });
});

router.post("/", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as {
    brand_id?: unknown; sku_id?: unknown; country_code?: unknown; asset_id?: unknown;
    artwork_reference?: unknown; notes?: unknown;
  };
  const brandId = Number(body.brand_id);
  const assetId = Number(body.asset_id);
  const countryCode = typeof body.country_code === "string" ? body.country_code.trim() : "";
  if (!Number.isInteger(brandId) || !Number.isInteger(assetId) || !countryCode) {
    res.status(400).json({ error: "brand_id, country_code and asset_id are required" });
    return;
  }
  const brand = await req.tenantDb!.get<{ id: number }>("SELECT id FROM brands WHERE id = ?", [brandId]);
  if (!brand) { res.status(404).json({ error: "brand_not_found" }); return; }
  const asset = await req.tenantDb!.get<{ id: number }>("SELECT id FROM assets WHERE id = ?", [assetId]);
  if (!asset) { res.status(404).json({ error: "asset_not_found" }); return; }

  const skuId = body.sku_id == null || body.sku_id === "" ? null : Number(body.sku_id);
  const packShot = await createPackShot(rawDb, req.tenantId!, {
    brandId,
    skuId: skuId != null && Number.isInteger(skuId) ? skuId : null,
    countryCode,
    assetId,
    artworkReference: typeof body.artwork_reference === "string" ? body.artwork_reference : null,
    notes: typeof body.notes === "string" ? body.notes : null,
    createdBy: req.session.userId!,
  });
  audit(req, "packshot.create", packShot.id, {
    brand_id: brandId, country_code: countryCode, version: packShot.version,
  });
  res.status(201).json({ packShot });
});

router.put("/:id/supersede", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const body = (req.body ?? {}) as { asset_id?: unknown; artwork_reference?: unknown; notes?: unknown };
  const assetId = Number(body.asset_id);
  if (!Number.isInteger(assetId)) { res.status(400).json({ error: "asset_id is required" }); return; }
  const asset = await req.tenantDb!.get<{ id: number }>("SELECT id FROM assets WHERE id = ?", [assetId]);
  if (!asset) { res.status(404).json({ error: "asset_not_found" }); return; }
  try {
    const packShot = await supersedePackShot(rawDb, req.tenantId!, id, {
      assetId,
      artworkReference: typeof body.artwork_reference === "string" ? body.artwork_reference : null,
      notes: typeof body.notes === "string" ? body.notes : null,
      createdBy: req.session.userId!,
    });
    audit(req, "packshot.supersede", packShot.id, { superseded_id: id, version: packShot.version });
    res.status(201).json({ packShot });
  } catch (e) {
    if ((e as Error).message === "not_found") { res.status(404).json({ error: "not_found" }); return; }
    throw e;
  }
});

router.post("/:id/submit", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const packShot = await submitPackShot(rawDb, req.tenantId!, id, req.session.userId!);
  if (!packShot) { res.status(404).json({ error: "not_found" }); return; }
  audit(req, "packshot.submit", id, { approval_status: "submitted" });
  res.json({ packShot });
});

router.post("/:id/approve", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  if (!(await isPackShotReviewer(rawDb, req.tenantId!, req.session.userId!))) {
    res.status(403).json({ error: "reviewer_role_required" });
    return;
  }
  const notes = typeof (req.body ?? {}).review_notes === "string" ? req.body.review_notes : null;
  const packShot = await approvePackShot(rawDb, req.tenantId!, id, req.session.userId!, notes);
  if (!packShot) { res.status(404).json({ error: "not_found" }); return; }
  audit(req, "packshot.approve", id, { approval_status: "approved" });
  res.json({ packShot });
});

router.post("/:id/reject", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  if (!(await isPackShotReviewer(rawDb, req.tenantId!, req.session.userId!))) {
    res.status(403).json({ error: "reviewer_role_required" });
    return;
  }
  const notes = typeof (req.body ?? {}).review_notes === "string" ? req.body.review_notes.trim() : "";
  if (!notes) { res.status(400).json({ error: "review_notes is required" }); return; }
  const packShot = await rejectPackShot(rawDb, req.tenantId!, id, req.session.userId!, notes);
  if (!packShot) { res.status(404).json({ error: "not_found" }); return; }
  audit(req, "packshot.reject", id, { approval_status: "pending", review_notes: notes });
  res.json({ packShot });
});

export default router;
