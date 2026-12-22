// Section B — Brand Guidelines Engine. Mounted at /api/admin/brand-guidelines
// behind requireTenantAdmin (see routes/admin/index.ts). brandId route param
// of "0" means the tenant-wide default (brand_id IS NULL).
import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index";
import { writeAudit } from "../../services/audit";
import {
  listBrandGuidelines, getBrandGuidelines, createBrandGuidelines,
  updateBrandGuidelines, deleteBrandGuidelines, type GuidelinesPatch,
} from "../../services/brandDesignGuidelines";

const router: IRouter = Router();

const HEX_RE = /^#[0-9a-fA-F]{6}$/;
const LOGO_POSITIONS = ["top-left", "top-right", "top-center"];

function parsePatch(body: Record<string, unknown>, res: Response): GuidelinesPatch | null {
  const patch: GuidelinesPatch = {};
  const colorFields: [string, keyof GuidelinesPatch][] = [
    ["primaryColor", "primaryColor"], ["secondaryColor", "secondaryColor"],
    ["accentColor", "accentColor"], ["backgroundColor", "backgroundColor"], ["textColor", "textColor"],
  ];
  for (const [key, patchKey] of colorFields) {
    if (body[key] !== undefined) {
      if (typeof body[key] !== "string" || !HEX_RE.test(body[key] as string)) {
        res.status(400).json({ error: "invalid_color", field: key });
        return null;
      }
      (patch as Record<string, unknown>)[patchKey] = body[key];
    }
  }
  if (body.approvedColors !== undefined) {
    const arr = body.approvedColors;
    if (!Array.isArray(arr) || !arr.every((c) => typeof c === "string" && HEX_RE.test(c))) {
      res.status(400).json({ error: "invalid_approved_colors" });
      return null;
    }
    patch.approvedColors = arr;
  }
  if (body.approvedFonts !== undefined) {
    const arr = body.approvedFonts;
    if (!Array.isArray(arr) || !arr.every((f) => typeof f === "string" && f.trim().length > 0)) {
      res.status(400).json({ error: "invalid_approved_fonts" });
      return null;
    }
    patch.approvedFonts = arr;
  }
  if (body.primaryFont !== undefined) patch.primaryFont = String(body.primaryFont);
  if (body.secondaryFont !== undefined) patch.secondaryFont = String(body.secondaryFont);
  const sizeFields: (keyof GuidelinesPatch)[] = ["heading1Size", "heading2Size", "heading3Size", "bodySize", "captionSize", "footnoteSize"];
  for (const key of sizeFields) {
    if (body[key] !== undefined) {
      const n = Number(body[key]);
      if (!Number.isInteger(n) || n < 6 || n > 200) { res.status(400).json({ error: "invalid_size", field: key }); return null; }
      (patch as Record<string, unknown>)[key] = n;
    }
  }
  if (body.logoWidthMm !== undefined) patch.logoWidthMm = Number(body.logoWidthMm);
  if (body.headerHeightMm !== undefined) patch.headerHeightMm = Number(body.headerHeightMm);
  if (body.footerHeightMm !== undefined) patch.footerHeightMm = Number(body.footerHeightMm);
  if (body.safetySectionMinPct !== undefined) patch.safetySectionMinPct = Number(body.safetySectionMinPct);
  if (body.logoPosition !== undefined) {
    if (!LOGO_POSITIONS.includes(body.logoPosition as string)) { res.status(400).json({ error: "invalid_logo_position" }); return null; }
    patch.logoPosition = body.logoPosition as GuidelinesPatch["logoPosition"];
  }
  if (body.approvalCodePosition !== undefined) patch.approvalCodePosition = String(body.approvalCodePosition);
  if (body.disclaimerText !== undefined) patch.disclaimerText = String(body.disclaimerText);
  if (body.copyrightText !== undefined) patch.copyrightText = String(body.copyrightText);
  return patch;
}

function auditCtx(req: Request) {
  return {
    actorId: req.session.userId!,
    actorType: "user" as const,
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  };
}

router.get("/", async (req: Request, res: Response) => {
  res.json({ guidelines: await listBrandGuidelines(req.tenantDb!) });
});

router.get("/:brandId", async (req: Request, res: Response) => {
  const brandId = Number(req.params.brandId);
  if (!Number.isFinite(brandId) || brandId < 0) { res.status(400).json({ error: "invalid_brand_id" }); return; }
  const row = await getBrandGuidelines(req.tenantDb!, brandId || null);
  if (!row) { res.status(404).json({ error: "not_found" }); return; }
  res.json(row);
});

router.post("/", async (req: Request, res: Response) => {
  const brandId = Number(req.body?.brandId);
  if (!Number.isFinite(brandId) || brandId <= 0) { res.status(400).json({ error: "invalid_brand_id" }); return; }
  const patch = parsePatch(req.body ?? {}, res);
  if (!patch) return;
  try {
    const row = await createBrandGuidelines(req.tenantDb!, brandId, patch);
    await writeAudit(rawDb, {
      ...auditCtx(req), action: "brand_guidelines.created", targetType: "brand_design_guidelines", targetId: row.id,
      after: { tenant_id: req.tenantId, brand_id: brandId },
    });
    res.status(201).json(row);
  } catch (err) {
    if (err instanceof Error && err.message === "guidelines_already_exist") {
      res.status(409).json({ error: "guidelines_already_exist" });
      return;
    }
    throw err;
  }
});

router.put("/:brandId", async (req: Request, res: Response) => {
  const brandId = Number(req.params.brandId);
  if (!Number.isFinite(brandId) || brandId < 0) { res.status(400).json({ error: "invalid_brand_id" }); return; }
  const patch = parsePatch(req.body ?? {}, res);
  if (!patch) return;
  const before = await getBrandGuidelines(req.tenantDb!, brandId || null);
  if (!before) { res.status(404).json({ error: "not_found" }); return; }
  const after = await updateBrandGuidelines(req.tenantDb!, brandId || null, patch);
  await writeAudit(rawDb, {
    ...auditCtx(req), action: "brand_guidelines.updated", targetType: "brand_design_guidelines", targetId: before.id,
    before, after,
  });
  res.json(after);
});

router.delete("/:brandId", async (req: Request, res: Response) => {
  const brandId = Number(req.params.brandId);
  if (!Number.isFinite(brandId) || brandId <= 0) { res.status(400).json({ error: "cannot_delete_default" }); return; }
  const before = await getBrandGuidelines(req.tenantDb!, brandId);
  const deleted = await deleteBrandGuidelines(req.tenantDb!, brandId);
  if (!deleted) { res.status(404).json({ error: "not_found" }); return; }
  await writeAudit(rawDb, {
    ...auditCtx(req), action: "brand_guidelines.deleted", targetType: "brand_design_guidelines", targetId: before!.id, before,
  });
  res.json({ ok: true });
});

export default router;
