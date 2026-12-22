import { malwareBlock } from "../../services/malwareScan.js";
import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index.js";
import { getTenantDb } from "../../db/pg/tenantDb.js";
import { getDriverForAsset } from "../../services/storageConfig.js";
import { resolveShareLink, incrementShareDownload, getCollectionAssets } from "../../services/dam/collections.js";
import { getRendition } from "../../services/dam/rendition-engine.js";
import { resolveCdnRequest } from "../../services/dam/cdn-service.js";
import { EXTENSION_TO_MIME } from "../../services/assetStorage.js";

/**
 * Unauthenticated DAM surfaces. Mounted in routes/index.ts BEFORE any router
 * that applies requireUser router-wide, which would otherwise 401 these before
 * they were ever reached (same hazard as tenant-logo / user-avatar).
 */
const router: IRouter = Router();

const FAILURE_STATUS: Record<string, number> = {
  not_found: 404,
  revoked: 410,
  expired: 410,
  download_limit: 410,
  password_required: 401,
  password_invalid: 401,
};

// GET /dam/shared/:token — serve a shared asset (or list a shared collection).
router.get("/dam/shared/:token", async (req: Request, res: Response) => {
  const token = String(req.params.token ?? "");
  const password = typeof req.query.password === "string" ? req.query.password : null;
  const resolved = await resolveShareLink(rawDb, token, password);
  if (!resolved.ok) {
    res.status(FAILURE_STATUS[resolved.reason] ?? 403).json({ error: resolved.reason });
    return;
  }
  const link = resolved.link;

  if (link.collection_id != null) {
    const assets = await getCollectionAssets(rawDb, link.tenant_id, link.collection_id);
    await incrementShareDownload(rawDb, link.id);
    res.json({
      collection_id: link.collection_id,
      assets: assets.map((a) => ({
        id: a.id,
        file_name: a.file_name,
        asset_type: a.asset_type,
        format: a.format,
        file_size: a.file_size,
        width_px: a.width_px,
        height_px: a.height_px,
      })),
    });
    return;
  }

  if (link.asset_id == null) { res.status(404).json({ error: "not_found" }); return; }

  const asset = await rawDb.get<{
    id: number; file_name: string; mime_type: string; file_path: string;
    storage_provider: string | null; asset_status: string | null; deleted_at: string | null; scan_status: string;
  }>(
    `SELECT id, file_name, mime_type, file_path, storage_provider, asset_status, deleted_at, scan_status
       FROM assets WHERE id = ? AND tenant_id = ?`,
    [link.asset_id, link.tenant_id],
  );
  if (!asset || asset.deleted_at) { res.status(404).json({ error: "not_found" }); return; }
  const blocked = malwareBlock(asset);
  if (blocked) { res.status(403).json(blocked); return; }
  if (asset.asset_status === "withdrawn" || asset.asset_status === "expired") {
    res.status(410).json({ error: "asset_withdrawn" });
    return;
  }

  // A shared draft still only ever leaves as the watermarked rendition.
  const wantsWatermark = asset.asset_status !== "approved" && asset.asset_status !== "active";
  let relPath = asset.file_path;
  let fileName = asset.file_name;
  let mime = asset.mime_type;
  let provider = asset.storage_provider;
  if (wantsWatermark) {
    const rendition = await getRendition(rawDb, link.tenant_id, asset.id, "draft_watermark");
    if (!rendition) { res.status(404).json({ error: "draft_rendition_unavailable" }); return; }
    relPath = rendition.file_path;
    fileName = rendition.file_name;
    mime = `image/${rendition.format}`;
    provider = rendition.storage_provider;
  }

  let bytes: Buffer;
  try {
    const tdb = getTenantDb(rawDb, link.tenant_id);
    const driver = await getDriverForAsset(link.tenant_id, tdb, provider);
    bytes = await driver.read(relPath);
  } catch {
    res.status(404).json({ error: "file_missing" });
    return;
  }

  await incrementShareDownload(rawDb, link.id);
  res.setHeader("Content-Type", mime);
  res.setHeader("Content-Disposition", `attachment; filename="${encodeURIComponent(fileName)}"`);
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Content-Length", String(bytes.length));
  res.send(bytes);
});

// GET /cdn/:tenantSlug/:assetId/:renditionCode — public, long-cached delivery
// for approved assets on local-disk storage. Withdrawing an asset (or
// unpublishing it) makes this 404 immediately.
router.get("/cdn/:tenantSlug/:assetId/:renditionCode", async (req: Request, res: Response) => {
  const assetId = Number(req.params.assetId);
  if (!Number.isInteger(assetId) || assetId <= 0) { res.status(404).end(); return; }
  const lookup = await resolveCdnRequest(
    rawDb,
    String(req.params.tenantSlug ?? ""),
    assetId,
    String(req.params.renditionCode ?? ""),
  );
  if (!lookup) { res.status(404).json({ error: "not_found" }); return; }

  let bytes: Buffer;
  try {
    const tdb = getTenantDb(rawDb, lookup.tenantId);
    const driver = await getDriverForAsset(lookup.tenantId, tdb, lookup.storageProvider);
    bytes = await driver.read(lookup.relPath);
  } catch {
    res.status(404).json({ error: "not_found" });
    return;
  }

  res.setHeader("Content-Type", EXTENSION_TO_MIME[lookup.format] ?? `image/${lookup.format}`);
  res.setHeader("Cache-Control", "public, max-age=86400, stale-while-revalidate=604800");
  res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(lookup.fileName)}"`);
  res.setHeader("Content-Length", String(bytes.length));
  res.send(bytes);
});

export default router;
