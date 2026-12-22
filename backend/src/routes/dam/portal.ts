import { malwareBlock } from "../../services/malwareScan.js";
import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index.js";
import { requireUser } from "../../middleware/auth.js";
import { getDriverForAsset } from "../../services/storageConfig.js";
import { EXTENSION_TO_MIME } from "../../services/assetStorage.js";
import {
  getPortalConfig,
  brandsForPortalUser,
  getPortalCategories,
  searchPortalAssets,
  portalCanAccessAsset,
} from "../../services/dam/portal.js";
import { getRendition } from "../../services/dam/rendition-engine.js";
import { logDownload } from "../../services/dam/rights-manager.js";

const router: IRouter = Router();
router.use(requireUser);

router.get("/config", async (req: Request, res: Response) => {
  const config = await getPortalConfig(rawDb, req.tenantId!);
  res.json({
    config: {
      is_enabled: config.is_enabled,
      portal_title: config.portal_title,
      welcome_message: config.welcome_message,
      custom_css: config.custom_css,
      logo_path: config.logo_path,
    },
  });
});

router.get("/brands", async (req: Request, res: Response) => {
  res.json({ brands: await brandsForPortalUser(rawDb, req.tenantId!, req.session.userId!) });
});

router.get("/categories", async (req: Request, res: Response) => {
  res.json(await getPortalCategories(rawDb, req.tenantId!, req.session.userId!));
});

router.get("/assets", async (req: Request, res: Response) => {
  const brandId = Number(req.query.brand_id);
  const collectionId = Number(req.query.collection_id);
  res.json(
    await searchPortalAssets(rawDb, req.tenantId!, req.session.userId!, {
      q: typeof req.query.q === "string" ? req.query.q : undefined,
      brandId: Number.isInteger(brandId) && brandId > 0 ? brandId : undefined,
      assetType: typeof req.query.asset_type === "string" ? req.query.asset_type : undefined,
      countryCode: typeof req.query.country_code === "string" ? req.query.country_code : undefined,
      collectionId: Number.isInteger(collectionId) && collectionId > 0 ? collectionId : undefined,
      page: Number(req.query.page) || 1,
      pageSize: Number(req.query.page_size) || 48,
    }),
  );
});

// Controlled download: the portal gate runs first, so an asset outside the
// user's brand scope (or not approved) is a 404 even with a guessed id.
router.get("/assets/:id/download", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) { res.status(400).json({ error: "invalid_id" }); return; }
  if (!(await portalCanAccessAsset(rawDb, req.tenantId!, req.session.userId!, id))) {
    res.status(404).json({ error: "not_found" });
    return;
  }

  const asset = await req.tenantDb!.get<{
    file_name: string; mime_type: string; file_path: string; storage_provider: string | null; scan_status: string;
  }>("SELECT file_name, mime_type, file_path, storage_provider, scan_status FROM assets WHERE id = ?", [id]);
  if (!asset) { res.status(404).json({ error: "not_found" }); return; }
  const blocked = malwareBlock(asset);
  if (blocked) { res.status(403).json(blocked); return; }

  const code = typeof req.query.rendition === "string" ? req.query.rendition : null;
  let relPath = asset.file_path;
  let fileName = asset.file_name;
  let mime = asset.mime_type;
  let provider = asset.storage_provider;
  let renditionId: number | null = null;
  if (code) {
    const rendition = await getRendition(rawDb, req.tenantId!, id, code);
    if (!rendition) { res.status(404).json({ error: "rendition_not_found" }); return; }
    relPath = rendition.file_path;
    fileName = rendition.file_name;
    mime = EXTENSION_TO_MIME[rendition.format] ?? `image/${rendition.format}`;
    provider = rendition.storage_provider;
    renditionId = rendition.id;
  }

  let bytes: Buffer;
  try {
    const driver = await getDriverForAsset(req.tenantId!, req.tenantDb!, provider);
    bytes = await driver.read(relPath);
  } catch {
    res.status(404).json({ error: "file_missing" });
    return;
  }

  await logDownload(rawDb, req.tenantId!, {
    assetId: id,
    renditionId,
    userId: req.session.userId!,
    purpose: "brand_portal",
    ipAddress: req.ip ?? null,
  });

  res.setHeader("Content-Type", mime);
  res.setHeader("Content-Disposition", `attachment; filename="${encodeURIComponent(fileName)}"`);
  res.setHeader("Content-Length", String(bytes.length));
  res.send(bytes);
});

export default router;
