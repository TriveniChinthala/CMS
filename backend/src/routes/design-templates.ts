// Section B — design template browsing (any tenant user, read-only) +
// authoring (tenant admin). Mounted at /api/design-templates.
import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth";
import { requireTenantAdmin } from "../middleware/requireTenantAdmin";
import {
  listDesignTemplates, getDesignTemplateWithZones, createDesignTemplate,
  updateDesignTemplate, duplicateDesignTemplate, replaceDesignTemplateZones, type ZoneInput,
} from "../services/designTemplates";

const ZONE_TYPES = [
  "brand_header", "brand_footer", "headline", "subheadline", "body_text", "image_zone",
  "claims_zone", "safety_info", "references", "chart_zone", "table_zone", "cta_zone",
  "disclaimer", "pi_section", "isi_section", "indication_statement", "logo_zone",
  "packshot_zone", "qr_code", "social_icons", "unsubscribe", "email_preheader", "video_zone",
];

const router: IRouter = Router();
router.use(requireUser);

router.get("/", async (req: Request, res: Response) => {
  const subtypeCode = typeof req.query.subtype_code === "string" ? req.query.subtype_code : undefined;
  const brandId = req.query.brand_id != null ? Number(req.query.brand_id) : undefined;
  res.json({ templates: await listDesignTemplates(req.tenantDb!, { subtypeCode, brandId }) });
});

router.get("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const result = await getDesignTemplateWithZones(req.tenantDb!, id);
  if (!result) { res.status(404).json({ error: "not_found" }); return; }
  res.json(result);
});

router.post("/", requireTenantAdmin, async (req: Request, res: Response) => {
  const body = req.body ?? {};
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const subtypeCode = typeof body.subtypeCode === "string" ? body.subtypeCode.trim() : "";
  if (!name || name.length > 200) { res.status(400).json({ error: "invalid_name" }); return; }
  if (!subtypeCode) { res.status(400).json({ error: "invalid_subtype_code" }); return; }
  const orientation = body.orientation === "landscape" ? "landscape" : "portrait";
  const template = await createDesignTemplate(req.tenantDb!, {
    name, subtypeCode,
    pageWidthMm: Number(body.pageWidthMm) || 210,
    pageHeightMm: Number(body.pageHeightMm) || 297,
    pageCount: Number(body.pageCount) || 1,
    orientation,
    brandId: body.brandId != null ? Number(body.brandId) : null,
    createdBy: req.session.userId!,
  });
  res.status(201).json(template);
});

router.patch("/:id", requireTenantAdmin, async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const body = req.body ?? {};
  const template = await updateDesignTemplate(req.tenantDb!, id, {
    name: typeof body.name === "string" ? body.name.trim() : undefined,
    templateData: body.templateData && typeof body.templateData === "object" ? body.templateData : undefined,
    isActive: typeof body.isActive === "boolean" ? body.isActive : undefined,
  });
  if (!template) { res.status(404).json({ error: "not_found" }); return; }
  res.json(template);
});

// Full-replace save from the visual zone editor. The client always sends
// every zone currently on the canvas (across all pages) — see
// pages/admin/TemplateZoneEditor.tsx.
router.put("/:id/zones", requireTenantAdmin, async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const rawZones = req.body?.zones;
  if (!Array.isArray(rawZones)) { res.status(400).json({ error: "invalid_zones" }); return; }

  const zones: ZoneInput[] = [];
  for (const [i, z] of rawZones.entries()) {
    if (typeof z.zoneName !== "string" || !z.zoneName.trim()) { res.status(400).json({ error: "invalid_zone_name", index: i }); return; }
    if (!ZONE_TYPES.includes(z.zoneType)) { res.status(400).json({ error: "invalid_zone_type", index: i, zoneType: z.zoneType }); return; }
    if (![z.pageNumber, z.x, z.y, z.width, z.height].every((n) => typeof n === "number" && Number.isFinite(n))) {
      res.status(400).json({ error: "invalid_geometry", index: i }); return;
    }
    zones.push({
      zoneName: z.zoneName.trim(), zoneType: z.zoneType, pageNumber: z.pageNumber,
      x: z.x, y: z.y, width: z.width, height: z.height,
      isEditable: !!z.isEditable, isRequired: !!z.isRequired,
      constraints: z.constraints && typeof z.constraints === "object" ? z.constraints : {},
      defaultContent: z.defaultContent && typeof z.defaultContent === "object" ? z.defaultContent : null,
      helpText: typeof z.helpText === "string" ? z.helpText : null,
      mlrChecks: Array.isArray(z.mlrChecks) ? z.mlrChecks.filter((n: unknown) => Number.isInteger(n)) : [],
      sortOrder: i,
    });
  }

  try {
    const saved = await replaceDesignTemplateZones(req.tenantDb!, id, zones);
    res.json({ zones: saved });
  } catch (err) {
    if (err instanceof Error && /not found/.test(err.message)) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    throw err;
  }
});

router.post("/:id/duplicate", requireTenantAdmin, async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const brandId = Number(req.body?.brandId);
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  if (!Number.isFinite(brandId) || brandId <= 0) { res.status(400).json({ error: "invalid_brand_id" }); return; }
  if (!name) { res.status(400).json({ error: "invalid_name" }); return; }
  const result = await duplicateDesignTemplate(req.tenantDb!, id, { brandId, name, createdBy: req.session.userId! });
  if (!result) { res.status(404).json({ error: "not_found" }); return; }
  res.status(201).json(result);
});

export default router;
