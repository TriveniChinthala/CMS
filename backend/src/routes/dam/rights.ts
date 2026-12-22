import { Router, type IRouter, type Request, type Response } from "express";
import multer from "multer";
import { db as rawDb } from "../../db/pg/index.js";
import { writeAudit } from "../../services/audit.js";
import { extFromName, EXTENSION_TO_MIME, isExtensionAllowed } from "../../services/assetStorage.js";
import { getDriverForAsset, getStorageDriver } from "../../services/storageConfig.js";
import { rightsDocumentRelativePath } from "../../services/dam/paths.js";
import { getRendition } from "../../services/dam/rendition-engine.js";
import {
  getAssetRights,
  upsertAssetRights,
  checkDownloadPermission,
  logDownload,
  listExpiring,
  type ExpiringKind,
} from "../../services/dam/rights-manager.js";

const router: IRouter = Router();

function idOf(req: Request): number | null {
  const id = Number(req.params.id);
  return Number.isInteger(id) && id > 0 ? id : null;
}

router.get("/expiring", async (req: Request, res: Response) => {
  const days = Number(req.query.days);
  const kindRaw = typeof req.query.type === "string" ? req.query.type : "all";
  const kind: ExpiringKind | "all" =
    kindRaw === "asset" || kindRaw === "rights" || kindRaw === "model" || kindRaw === "consent"
      ? kindRaw
      : "all";
  res.json({
    expiring: await listExpiring(rawDb, req.tenantId!, Number.isFinite(days) ? days : 90, kind),
  });
});

router.get("/assets/:id/rights", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  res.json({ rights: (await getAssetRights(rawDb, req.tenantId!, id)) ?? null });
});

router.post("/assets/:id/rights", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const asset = await req.tenantDb!.get<{ id: number }>("SELECT id FROM assets WHERE id = ?", [id]);
  if (!asset) { res.status(404).json({ error: "not_found" }); return; }
  const rights = await upsertAssetRights(rawDb, req.tenantId!, id, (req.body ?? {}) as Record<string, unknown>);
  void writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action: "dam.rights.update",
    module: "dam",
    targetType: "asset",
    targetId: id,
    tenantId: req.tenantId ?? null,
    after: { source_type: rights?.source_type, license_expiry_date: rights?.license_expiry_date },
    source: "api",
  });
  res.json({ rights });
});

const uploadRightsDoc = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: 1 },
}).single("file");

async function handleRightsDocUpload(
  req: Request,
  res: Response,
  kind: "model_release" | "patient_consent",
): Promise<void> {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const file = (req as Request & { file?: Express.Multer.File }).file;
  if (!file) { res.status(400).json({ error: "file is required" }); return; }
  const ext = extFromName(file.originalname);
  if (!isExtensionAllowed(ext)) {
    res.status(415).json({ error: `Unsupported file type ".${ext}"` });
    return;
  }
  const driver = await getStorageDriver(req.tenantId!, req.tenantDb!);
  const relPath = rightsDocumentRelativePath(req.tenantId!, id, kind, ext);
  await driver.write(relPath, file.buffer);
  const patch: Record<string, unknown> = { [`${kind}_file_path`]: relPath, [`${kind}_status`]: "on_file" };
  const expiry = (req.body ?? {})[`${kind}_expiry`];
  if (expiry) patch[`${kind}_expiry`] = expiry;
  const rights = await upsertAssetRights(rawDb, req.tenantId!, id, patch);
  res.status(201).json({ rights });
}

router.post("/assets/:id/rights/model-release", uploadRightsDoc, (req, res, next) => {
  handleRightsDocUpload(req, res, "model_release").catch(next);
});

router.post("/assets/:id/rights/patient-consent", uploadRightsDoc, (req, res, next) => {
  handleRightsDocUpload(req, res, "patient_consent").catch(next);
});

// ---------------------------------------------------------------------------
// GET /api/dam/assets/:id/download — rights-enforced download.
//
// Draft assets are served as the draft-watermarked rendition, never the clean
// original. Expired / withdrawn assets and rights violations are refused.
// ---------------------------------------------------------------------------
router.get("/assets/:id/download", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }

  const asset = await req.tenantDb!.get<{
    id: number; file_name: string; mime_type: string; file_path: string; storage_provider: string | null;
  }>("SELECT id, file_name, mime_type, file_path, storage_provider FROM assets WHERE id = ?", [id]);
  if (!asset) { res.status(404).json({ error: "not_found" }); return; }

  const decision = await checkDownloadPermission(rawDb, req.tenantId!, id, {
    country: typeof req.query.country === "string" ? req.query.country : null,
    channel: typeof req.query.channel === "string" ? req.query.channel : null,
  });
  if (!decision.allowed) {
    res.status(decision.reason === "not_found" ? 404 : 403).json({
      error: decision.reason,
      message: decision.detail,
    });
    return;
  }

  const requested = typeof req.query.rendition === "string" ? req.query.rendition : null;
  // A draft can only ever leave as the watermarked rendition.
  const code = decision.watermarked ? "draft_watermark" : requested;

  let relPath = asset.file_path;
  let fileName = asset.file_name;
  let mime = asset.mime_type;
  let renditionId: number | null = null;
  let provider = asset.storage_provider;

  if (code) {
    const rendition = await getRendition(rawDb, req.tenantId!, id, code);
    if (!rendition) {
      res.status(404).json({
        error: decision.watermarked ? "draft_rendition_unavailable" : "rendition_not_found",
        message: decision.watermarked
          ? "This asset is still a draft and no watermarked rendition has been generated yet."
          : `No "${code}" rendition exists for this asset.`,
      });
      return;
    }
    relPath = rendition.file_path;
    fileName = rendition.file_name;
    mime = EXTENSION_TO_MIME[rendition.format] ?? `image/${rendition.format}`;
    renditionId = rendition.id;
    provider = rendition.storage_provider;
  }

  let bytes: Buffer;
  try {
    const driver = await getDriverForAsset(req.tenantId!, req.tenantDb!, provider);
    bytes = await driver.read(relPath);
  } catch (err) {
    req.log.error({ assetId: id, err: (err as Error).message }, "dam: download read failed");
    res.status(404).json({ error: "file_missing" });
    return;
  }

  await logDownload(rawDb, req.tenantId!, {
    assetId: id,
    renditionId,
    userId: req.session.userId!,
    purpose: typeof req.query.purpose === "string" ? req.query.purpose : null,
    ipAddress: req.ip ?? null,
  });
  void writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action: "dam.asset.download",
    module: "dam",
    targetType: "asset",
    targetId: id,
    entityType: "asset",
    entityId: String(id),
    entityLabel: fileName,
    tenantId: req.tenantId ?? null,
    after: { rendition: code ?? "original", watermarked: decision.watermarked },
    source: "api",
  });

  res.setHeader("Content-Type", mime);
  res.setHeader("Content-Disposition", `attachment; filename="${encodeURIComponent(fileName)}"`);
  res.setHeader("Cache-Control", "private, max-age=0, must-revalidate");
  res.setHeader("Content-Length", String(bytes.length));
  res.send(bytes);
});

export default router;
