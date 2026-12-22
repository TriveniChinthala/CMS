import fs from "node:fs";
import path from "node:path";
import { db as rawDb } from "../db/pg/index.js";
import { getTenantDb } from "../db/pg/tenantDb.js";
import {
  assetDiskPath,
  relativeAssetPath,
} from "./assetStorage.js";
import {
  convertToPdf,
  isOfficeConversionAvailable,
} from "./officeConversion.js";
import { watermarkAsset, logWatermarkFailure, brandingForWatermark } from "./watermark.js";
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
  file_path: string;
  conversion_status: string | null;
  storage_provider: string;
}

/**
 * Mark an asset as `pending` and fire the conversion in the background.
 *
 * This function returns immediately — the upload handler must NOT await it.
 * Conversion progress is reflected in assets.conversion_status which the
 * frontend polls (currently piggybacked on the existing assets-list query).
 *
 * If LibreOffice isn't available in this environment, we set the row to
 * `unavailable` *synchronously* so the UI can immediately render the
 * "download to view" fallback instead of spinning forever.
 */
export async function triggerOfficeConversion(
  tenantId: number,
  assetId: number,
): Promise<void> {
  const tdb = getTenantDb(rawDb, tenantId);

  if (!isOfficeConversionAvailable()) {
    await tdb.run(
      "UPDATE assets SET conversion_status = 'unavailable', conversion_error = ? WHERE id = ?",
      ["LibreOffice not installed in this environment", assetId],
    );
    logger.warn({ assetId }, "office conversion unavailable; asset marked 'unavailable'");
    return;
  }

  await tdb.run("UPDATE assets SET conversion_status = 'pending' WHERE id = ?", [assetId]);

  // Fire-and-forget background job. We deliberately don't await — the upload
  // request returns immediately per spec.
  setImmediate(() => {
    runConversionJob(tenantId, assetId).catch((err) => {
      logger.error({ assetId, err: (err as Error).message }, "conversion job crashed");
    });
  });
}

async function runConversionJob(tenantId: number, assetId: number): Promise<void> {
  const tdb = getTenantDb(rawDb, tenantId);
  const asset = await tdb.get<AssetRow>(
    "SELECT id, tenant_id, document_id, file_name, file_path, conversion_status, storage_provider FROM assets WHERE id = ?",
    [assetId],
  );
  if (!asset) {
    logger.warn({ assetId }, "conversion job: asset vanished before run");
    return;
  }

  // Per-asset storage provider: fetch the original to local scratch if it
  // lives in S3, convert on disk, then persist the PDF back to that backend.
  // Driver resolution stays INSIDE the try: a missing S3 config must mark
  // conversion_status='failed' instead of leaving the job stuck 'pending'.
  const finalAbs = assetDiskPath(asset.tenant_id, asset.document_id, asset.id, "pdf", "converted");
  const finalRel = relativeAssetPath(asset.tenant_id, asset.document_id, asset.id, "pdf", "converted");

  let driver: StorageDriver | null = null;
  let src: Awaited<ReturnType<typeof fetchToLocal>> | null = null;
  try {
    driver = await getDriverForAsset(asset.tenant_id, tdb, asset.storage_provider);
    src = await fetchToLocal(driver, asset.file_path);
    const outputDir = path.dirname(
      driver.provider === "local" ? finalAbs : src.absPath,
    );
    // soffice writes <inputStem>.pdf into outputDir. Our on-disk filename
    // for the original is "<assetId>.<ext>" (see assetStorage.assetDiskPath),
    // so the soffice output will be "<assetId>.pdf" in the same directory.
    // We then move it to the canonical "<assetId>_converted.pdf" name so the
    // streaming layer can find it deterministically.
    const { outputPath } = await convertToPdf(src.absPath, outputDir);

    if (driver.provider === "local") {
      if (outputPath !== finalAbs) {
        // Rename to canonical name; remove any pre-existing target.
        try { fs.unlinkSync(finalAbs); } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        }
        fs.renameSync(outputPath, finalAbs);
      }
    } else {
      // Upload the converted PDF to S3 under the canonical variant key.
      await storeFromLocal(driver, finalRel, outputPath);
      try { fs.unlinkSync(outputPath); } catch { /* ignore */ }
    }

    await tdb.run(
      `UPDATE assets
         SET conversion_status = 'completed',
             converted_pdf_path = ?,
             conversion_error = NULL
       WHERE id = ?`,
      [finalRel, assetId],
    );
    logger.info({ assetId, finalRel }, "conversion completed");

    // Architect §2 finalize: if this asset belongs to a doc already sitting
    // at a watermark-applying stage (i.e. it was previously skipped because
    // conversion was failed/pending at approval time), stamp the converted
    // PDF and lock it now. Best-effort, mirrors assetWatermarkRunner.
    await finalizeIfApproved(tdb, asset, finalRel);
  } catch (err) {
    // Clean up any partial output so a retry starts clean.
    if (driver?.provider === "local") {
      try { fs.unlinkSync(finalAbs); } catch { /* ignore */ }
    }
    const msg = String((err as Error)?.message ?? err).slice(0, 1000);
    await tdb.run(
      `UPDATE assets
         SET conversion_status = 'failed',
             conversion_error = ?
       WHERE id = ?`,
      [msg, assetId],
    );
    logger.error({ assetId, err: msg }, "conversion failed");
  } finally {
    src?.cleanup();
  }
}

interface DocStageRow {
  document_id: number;
  current_stage_id: number;
  applies_watermark: number;
}
interface ApprovalCodeRow {
  code: string;
  issued_at: string;
  expiry_date: string | null;
}

/** Also used by the web capture (routes/web-capture.ts) when its PDF lands on a page approved during the print. */
export async function finalizeIfApproved(
  tdb: ReturnType<typeof getTenantDb>,
  asset: Pick<AssetRow, "id" | "tenant_id" | "document_id" | "storage_provider">,
  convertedRel: string,
): Promise<void> {
  const ds = await tdb.get<DocStageRow>(
    `SELECT d.id AS document_id, d.current_stage_id, s.applies_watermark
       FROM documents d
       JOIN stages s ON s.id = d.current_stage_id
      WHERE d.id = ?`,
    [asset.document_id],
  );
  if (!ds || ds.applies_watermark !== 1) return;

  const ac = await tdb.get<ApprovalCodeRow>(
    `SELECT code, issued_at, expiry_date
       FROM approval_codes
      WHERE document_id = ?
      ORDER BY id DESC LIMIT 1`,
    [asset.document_id],
  );
  if (!ac) return; // stage applies watermarks but no approval was ever issued

  const docExpiry = await tdb.get<{ expires_at: string | null }>(
    "SELECT expires_at FROM documents WHERE id = ?",
    [asset.document_id],
  );

  // Same per-asset backend as the rest of the pipeline: fetch the converted
  // PDF to local scratch if it lives in S3, stamp, then persist back.
  // Driver resolution inside the try so config errors record watermark_error.
  const dstRel = relativeAssetPath(asset.tenant_id, asset.document_id, asset.id, "pdf", "converted_watermarked");
  let driver: StorageDriver | null = null;
  let src: Awaited<ReturnType<typeof fetchToLocal>> | null = null;
  let dst: ReturnType<typeof localOutputPath> | null = null;
  try {
    driver = await getDriverForAsset(asset.tenant_id, tdb, asset.storage_provider);
    src = await fetchToLocal(driver, convertedRel);
    dst = localOutputPath(driver, dstRel);
    await watermarkAsset({
      srcPath: src.absPath, dstPath: dst.absPath, ext: "pdf",
      ctx: {
        approvalCode: ac.code,
        issuedAt: ac.issued_at,
        expiryDate: ac.expiry_date ?? docExpiry?.expires_at ?? null,
        ...(await brandingForWatermark(rawDb, asset.tenant_id)),
      },
    });
    await storeFromLocal(driver, dstRel, dst.absPath);
    await tdb.run(
      "UPDATE assets SET is_locked = 1, watermarked_file_path = ?, watermark_error = NULL WHERE id = ?",
      [dstRel, asset.id],
    );
    logger.info({ assetId: asset.id, code: ac.code }, "post-conversion finalize: watermark+lock applied");
  } catch (e) {
    logWatermarkFailure(asset.id, e);
    if (dst && driver?.provider === "local") {
      try { fs.unlinkSync(dst.absPath); } catch { /* ignore */ }
    }
    tdb.run(
      "UPDATE assets SET watermark_error = ? WHERE id = ?",
      [String((e as Error)?.message ?? e).slice(0, 500), asset.id],
    );
  } finally {
    src?.cleanup();
    dst?.cleanup();
  }
}
