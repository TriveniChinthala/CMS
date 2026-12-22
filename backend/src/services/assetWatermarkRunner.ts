import { db as rawDb } from "../db/pg/index.js";
import { getTenantDb } from "../db/pg/tenantDb.js";
import {
  relativeAssetPath,
  extFromName,
  deleteAssetFile,
  tierForExt,
} from "./assetStorage.js";
import { watermarkAsset, logWatermarkFailure, brandingForWatermark, type WatermarkContext } from "./watermark.js";
import {
  getDriverForAsset,
  fetchToLocal,
  localOutputPath,
  storeFromLocal,
  type StorageDriver,
} from "./storageConfig.js";
import { logger } from "../lib/logger.js";

interface AssetRow {
  id: number;
  tenant_id: number;
  document_id: number;
  file_name: string;
  mime_type: string;
  file_path: string;
  is_locked: number;
  converted_pdf_path: string | null;
  conversion_status: string | null;
  storage_provider: string;
}

/**
 * Step 12B watermark policy:
 *   Tier 1 (pdf/image)     -> stamp the original; lock.
 *   Tier 2 (Office -> PDF) -> stamp the *converted* PDF; original stays
 *                              unwatermarked (Designers need source for
 *                              re-edits). Skipped silently if the conversion
 *                              isn't completed yet — the next retry will
 *                              re-watermark on transition reattempt.
 *   HTML (web capture)     -> stamp its PDF (converted_pdf_path) like Tier 2
 *                              when it has one; otherwise lock only.
 *   Tier 2.5 (video/audio) -> skipped in v1; future work.
 *   Tier 3 (Adobe/archive) -> skipped (source files, never distributed).
 *
 * Best-effort: per-asset failures are logged + stored in
 * assets.watermark_error and do NOT throw. The transition is already
 * committed (per §10 carve-out).
 */
export async function watermarkDocumentAssets(
  tenantId: number,
  documentId: number,
  ctxIn: WatermarkContext,
): Promise<{ stamped: number; failed: number; skipped: number }> {
  const tdb = getTenantDb(rawDb, tenantId);
  // Step 16: enrich every stamp with tenant co-branding fields.
  const ctx: WatermarkContext = { ...ctxIn, ...(await brandingForWatermark(rawDb, tenantId)) };
  const assets = await tdb.all<AssetRow>(
    `SELECT id, tenant_id, document_id, file_name, mime_type, file_path,
            is_locked, converted_pdf_path, conversion_status, storage_provider
       FROM assets WHERE document_id = ?`,
    [documentId],
  );

  let stamped = 0;
  let failed = 0;
  let skipped = 0;

  for (const a of assets) {
    if (a.is_locked === 1) { skipped++; continue; }
    const ext = extFromName(a.file_name);
    const tier = tierForExt(ext);
    // A captured web page (routes/web-capture.ts) carries a PDF of itself for
    // MLR: that PDF is stamped like an Office conversion. The viewer keeps
    // serving the HTML; export and the claim scan read the stamped PDF.
    const htmlWithPdf = tier === "tier_html" && a.conversion_status === "completed" && !!a.converted_pdf_path;

    // Tier 2.5 video/audio + Tier 3 download-only: still lock so they can't
    // be deleted after approval, but don't try to watermark — there's no
    // sensible visual stamp for these formats yet.
    if (tier === "tier2_5_video" || tier === "tier2_5_audio" || (tier === "tier_html" && !htmlWithPdf) || tier === "tier3") {
      tdb.run(
        "UPDATE assets SET is_locked = 1, watermark_error = NULL, version_major = version_major + 1, version_minor = 0 WHERE id = ?",
        [a.id],
      );
      skipped++;
      continue;
    }

    if (tier === "tier2" || htmlWithPdf) {
      // Need the converted PDF. If not yet converted (still pending /
      // failed / unavailable), skip with a clear error trail so the operator
      // can re-trigger conversion + re-walk later if needed.
      if (a.conversion_status !== "completed" || !a.converted_pdf_path) {
        // Architect §1: lock even when watermark is skipped so an approved
        // document can't have its Office source mutated/deleted after the
        // fact. The conversionRunner finalize step (post §2 fix) will pick
        // this row up on retry and stamp the converted PDF if successful.
        tdb.run(
          "UPDATE assets SET is_locked = 1, watermark_error = ?, version_major = version_major + 1, version_minor = 0 WHERE id = ?",
          [`watermark skipped: conversion_status=${a.conversion_status ?? "null"}`, a.id],
        );
        skipped++;
        continue;
      }
      // Per-asset storage provider: fetch src to local scratch if needed,
      // watermark on disk, then persist the stamped PDF to the same backend.
      // Driver resolution stays INSIDE the try so a missing S3 config marks
      // this asset failed (fail-closed) instead of aborting the whole loop.
      const dstRel = relativeAssetPath(a.tenant_id, a.document_id, a.id, "pdf", "converted_watermarked");
      let driver: StorageDriver | null = null;
      let src: Awaited<ReturnType<typeof fetchToLocal>> | null = null;
      let dst: ReturnType<typeof localOutputPath> | null = null;
      try {
        driver = await getDriverForAsset(a.tenant_id, tdb, a.storage_provider);
        src = await fetchToLocal(driver, a.converted_pdf_path);
        dst = localOutputPath(driver, dstRel);
        await watermarkAsset({ srcPath: src.absPath, dstPath: dst.absPath, ext: "pdf", ctx });
        await storeFromLocal(driver, dstRel, dst.absPath);
        tdb.run(
          "UPDATE assets SET is_locked = 1, watermarked_file_path = ?, watermark_error = NULL, version_major = version_major + 1, version_minor = 0 WHERE id = ?",
          [dstRel, a.id],
        );
        stamped++;
      } catch (e) {
        failed++;
        logWatermarkFailure(a.id, e);
        if (dst && driver?.provider === "local") {
          try { deleteAssetFile(dst.absPath); } catch { /* ignore */ }
        }
        // Fail closed: lock even on failure so the asset can't be mutated or
        // deleted post-approval, and so the serving layer refuses to fall
        // back to the unwatermarked bytes (409 watermark_pending).
        tdb.run(
          "UPDATE assets SET is_locked = 1, watermark_error = ?, version_major = version_major + 1, version_minor = 0 WHERE id = ?",
          [String((e as Error)?.message ?? e).slice(0, 500), a.id],
        );
      } finally {
        src?.cleanup();
        dst?.cleanup();
      }
      continue;
    }

    // Tier 1 — stamp the original in place (same as 12A). Driver resolution
    // inside the try: config errors mark THIS asset failed, loop continues.
    const dstRel = relativeAssetPath(a.tenant_id, a.document_id, a.id, ext, "watermarked");
    let driver: StorageDriver | null = null;
    let src: Awaited<ReturnType<typeof fetchToLocal>> | null = null;
    let dst: ReturnType<typeof localOutputPath> | null = null;
    try {
      driver = await getDriverForAsset(a.tenant_id, tdb, a.storage_provider);
      src = await fetchToLocal(driver, a.file_path);
      dst = localOutputPath(driver, dstRel);
      await watermarkAsset({ srcPath: src.absPath, dstPath: dst.absPath, ext, ctx });
      await storeFromLocal(driver, dstRel, dst.absPath);
      tdb.run(
        "UPDATE assets SET is_locked = 1, watermarked_file_path = ?, watermark_error = NULL, version_major = version_major + 1, version_minor = 0 WHERE id = ?",
        [dstRel, a.id],
      );
      stamped++;
    } catch (e) {
      failed++;
      logWatermarkFailure(a.id, e);
      if (dst && driver?.provider === "local") {
        try { deleteAssetFile(dst.absPath); } catch { /* ignore */ }
      }
      // Fail closed: lock even on failure (see Tier-2 note above).
      tdb.run(
        "UPDATE assets SET is_locked = 1, watermark_error = ?, version_major = version_major + 1, version_minor = 0 WHERE id = ?",
        [String((e as Error)?.message ?? e).slice(0, 500), a.id],
      );
    } finally {
      src?.cleanup();
      dst?.cleanup();
    }
  }
  if (assets.length > 0) {
    logger.info({ documentId, total: assets.length, stamped, failed, skipped }, "watermarkDocumentAssets done");
  }
  return { stamped, failed, skipped };
}
