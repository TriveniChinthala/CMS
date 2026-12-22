import fs from "node:fs";
import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index.js";
import {
  uploadToTempWithTenantLimit as uploadWithTenantLimit,
  detectFileExt,
  writeUploadedFile,
  analysisBytes,
} from "../../services/uploadedFile.js";
import { recordUploadForScan } from "../../services/malwareScan.js";
import { writeAudit } from "../../services/audit.js";
import { parseRangeHeader } from "../../lib/httpRange.js";
import {
  ALLOWED_EXTENSIONS,
  EXTENSION_TO_MIME,
  extFromName,
  isExtensionAllowed,
  expectedDetectedExts,
} from "../../services/assetStorage.js";
import {
  fetchToLocal,
  getDriverForAsset,
  getStorageDriver,
} from "../../services/storageConfig.js";
import { libraryAssetRelativePath } from "../../services/dam/paths.js";
import { runInlineAssetAnalysis } from "../../services/dam/pipeline.js";
import {
  runBackgroundAssetProcessing,
  triggerRenditionRegeneration,
} from "../../services/dam/processing.js";
import { findSimilarAssets } from "../../services/dam/similarity-engine.js";
import {
  listRenditions,
  type RenditionRow,
} from "../../services/dam/rendition-engine.js";
import { replacePosterFrame } from "../../services/dam/video-transcoder.js";
import { checkDownloadPermission, logDownload } from "../../services/dam/rights-manager.js";
import { findDocumentsUsingAsset } from "../../services/dam/packshot-service.js";
import {
  addAssetUsage,
  removeAssetUsage,
  listDocumentLibraryAssets,
} from "../../services/dam/asset-usage.js";
import { publishToCdn, unpublishFromCdn } from "../../services/dam/cdn-service.js";
import { isUnderLegalHold } from "../../services/dam/legal-hold.js";
import {
  allowedAssetStatusChanges,
  applyAssetStatusChange,
  canApproveAssets,
  isAssetStatus,
  isLiveAssetStatus,
  refuseAssetStatusChange,
  type AssetStatusSubject,
} from "../../services/dam/asset-approval.js";
import {
  EmailAssetError,
  emailAssetUrl,
  listEmailAssets,
  publishEmailAsset,
  retireEmailAssetsForAsset,
  setEmailAssetState,
} from "../../services/dam/emailPublicAssets.js";
import { resolvePublicBaseUrl } from "../../services/crmConnectionInfo.js";
import { publicPublishUrlProblem } from "../../services/crmEmailTemplates.js";
import {
  searchAssets,
  getAssetDetail,
  updateAssetMetadata,
  softDeleteAsset,
  listSavedSearches,
  createSavedSearch,
  deleteSavedSearch,
  type AssetSearchFilters,
} from "../../services/dam/asset-library.js";

const router: IRouter = Router();

function idOf(req: Request): number | null {
  const id = Number(req.params.id);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function arrayParam(value: unknown): string[] | undefined {
  if (value == null) return undefined;
  const raw = Array.isArray(value) ? value : String(value).split(",");
  const out = raw.map((v) => String(v).trim()).filter((v) => v !== "");
  return out.length > 0 ? out : undefined;
}

function intArrayParam(value: unknown): number[] | undefined {
  const strings = arrayParam(value);
  if (!strings) return undefined;
  const out = strings.map(Number).filter((n) => Number.isInteger(n) && n > 0);
  return out.length > 0 ? out : undefined;
}

function parseFilters(query: Request["query"]): AssetSearchFilters {
  return {
    q: typeof query.q === "string" ? query.q : undefined,
    assetTypes: arrayParam(query.asset_type),
    statuses: arrayParam(query.status),
    brandIds: intArrayParam(query.brand_id),
    therapyIds: intArrayParam(query.therapy_id),
    countryCodes: arrayParam(query.country_code),
    channels: arrayParam(query.channel),
    formats: arrayParam(query.format)?.map((f) => f.toLowerCase()),
    colors: arrayParam(query.color)?.map((c) => c.toUpperCase()),
    rightsStatus: typeof query.rights_status === "string" ? query.rights_status : undefined,
    uploadedAfter: typeof query.uploaded_after === "string" ? query.uploaded_after : undefined,
    uploadedBefore: typeof query.uploaded_before === "string" ? query.uploaded_before : undefined,
    collectionId: Number(query.collection_id) > 0 ? Number(query.collection_id) : undefined,
    standaloneOnly: query.standalone === "true" || query.standalone === "1",
    sortBy: typeof query.sort_by === "string" ? query.sort_by : undefined,
    sortOrder: typeof query.sort_order === "string" ? query.sort_order : undefined,
    page: Number(query.page) || 1,
    pageSize: Number(query.page_size) || 48,
  };
}

// ---------------------------------------------------------------------------
// GET /api/dam/assets — faceted search
// ---------------------------------------------------------------------------
router.get("/assets", async (req: Request, res: Response) => {
  res.json(await searchAssets(rawDb, req.tenantId!, parseFilters(req.query)));
});

// ---------------------------------------------------------------------------
// POST /api/dam/assets — standalone upload (no owning document)
//
// Deliberately NOT routed through POST /documents/:id/assets: that endpoint
// enforces one-asset-per-document ("one_asset_limit") and every MLR review
// flow depends on it. A library asset is created with document_id NULL and is
// attached to documents later through asset_usage.
// ---------------------------------------------------------------------------
async function handleLibraryUpload(req: Request, res: Response): Promise<void> {
  const file = (req as Request & { file?: Express.Multer.File }).file;
  if (!file) { res.status(400).json({ error: "file is required" }); return; }

  const declaredExt = extFromName(file.originalname);
  if (!isExtensionAllowed(declaredExt)) {
    res.status(415).json({
      error: `Unsupported file type ".${declaredExt}". Allowed: ${[...ALLOWED_EXTENSIONS].sort().join(", ")}`,
    });
    return;
  }
  const expected = expectedDetectedExts(declaredExt);
  if (expected !== null) {
    const detected = await detectFileExt(file);
    if (!detected || !expected.has(detected)) {
      res.status(415).json({
        error: `File content does not match extension (claimed .${declaredExt}, detected ${detected ?? "unknown"})`,
      });
      return;
    }
  }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const mime = EXTENSION_TO_MIME[declaredExt] ?? "application/octet-stream";
  const driver = await getStorageDriver(req.tenantId!, req.tenantDb!);
  const brandId = Number(body.brand_id);
  const therapyId = Number(body.therapy_area_id);

  const ins = await rawDb.run(
    `INSERT INTO assets
       (tenant_id, document_id, file_name, mime_type, file_path, file_size, asset_version,
        uploaded_by, conversion_status, storage_provider, asset_status, description, alt_text,
        brand_id, therapy_area_id)
     VALUES (?, NULL, ?, ?, '', ?, 1, ?, 'not_applicable', ?, 'draft', ?, ?, ?, ?)`,
    [
      req.tenantId!, file.originalname, mime, file.size, req.session.userId!, driver.provider,
      typeof body.description === "string" ? body.description : null,
      typeof body.alt_text === "string" ? body.alt_text : null,
      Number.isInteger(brandId) && brandId > 0 ? brandId : null,
      Number.isInteger(therapyId) && therapyId > 0 ? therapyId : null,
    ],
  );
  const assetId = Number(ins.lastInsertRowid);
  const relPath = libraryAssetRelativePath(req.tenantId!, assetId, declaredExt);
  await rawDb.run("UPDATE assets SET root_asset_id = ?, file_path = ? WHERE id = ? AND tenant_id = ?", [
    assetId, relPath, assetId, req.tenantId!,
  ]);

  try {
    await writeUploadedFile(driver, relPath, file);
  } catch (e) {
    await rawDb.run("DELETE FROM assets WHERE id = ? AND tenant_id = ?", [assetId, req.tenantId!]);
    req.log.error({ err: e, assetId }, "dam: library asset byte write failed; row rolled back");
    res.status(500).json({ error: "file_write_failed" });
    return;
  }
  await recordUploadForScan(rawDb, req.tenantId!, assetId, driver);

  const similarityWarnings = await runInlineAssetAnalysis({
    db: rawDb,
    tenantId: req.tenantId!,
    assetId,
    buffer: await analysisBytes(file),
    absPath: file.path,
    fileName: file.originalname,
    mimeType: mime,
  });
  runBackgroundAssetProcessing(req.tenantId!, assetId);

  void writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action: "dam.asset.upload",
    module: "dam",
    targetType: "asset",
    targetId: assetId,
    entityType: "asset",
    entityId: String(assetId),
    entityLabel: file.originalname,
    tenantId: req.tenantId ?? null,
    after: { file_name: file.originalname, mime_type: mime, file_size: file.size, standalone: true },
    source: "api",
  });

  const asset = await getAssetDetail(rawDb, req.tenantId!, assetId);
  res.status(201).json({ asset, similarityWarnings });
}

router.post("/assets", uploadWithTenantLimit, (req, res, next) => {
  handleLibraryUpload(req, res).catch(next);
});

// ---------------------------------------------------------------------------
// Saved searches — literal paths, declared before /assets/:id.
// ---------------------------------------------------------------------------
router.get("/saved-searches", async (req: Request, res: Response) => {
  res.json({ savedSearches: await listSavedSearches(rawDb, req.tenantId!, req.session.userId!) });
});

router.post("/saved-searches", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { name?: unknown; filters?: unknown };
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name) { res.status(400).json({ error: "name is required" }); return; }
  const id = await createSavedSearch(rawDb, req.tenantId!, req.session.userId!, name, body.filters);
  res.status(201).json({ id, name, filters: body.filters ?? {} });
});

router.delete("/saved-searches/:id", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const changes = await deleteSavedSearch(rawDb, req.tenantId!, req.session.userId!, id);
  if (changes === 0) { res.status(404).json({ error: "not_found" }); return; }
  res.status(204).end();
});

// ---------------------------------------------------------------------------
// Single asset
// ---------------------------------------------------------------------------
router.get("/assets/:id", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const asset = await getAssetDetail(rawDb, req.tenantId!, id);
  if (!asset) { res.status(404).json({ error: "not_found" }); return; }
  res.json({ asset, legal_hold: await isUnderLegalHold(rawDb, req.tenantId!, "asset", id) });
});

router.get("/assets/:id/similar", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const threshold = Number(req.query.threshold);
  const limit = Number(req.query.limit);
  res.json({
    similar: await findSimilarAssets(
      rawDb,
      req.tenantId!,
      id,
      Number.isFinite(threshold) ? threshold : 0.7,
      Number.isInteger(limit) && limit > 0 ? Math.min(limit, 50) : 10,
    ),
  });
});

// ---------------------------------------------------------------------------
// Renditions — image, video ladder and poster frames all live in one list.
// ---------------------------------------------------------------------------

const RENDITION_MIME: Record<string, string> = {
  mp4: "video/mp4",
  webm: "video/webm",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  tiff: "image/tiff",
};

function renditionMime(format: string): string {
  return RENDITION_MIME[format.toLowerCase()]
    ?? EXTENSION_TO_MIME[format.toLowerCase()]
    ?? "application/octet-stream";
}

router.get("/assets/:id/renditions", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const rows = await listRenditions(rawDb, req.tenantId!, id);
  res.json({
    renditions: rows.map((r) => ({
      ...r,
      download_url: `/api/dam/assets/${id}/renditions/${r.id}/download`,
      // Only the video rungs are worth byte-serving; a still is one request.
      stream_url: r.rendition_type === "video"
        ? `/api/dam/assets/${id}/renditions/${r.id}/stream`
        : null,
    })),
  });
});

/**
 * Resolve one rendition and confirm the caller is allowed the bytes. Returns
 * null after answering the response itself, so callers just `return`.
 *
 * The draft rule from the main download endpoint holds here too: an unapproved
 * asset may only ever leave as its watermarked rendition, so a draft's clean
 * renditions are refused rather than served.
 */
async function loadRenditionForDelivery(
  req: Request,
  res: Response,
): Promise<{ assetId: number; rendition: RenditionRow & { profile_code: string } } | null> {
  const assetId = idOf(req);
  const renditionId = Number(req.params.renditionId);
  if (!assetId || !Number.isInteger(renditionId) || renditionId <= 0) {
    res.status(400).json({ error: "invalid_id" });
    return null;
  }
  const rendition = await rawDb.get<RenditionRow & { profile_code: string }>(
    `SELECT r.*, p.code AS profile_code
       FROM asset_renditions r
       JOIN rendition_profiles p ON p.id = r.profile_id
      WHERE r.id = ? AND r.source_asset_id = ? AND r.tenant_id = ?`,
    [renditionId, assetId, req.tenantId!],
  );
  if (!rendition) { res.status(404).json({ error: "not_found" }); return null; }

  const decision = await checkDownloadPermission(rawDb, req.tenantId!, assetId, {
    country: typeof req.query.country === "string" ? req.query.country : null,
    channel: typeof req.query.channel === "string" ? req.query.channel : null,
  });
  if (!decision.allowed) {
    res.status(decision.reason === "not_found" ? 404 : 403).json({
      error: decision.reason,
      message: decision.detail,
    });
    return null;
  }
  if (decision.watermarked && rendition.profile_code !== "draft_watermark") {
    res.status(403).json({
      error: "draft_rendition_only",
      message: "This asset is still a draft — only its watermarked rendition may be delivered.",
    });
    return null;
  }
  return { assetId, rendition };
}

router.get("/assets/:id/renditions/:renditionId/download", async (req: Request, res: Response) => {
  const loaded = await loadRenditionForDelivery(req, res);
  if (!loaded) return;
  const { assetId, rendition } = loaded;

  let bytes: Buffer;
  try {
    const driver = await getDriverForAsset(req.tenantId!, req.tenantDb!, rendition.storage_provider);
    bytes = await driver.read(rendition.file_path);
  } catch (err) {
    req.log.error(
      { renditionId: rendition.id, err: (err as Error).message },
      "dam: rendition download read failed",
    );
    res.status(404).json({ error: "file_missing" });
    return;
  }

  // ?inline=1 is the decorative-render opt-out, mirroring the ?thumb=1
  // convention on /api/assets/:id/file (CMS-93): the video player loads its
  // poster frame on every panel open, and auditing that as a download would
  // bury the real ones. It still passes the same rights gate above.
  const inline = req.query.inline === "1";
  if (!inline) {
    await logDownload(rawDb, req.tenantId!, {
      assetId,
      renditionId: rendition.id,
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
      targetId: assetId,
      entityType: "asset",
      entityId: String(assetId),
      entityLabel: rendition.file_name,
      tenantId: req.tenantId ?? null,
      after: { rendition: rendition.profile_code, rendition_id: rendition.id },
      source: "api",
    });
  }

  res.setHeader("Content-Type", renditionMime(rendition.format));
  res.setHeader(
    "Content-Disposition",
    `${inline ? "inline" : "attachment"}; filename="${encodeURIComponent(rendition.file_name)}"`,
  );
  res.setHeader("Cache-Control", "private, max-age=0, must-revalidate");
  res.setHeader("Content-Length", String(bytes.length));
  res.send(bytes);
});

/**
 * Byte-serving endpoint for the video player: `Accept-Ranges: bytes`, 206 for a
 * Range request, 416 for an unsatisfiable one. Range parsing is the shared
 * helper in lib/httpRange.ts rather than a second hand-rolled parser.
 */
router.get("/assets/:id/renditions/:renditionId/stream", async (req: Request, res: Response) => {
  const loaded = await loadRenditionForDelivery(req, res);
  if (!loaded) return;
  const { rendition } = loaded;

  let localised: { absPath: string; cleanup: () => void };
  try {
    const driver = await getDriverForAsset(req.tenantId!, req.tenantDb!, rendition.storage_provider);
    // NOTE (S3): fetchToLocal pulls the WHOLE object into a temp file, and a
    // player scrubbing a long clip issues many range requests — so an
    // S3-backed tenant re-downloads the file per request. That is the same
    // shape /api/assets/:id/file already has for original video, and it is
    // correct, just wasteful. The fix is a signed-URL redirect or a ranged
    // S3 GetObject; deliberately out of scope here rather than half-done.
    localised = await fetchToLocal(driver, rendition.file_path);
    if (!fs.existsSync(localised.absPath)) throw new Error("missing");
  } catch (err) {
    req.log.error(
      { renditionId: rendition.id, err: (err as Error).message },
      "dam: rendition stream open failed",
    );
    res.status(404).json({ error: "file_missing" });
    return;
  }

  const totalSize = fs.statSync(localised.absPath).size;
  res.setHeader("Content-Type", renditionMime(rendition.format));
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Cache-Control", "private, max-age=0, must-revalidate");

  const range = parseRangeHeader(req.headers.range, totalSize);
  if (range.kind === "unsatisfiable") {
    localised.cleanup();
    res.status(416).setHeader("Content-Range", `bytes */${totalSize}`).end();
    return;
  }

  const stream = range.kind === "partial"
    ? fs.createReadStream(localised.absPath, { start: range.start, end: range.end })
    : fs.createReadStream(localised.absPath);
  if (range.kind === "partial") {
    res.status(206);
    res.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${totalSize}`);
    res.setHeader("Content-Length", String(range.length));
  } else {
    res.setHeader("Content-Length", String(totalSize));
  }
  // fetchToLocal is a no-op for local disk but downloads to a temp dir for S3,
  // so the scratch copy must be released once the response is done either way.
  // A scrub that aborts mid-chunk closes the response with the read still open,
  // hence the explicit destroy before the temp dir goes.
  res.on("close", () => {
    stream.destroy();
    localised.cleanup();
  });
  stream.on("error", (err) => {
    req.log.error({ renditionId: rendition.id, err: err.message }, "dam: rendition stream failed");
    if (!res.headersSent) res.status(500).json({ error: "stream_failed" });
    else res.end();
  });
  stream.pipe(res);
});

// Wipe every rendition and rebuild from the source bytes. Runs in the
// background exactly like the post-upload pass; the client re-polls the list.
router.post("/assets/:id/renditions/regenerate", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const asset = await req.tenantDb!.get<{ id: number }>("SELECT id FROM assets WHERE id = ?", [id]);
  if (!asset) { res.status(404).json({ error: "not_found" }); return; }
  triggerRenditionRegeneration(req.tenantId!, id);
  void writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action: "dam.renditions.regenerate",
    module: "dam",
    targetType: "asset",
    targetId: id,
    tenantId: req.tenantId ?? null,
    source: "api",
  });
  res.status(202).json({ status: "processing" });
});

// Re-grab the poster + list thumbnail at a chosen point in the clip.
router.post("/assets/:id/poster-frame", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const timestamp = Number(body.timestamp_seconds);
  if (!Number.isFinite(timestamp) || timestamp < 0) {
    res.status(400).json({ error: "timestamp_seconds is required" });
    return;
  }
  const result = await replacePosterFrame(rawDb, req.tenantId!, id, timestamp);
  if (!result) { res.status(404).json({ error: "not_found" }); return; }
  if (result.generated.length === 0) {
    // ffmpeg missing, or the frame grab failed — say so instead of implying the
    // poster changed.
    res.status(503).json({
      error: result.skipped.includes("ffmpeg_unavailable") ? "ffmpeg_unavailable" : "poster_failed",
      skipped: result.skipped,
      message: result.skipped.includes("ffmpeg_unavailable")
        ? "Video tooling (ffmpeg) is not installed on this server."
        : "The poster frame could not be extracted at that timestamp.",
    });
    return;
  }
  void writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action: "dam.poster_frame.replace",
    module: "dam",
    targetType: "asset",
    targetId: id,
    tenantId: req.tenantId ?? null,
    after: { timestamp_seconds: timestamp, generated: result.generated },
    source: "api",
  });
  res.json({ generated: result.generated, skipped: result.skipped });
});

router.delete("/assets/:id/renditions/:renditionId", async (req: Request, res: Response) => {
  const assetId = idOf(req);
  const renditionId = Number(req.params.renditionId);
  if (!assetId || !Number.isInteger(renditionId) || renditionId <= 0) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  const rendition = await rawDb.get<{ id: number; file_path: string; storage_provider: string }>(
    `SELECT id, file_path, storage_provider FROM asset_renditions
      WHERE id = ? AND source_asset_id = ? AND tenant_id = ?`,
    [renditionId, assetId, req.tenantId!],
  );
  if (!rendition) { res.status(404).json({ error: "not_found" }); return; }
  try {
    const driver = await getDriverForAsset(req.tenantId!, req.tenantDb!, rendition.storage_provider);
    await driver.delete(rendition.file_path);
  } catch (err) {
    // The row must still go, or the list keeps advertising a file that is gone.
    req.log.warn(
      { renditionId, err: (err as Error).message },
      "dam: rendition byte delete failed; removing the row anyway",
    );
  }
  await rawDb.run("DELETE FROM asset_renditions WHERE id = ? AND tenant_id = ?", [
    renditionId, req.tenantId!,
  ]);
  void writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action: "dam.rendition.delete",
    module: "dam",
    targetType: "asset",
    targetId: assetId,
    tenantId: req.tenantId ?? null,
    before: { rendition_id: renditionId, file_path: rendition.file_path },
    source: "api",
  });
  res.status(204).end();
});

router.get("/assets/:id/usage", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  res.json({ usage: await findDocumentsUsingAsset(rawDb, req.tenantId!, id) });
});

// Attach a library asset to a document. This is the many-to-many path that
// exists alongside (never replacing) the one-asset-per-document upload route.
router.post("/assets/:id/usage", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const body = (req.body ?? {}) as { document_id?: unknown; usage_type?: unknown };
  const documentId = Number(body.document_id);
  if (!Number.isInteger(documentId) || documentId <= 0) {
    res.status(400).json({ error: "document_id is required" });
    return;
  }
  const [asset, doc] = await Promise.all([
    req.tenantDb!.get<{ id: number }>("SELECT id FROM assets WHERE id = ?", [id]),
    req.tenantDb!.get<{ id: number }>("SELECT id FROM documents WHERE id = ?", [documentId]),
  ]);
  if (!asset) { res.status(404).json({ error: "asset_not_found" }); return; }
  if (!doc) { res.status(404).json({ error: "document_not_found" }); return; }
  const usage = await addAssetUsage(rawDb, req.tenantId!, {
    assetId: id,
    documentId,
    usageType: typeof body.usage_type === "string" ? body.usage_type : "embedded",
    addedBy: req.session.userId!,
  });
  res.status(201).json({ usage });
});

router.delete("/assets/:id/usage/:documentId", async (req: Request, res: Response) => {
  const id = idOf(req);
  const documentId = Number(req.params.documentId);
  if (!id || !Number.isInteger(documentId) || documentId <= 0) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  const changes = await removeAssetUsage(rawDb, req.tenantId!, id, documentId);
  if (changes === 0) { res.status(404).json({ error: "not_found" }); return; }
  res.status(204).end();
});

// Library assets attached to a document (excludes its own uploaded asset).
router.get("/documents/:id/library-assets", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  res.json({ assets: await listDocumentLibraryAssets(rawDb, req.tenantId!, id) });
});

router.patch("/assets/:id", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const before = await getAssetDetail(rawDb, req.tenantId!, id);
  if (!before) { res.status(404).json({ error: "not_found" }); return; }
  // Approval fields are refused here (migration 167): status moves go through POST /assets/:id/status below.
  const changes = await updateAssetMetadata(rawDb, req.tenantId!, id, (req.body ?? {}) as Record<string, unknown>);
  if (changes === 0) { res.status(400).json({ error: "no_updatable_fields" }); return; }
  const after = await getAssetDetail(rawDb, req.tenantId!, id);
  void writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action: "dam.asset.update",
    module: "dam",
    targetType: "asset",
    targetId: id,
    entityType: "asset",
    entityId: String(id),
    tenantId: req.tenantId ?? null,
    before: { asset_status: before.asset_status, tags: before.tags, description: before.description },
    after: { asset_status: after?.asset_status, tags: after?.tags, description: after?.description },
    source: "api",
  });
  res.json({ asset: after });
});

// ---------------------------------------------------------------------------
// Asset approval (migration 167). Approving makes the files public (/cdn and
// the email copies), so this is the only door for status moves: it checks the
// dam.approve_asset permission, the allowed transitions, the malware scan and
// self-approval, and keeps the CDN and email copies in step with the status.
// ---------------------------------------------------------------------------
async function statusSubject(tenantId: number, id: number): Promise<(AssetStatusSubject & { deleted_at: string | null }) | null> {
  const row = await rawDb.get<AssetStatusSubject & { deleted_at: string | null }>(
    "SELECT asset_status, uploaded_by, scan_status, expiry_date::text AS expiry_date, deleted_at FROM assets WHERE id = ? AND tenant_id = ?",
    [id, tenantId],
  );
  return row && !row.deleted_at ? row : null;
}

router.get("/assets/:id/status-options", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const subject = await statusSubject(req.tenantId!, id);
  if (!subject) { res.status(404).json({ error: "not_found" }); return; }
  res.json({
    current: subject.asset_status ?? "draft",
    allowed: await allowedAssetStatusChanges(rawDb, req.tenantId!, req.session.userId!, subject),
    can_approve: await canApproveAssets(rawDb, req.tenantId!, req.session.userId!),
  });
});

router.post("/assets/:id/status", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const to = body.status;
  if (!isAssetStatus(to) || to === "expired") { res.status(400).json({ error: "invalid_status" }); return; }
  const reason = typeof body.reason === "string" ? body.reason : null;
  const subject = await statusSubject(req.tenantId!, id);
  if (!subject) { res.status(404).json({ error: "not_found" }); return; }
  if (to === "archived" && (await isUnderLegalHold(rawDb, req.tenantId!, "asset", id))) {
    res.status(423).json({ error: "legal_hold", message: "This asset is under an active legal hold." });
    return;
  }
  const refusal = await refuseAssetStatusChange(rawDb, req.tenantId!, req.session.userId!, subject, to, reason);
  if (refusal) { res.status(refusal.status).json({ error: refusal.error, message: refusal.message }); return; }
  const applied = await applyAssetStatusChange(rawDb, req.tenantId!, id, req.session.userId!, subject.asset_status, to, {
    reason,
    approvalCode: typeof body.approval_code === "string" ? body.approval_code : null,
  });
  if (!applied) { res.status(409).json({ error: "status_changed", message: "The status changed meanwhile — reload and try again." }); return; }

  // Public delivery follows the status: approval publishes the renditions,
  // leaving approval takes /cdn and the email copies out of service.
  if (isLiveAssetStatus(to) && !isLiveAssetStatus(subject.asset_status)) {
    void publishToCdn(rawDb, req.tenantId!, id).catch((err: Error) =>
      req.log.warn({ assetId: id, err: err.message }, "dam: CDN publish after approval failed"));
  } else if (!isLiveAssetStatus(to) && isLiveAssetStatus(subject.asset_status)) {
    void unpublishFromCdn(rawDb, req.tenantId!, id).catch((err: Error) =>
      req.log.warn({ assetId: id, err: err.message }, "dam: CDN unpublish failed"));
    await retireEmailAssetsForAsset(
      rawDb, req.tenantId!, id,
      to === "withdrawn" ? "recalled" : "retired",
      reason ?? `Asset status changed to ${to}`,
      req.session.userId!,
    );
  }
  void writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action: "dam.asset.status_change",
    module: "dam",
    targetType: "asset",
    targetId: id,
    entityType: "asset",
    entityId: String(id),
    tenantId: req.tenantId ?? null,
    before: { asset_status: subject.asset_status },
    after: { asset_status: to, reason },
    source: "api",
  });
  const asset = await getAssetDetail(rawDb, req.tenantId!, id);
  // Fresh subject row: the detail row lacks uploaded_by and scan_status, which decide the next allowed moves.
  const after = await statusSubject(req.tenantId!, id);
  res.json({ asset, allowed: after ? await allowedAssetStatusChanges(rawDb, req.tenantId!, req.session.userId!, after) : [] });
});

// ---------------------------------------------------------------------------
// Email-ready public copies (migration 167): a fixed, processed copy of an
// approved image, served at /api/public-asset/{token}.{ext} on the CMS domain.
// ---------------------------------------------------------------------------
router.get("/assets/:id/email-assets", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const baseUrl = resolvePublicBaseUrl(req);
  const rows = await listEmailAssets(rawDb, req.tenantId!, id);
  res.json({
    assets: rows.map((r) => ({ ...r, url: emailAssetUrl(baseUrl, r) })),
    // Doctors cannot open a 127.0.0.1 or http address: the UI warns until PUBLIC_BASE_URL points at a public HTTPS CMS.
    url_problem: publicPublishUrlProblem(baseUrl),
  });
});

router.post("/assets/:id/email-publish", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  if (!(await canApproveAssets(rawDb, req.tenantId!, req.session.userId!))) {
    res.status(403).json({ error: "asset_approval_not_allowed", message: "You need the Asset Approver permission to publish for email." });
    return;
  }
  try {
    const row = await publishEmailAsset(rawDb, req.tenantId!, id, req.session.userId!);
    void writeAudit(rawDb, {
      actorId: req.session.userId ?? null,
      actorType: "user",
      action: "dam.asset.email_publish",
      module: "dam",
      targetType: "asset",
      targetId: id,
      entityType: "asset",
      entityId: String(id),
      tenantId: req.tenantId ?? null,
      after: { token: row.token, sha256: row.sha256, byte_size: row.byte_size },
      source: "api",
    });
    res.status(201).json({ asset: { ...row, url: emailAssetUrl(resolvePublicBaseUrl(req), row) } });
  } catch (err) {
    if (err instanceof EmailAssetError) {
      const status = err.code === "not_found" ? 404 : err.code === "not_approved" || err.code === "malware_detected" || err.code === "asset_expired" ? 409 : 422;
      res.status(status).json({ error: err.code, message: err.message });
      return;
    }
    throw err;
  }
});

router.post("/assets/:id/email-assets/:copyId/recall", async (req: Request, res: Response) => {
  const id = idOf(req);
  const copyId = Number(req.params.copyId);
  if (!id || !Number.isInteger(copyId) || copyId <= 0) { res.status(400).json({ error: "invalid_id" }); return; }
  if (!(await canApproveAssets(rawDb, req.tenantId!, req.session.userId!))) {
    res.status(403).json({ error: "asset_approval_not_allowed", message: "You need the Asset Approver permission to recall an email copy." });
    return;
  }
  const reason = typeof (req.body ?? {}).reason === "string" ? String((req.body as Record<string, unknown>).reason) : null;
  const changed = await setEmailAssetState(rawDb, req.tenantId!, copyId, "recalled", req.session.userId!, reason);
  if (!changed) { res.status(404).json({ error: "not_found" }); return; }
  void writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action: "dam.asset.email_recall",
    module: "dam",
    targetType: "asset",
    targetId: id,
    entityType: "asset",
    entityId: String(id),
    tenantId: req.tenantId ?? null,
    after: { email_asset_id: copyId, reason },
    source: "api",
  });
  res.status(204).end();
});

router.delete("/assets/:id", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  if (await isUnderLegalHold(rawDb, req.tenantId!, "asset", id)) {
    res.status(423).json({ error: "legal_hold", message: "This asset is under an active legal hold." });
    return;
  }
  const changes = await softDeleteAsset(rawDb, req.tenantId!, id);
  if (changes === 0) { res.status(404).json({ error: "not_found" }); return; }
  void writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action: "dam.asset.delete",
    module: "dam",
    targetType: "asset",
    targetId: id,
    entityType: "asset",
    entityId: String(id),
    tenantId: req.tenantId ?? null,
    source: "api",
  });
  res.status(204).end();
});

export default router;
