import { config } from "../../config/env.js";
import type { Db } from "../../db/pg/index.js";
import { logger } from "../../lib/logger.js";
import { extFromName } from "../assetStorage.js";
import {
  extractAssetMetadata,
  extractPdf,
  persistAssetMetadata,
  isImageExt,
  NO_RENDITION_EXTS,
  type AssetMetadata,
  type MetadataExtractionOptions,
} from "./metadata-extractor.js";
import {
  computePerceptualHash,
  extractDominantColors,
  checkNearDuplicates,
  type SimilarityWarning,
} from "./similarity-engine.js";

export interface AssetAnalysisInput {
  db: Db;
  tenantId: number;
  assetId: number;
  buffer: Buffer;
  fileName: string;
  mimeType: string;
  /** Absolute path on disk, when the bytes are already localised (video probe). */
  absPath?: string;
  /** Override the env-driven extraction limits (tests). */
  metadataOptions?: MetadataExtractionOptions;
}

/**
 * Synchronous half of the upload pipeline: metadata, perceptual hash, dominant
 * colours, near-duplicate warnings. Fast enough to await before responding.
 * Never throws — a failed analysis must not fail an otherwise-good upload.
 */
export async function runInlineAssetAnalysis(
  input: AssetAnalysisInput,
): Promise<SimilarityWarning[]> {
  const { db, tenantId, assetId, buffer, fileName, mimeType, absPath, metadataOptions } = input;
  try {
    const meta = await extractAssetMetadata(buffer, fileName, mimeType, absPath, metadataOptions);
    await persistAssetMetadata(db, tenantId, assetId, meta);
    if (meta.extracted.metadata_status === "deferred") {
      scheduleDeferredPdfMetadata(db, tenantId, assetId, buffer, fileName, meta);
    }
  } catch (err) {
    logger.warn({ assetId, err: (err as Error).message }, "dam: metadata step failed");
  }

  const ext = extFromName(fileName);
  if (!isImageExt(ext) || NO_RENDITION_EXTS.has(ext)) return [];

  let warnings: SimilarityWarning[] = [];
  try {
    const phash = await computePerceptualHash(buffer);
    warnings = await checkNearDuplicates(db, tenantId, assetId, phash);
    await db.run("UPDATE assets SET phash = ? WHERE id = ? AND tenant_id = ?", [
      phash,
      assetId,
      tenantId,
    ]);
    if (warnings.length > 0) {
      logger.warn(
        { assetId, matches: warnings.map((w) => `${w.asset_id}@${w.similarity.toFixed(2)}`) },
        "dam: near-duplicate image uploaded",
      );
    }
  } catch (err) {
    logger.warn({ assetId, err: (err as Error).message }, "dam: perceptual hash step failed");
  }

  try {
    const colors = await extractDominantColors(buffer);
    if (colors.length > 0) {
      await db.run("UPDATE assets SET dominant_colors = ? WHERE id = ? AND tenant_id = ?", [
        JSON.stringify(colors),
        assetId,
        tenantId,
      ]);
    }
  } catch (err) {
    logger.warn({ assetId, err: (err as Error).message }, "dam: dominant colour step failed");
  }

  return warnings;
}

/**
 * Background retry for a PDF too large for the inline pass. Runs in the
 * worker's "background" lane with its own (longer) deadline, so the upload
 * response is never held and inline uploads never queue behind it. Never
 * throws; the outcome is written onto the asset row either way.
 */
function scheduleDeferredPdfMetadata(
  db: Db,
  tenantId: number,
  assetId: number,
  buffer: Buffer,
  fileName: string,
  inlineMeta: AssetMetadata,
): void {
  const timeoutMs = config.damMetadata.deferredTimeoutMs;
  if (timeoutMs <= 0) return;
  setImmediate(() => {
    void (async () => {
      try {
        const pdf = await extractPdf(buffer, fileName, {
          timeoutMs,
          inlineMaxBytes: Number.POSITIVE_INFINITY,
          concurrency: 1,
          lane: "background",
        });
        const meta: AssetMetadata = { ...inlineMeta, ...pdf, extracted: { ...(pdf.extracted ?? {}) } };
        await persistAssetMetadata(db, tenantId, assetId, meta);
        logger.info(
          { assetId, status: meta.extracted.metadata_status ?? "ok" },
          "dam: deferred PDF metadata pass finished",
        );
      } catch (err) {
        logger.warn({ assetId, err: (err as Error).message }, "dam: deferred PDF metadata pass failed");
      }
    })();
  });
}
