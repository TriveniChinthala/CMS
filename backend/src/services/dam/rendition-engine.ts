import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import type { Db } from "../../db/pg/index.js";
import { logger } from "../../lib/logger.js";
import { extFromName } from "../assetStorage.js";
import {
  getDriverForAsset,
  fetchToLocal,
  localOutputPath,
  storeFromLocal,
  type StorageDriver,
} from "../storageConfig.js";
import { getTenantDb } from "../../db/pg/tenantDb.js";
import { isImageExt, isVideoExt, NO_RENDITION_EXTS } from "./metadata-extractor.js";
import { listRenditionProfiles, type RenditionProfileRow } from "./renditionProfiles.js";
import { renderDraftOverlay } from "./watermark-engine.js";
import { isFFmpegAvailable, processVideoAsset } from "./video-transcoder.js";
import { renditionRelativePath } from "./paths.js";

export interface RenditionRow {
  id: number;
  tenant_id: number;
  source_asset_id: number;
  profile_id: number;
  /** image | video | poster — see pg-migrations/046. */
  rendition_type: string;
  file_path: string;
  file_name: string;
  file_size: number;
  width_px: number | null;
  height_px: number | null;
  format: string;
  resolution_dpi: number | null;
  color_space: string | null;
  /** Video rungs only. */
  duration_seconds: number | null;
  bitrate_kbps: number | null;
  storage_provider: string;
}

type FitMode = "cover" | "contain" | "fill" | "inside" | "outside";

function fitOf(profile: RenditionProfileRow): FitMode {
  const allowed: FitMode[] = ["cover", "contain", "fill", "inside", "outside"];
  const mode = (profile.fit_mode ?? "inside") as FitMode;
  return allowed.includes(mode) ? mode : "inside";
}

function applyOutputFormat(
  pipeline: sharp.Sharp,
  profile: RenditionProfileRow,
): sharp.Sharp {
  const quality = profile.quality ?? 85;
  switch (profile.target_format) {
    case "jpeg":
      return pipeline.flatten({ background: "#ffffff" }).jpeg({ quality });
    case "png":
      return pipeline.png();
    case "webp":
      return pipeline.webp({ quality });
    case "tiff":
      return pipeline.tiff();
    default:
      return pipeline;
  }
}

async function renderImageProfile(
  srcAbsPath: string,
  outAbsPath: string,
  profile: RenditionProfileRow,
): Promise<sharp.OutputInfo> {
  let pipeline = sharp(srcAbsPath);
  if (profile.max_width || profile.max_height) {
    pipeline = pipeline.resize({
      width: profile.max_width ?? undefined,
      height: profile.max_height ?? undefined,
      fit: fitOf(profile),
      withoutEnlargement: true,
    });
  }
  if (profile.target_dpi) pipeline = pipeline.withMetadata({ density: profile.target_dpi });

  fs.mkdirSync(path.dirname(outAbsPath), { recursive: true });
  if (!profile.watermark) {
    return applyOutputFormat(pipeline, profile).toFile(outAbsPath);
  }

  // Stamp AFTER the resize so the mark is sized to the rendition the viewer
  // actually sees, not to the (possibly huge) source.
  const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });
  const overlay = await renderDraftOverlay(info.width, info.height);
  return applyOutputFormat(sharp(data).composite([{ input: overlay }]), profile).toFile(outAbsPath);
}

async function recordRendition(
  db: Db,
  tenantId: number,
  assetId: number,
  profile: RenditionProfileRow,
  relPath: string,
  info: { size: number; width?: number; height?: number },
  provider: string,
): Promise<void> {
  await db.run(
    `INSERT INTO asset_renditions
       (tenant_id, source_asset_id, profile_id, rendition_type, file_path, file_name, file_size,
        width_px, height_px, format, resolution_dpi, color_space, storage_provider)
     VALUES (?, ?, ?, 'image', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      tenantId,
      assetId,
      profile.id,
      relPath,
      path.basename(relPath),
      info.size,
      info.width ?? null,
      info.height ?? null,
      profile.target_format ?? "jpeg",
      profile.target_dpi,
      profile.color_space,
      provider,
    ],
  );
}

export interface GenerateResult {
  generated: string[];
  skipped: string[];
}

/**
 * Generate every default rendition for an asset. Images go through Sharp;
 * videos through ffmpeg (skipped entirely when ffmpeg is absent). Source
 * formats Sharp cannot decode (AI/PSD/CDR/INDD…) are stored as-is with no
 * renditions, per spec.
 */
export async function generateRenditions(
  db: Db,
  tenantId: number,
  assetId: number,
): Promise<GenerateResult> {
  const result: GenerateResult = { generated: [], skipped: [] };
  const asset = await db.get<{
    id: number;
    file_name: string;
    file_path: string;
    storage_provider: string | null;
  }>("SELECT id, file_name, file_path, storage_provider FROM assets WHERE id = ? AND tenant_id = ?", [
    assetId,
    tenantId,
  ]);
  if (!asset) return result;

  const ext = extFromName(asset.file_name);
  if (NO_RENDITION_EXTS.has(ext)) {
    result.skipped.push("unsupported_source_format");
    return result;
  }

  const tdb = getTenantDb(db, tenantId);
  let driver: StorageDriver;
  try {
    driver = await getDriverForAsset(tenantId, tdb, asset.storage_provider);
  } catch (err) {
    logger.warn({ assetId, err: (err as Error).message }, "dam: no storage driver for renditions");
    result.skipped.push("storage_unavailable");
    return result;
  }

  let localised: { absPath: string; cleanup: () => void };
  try {
    localised = await fetchToLocal(driver, asset.file_path);
  } catch (err) {
    logger.warn({ assetId, err: (err as Error).message }, "dam: source bytes unavailable");
    result.skipped.push("source_missing");
    return result;
  }

  try {
    if (!fs.existsSync(localised.absPath)) {
      result.skipped.push("source_missing");
      return result;
    }

    if (isVideoExt(ext)) {
      const videoResult = await processVideoAsset({
        db,
        tenantId,
        assetId,
        srcAbsPath: localised.absPath,
        driver,
      });
      result.generated.push(...videoResult.generated);
      result.skipped.push(...videoResult.skipped);
      return result;
    }

    if (!isImageExt(ext)) {
      result.skipped.push("not_renderable");
      return result;
    }

    // media_type='image' matters now that video profiles exist and are also
    // flagged is_default — without it Sharp would be handed the H.264 ladder.
    const profiles = await listRenditionProfiles(db, tenantId, true, "image");
    // The draft-watermark profile is not in the default set but is needed to
    // serve unapproved assets, so it is always generated for images.
    const all = await listRenditionProfiles(db, tenantId, false, "image");
    const draft = all.find((p) => p.code === "draft_watermark");
    const targets = draft && !profiles.some((p) => p.id === draft.id) ? [...profiles, draft] : profiles;

    for (const profile of targets) {
      const format = profile.target_format ?? "jpeg";
      const relPath = renditionRelativePath(tenantId, assetId, profile.code, format);
      const out = localOutputPath(driver, relPath);
      try {
        const info = await renderImageProfile(localised.absPath, out.absPath, profile);
        await storeFromLocal(driver, relPath, out.absPath);
        await recordRendition(db, tenantId, assetId, profile, relPath, info, driver.provider);
        result.generated.push(profile.code);
      } catch (err) {
        logger.warn(
          { assetId, profile: profile.code, err: (err as Error).message },
          "dam: rendition generation failed",
        );
        result.skipped.push(profile.code);
      } finally {
        out.cleanup();
      }
    }
    return result;
  } finally {
    localised.cleanup();
  }
}

/** Drop an asset's renditions (bytes + rows). Used when a new version lands. */
export async function deleteRenditions(
  db: Db,
  tenantId: number,
  assetId: number,
): Promise<number> {
  const rows = await db.all<{ id: number; file_path: string; storage_provider: string }>(
    "SELECT id, file_path, storage_provider FROM asset_renditions WHERE source_asset_id = ? AND tenant_id = ?",
    [assetId, tenantId],
  );
  const tdb = getTenantDb(db, tenantId);
  for (const row of rows) {
    try {
      const driver = await getDriverForAsset(tenantId, tdb, row.storage_provider);
      await driver.delete(row.file_path);
    } catch (err) {
      logger.warn(
        { renditionId: row.id, err: (err as Error).message },
        "dam: rendition byte delete failed",
      );
    }
  }
  await db.run("DELETE FROM asset_renditions WHERE source_asset_id = ? AND tenant_id = ?", [
    assetId,
    tenantId,
  ]);
  return rows.length;
}

/** Full regeneration — used after a new version replaces an asset's bytes, and
 *  by the "Regenerate renditions" action on the asset panel. */
export async function regenerateRenditions(
  db: Db,
  tenantId: number,
  assetId: number,
): Promise<GenerateResult> {
  // Deleting first only makes sense if we can actually rebuild. A video on a
  // host without ffmpeg would otherwise be stripped of every rendition it
  // already had and given none back, which is strictly worse than doing
  // nothing — so bail out before the destructive step.
  const asset = await db.get<{ file_name: string }>(
    "SELECT file_name FROM assets WHERE id = ? AND tenant_id = ?",
    [assetId, tenantId],
  );
  if (asset && isVideoExt(extFromName(asset.file_name)) && !(await isFFmpegAvailable())) {
    logger.info({ assetId }, "dam: ffmpeg not available — renditions left untouched");
    return { generated: [], skipped: ["ffmpeg_unavailable"] };
  }

  await deleteRenditions(db, tenantId, assetId);
  return generateRenditions(db, tenantId, assetId);
}

export async function listRenditions(
  db: Db,
  tenantId: number,
  assetId: number,
): Promise<Array<RenditionRow & { profile_code: string; profile_name: string }>> {
  return db.all(
    `SELECT r.*, p.code AS profile_code, p.name AS profile_name
       FROM asset_renditions r
       JOIN rendition_profiles p ON p.id = r.profile_id
      WHERE r.source_asset_id = ? AND r.tenant_id = ?
      ORDER BY p.sort_order, r.id`,
    [assetId, tenantId],
  );
}

export async function getRendition(
  db: Db,
  tenantId: number,
  assetId: number,
  code: string,
): Promise<RenditionRow | undefined> {
  return db.get<RenditionRow>(
    `SELECT r.*
       FROM asset_renditions r
       JOIN rendition_profiles p ON p.id = r.profile_id
      WHERE r.source_asset_id = ? AND r.tenant_id = ? AND p.code = ?
      ORDER BY r.id DESC
      LIMIT 1`,
    [assetId, tenantId, code],
  );
}
