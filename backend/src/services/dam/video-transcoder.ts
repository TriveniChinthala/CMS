import fs from "node:fs";
import path from "node:path";
import ffmpeg from "fluent-ffmpeg";
import sharp from "sharp";
import type { Db } from "../../db/pg/index.js";
import { logger } from "../../lib/logger.js";
import { getTenantDb } from "../../db/pg/tenantDb.js";
import {
  fetchToLocal,
  getDriverForAsset,
  localOutputPath,
  storeFromLocal,
  type StorageDriver,
} from "../storageConfig.js";
import { listRenditionProfiles, type RenditionProfileRow } from "./renditionProfiles.js";
import { renditionRelativePath } from "./paths.js";

/**
 * Video transcoding: an H.264/AAC MP4 ladder plus poster/thumbnail frame grabs.
 *
 * fluent-ffmpeg drives the ffmpeg binary through an argument array (never a
 * shell string), so a file path can't be reinterpreted as shell syntax. The
 * binary itself is optional: every entry point degrades to "generated nothing,
 * reported why" when ffmpeg/ffprobe are absent. An upload must never fail
 * because of a missing optional binary.
 *
 * Frame grabs (video_poster / video_thumb) are recorded with
 * rendition_type='poster'; the MP4 rungs with rendition_type='video'.
 */

/** Codec names ffprobe reports for an already-H.264 stream. */
const H264_CODECS = new Set(["h264", "avc1", "x264"]);

/** Profiles whose target_format is one of these are frame grabs, not transcodes. */
const FRAME_FORMATS = new Set(["jpeg", "jpg", "png"]);

export interface VideoMetadata {
  /** Whole seconds. */
  duration: number;
  width: number;
  height: number;
  codec: string;
  /** Container bitrate in kbps. */
  bitrate: number;
  fps: number;
  audioCodec: string;
  audioChannels: number;
}

/** One produced file. `duration`/`bitrate` are only meaningful for MP4 rungs. */
export interface TranscodeResult {
  profileCode: string;
  filePath: string;
  fileName: string;
  fileSize: number;
  width: number;
  height: number;
  format: string;
  duration?: number;
  bitrate?: number;
}

export interface TranscodeOptions {
  profileCode: string;
  maxWidth: number;
  maxHeight: number;
  videoCodec: string;
  crf: number;
  audioCodec: string;
  audioBitrate: string;
  preset: string;
}

export interface PosterFrameOptions {
  profileCode: string;
  /** Seconds into the video. Clamped to the source duration by the caller. */
  timestamp: number;
  maxWidth: number;
  format: string;
}

/**
 * True when the ffmpeg binary is callable. fluent-ffmpeg reports a missing
 * binary through the callback rather than throwing, but the synchronous spawn
 * setup can still throw on an exotic failure, so that is caught too.
 */
export async function isFFmpegAvailable(): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      ffmpeg.getAvailableFormats((err) => resolve(!err));
    } catch {
      resolve(false);
    }
  });
}

/**
 * ffprobe reports the frame rate as the exact rational "num/den" (e.g.
 * "30000/1001"). The spec's sketch ran this through `eval`; parsing the
 * fraction is both safer and clearer, machine-generated input notwithstanding.
 */
export function parseFrameRate(raw: string | undefined | null): number {
  if (!raw) return 0;
  const [numRaw, denRaw] = raw.split("/");
  const num = Number(numRaw);
  const den = denRaw === undefined ? 1 : Number(denRaw);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return 0;
  return Math.round((num / den) * 100) / 100;
}

/** Rejects when ffprobe is unavailable or the file is not decodable. */
export async function getVideoMetadata(filePath: string): Promise<VideoMetadata> {
  return new Promise((resolve, reject) => {
    try {
      ffmpeg.ffprobe(filePath, (err, metadata) => {
        if (err) { reject(err); return; }
        const streams = metadata?.streams ?? [];
        const video = streams.find((s) => s.codec_type === "video");
        const audio = streams.find((s) => s.codec_type === "audio");
        const duration = Number(metadata?.format?.duration);
        const bitRate = Number(metadata?.format?.bit_rate);
        resolve({
          duration: Number.isFinite(duration) ? Math.round(duration) : 0,
          width: video?.width ?? 0,
          height: video?.height ?? 0,
          codec: video?.codec_name ?? "unknown",
          bitrate: Number.isFinite(bitRate) ? Math.round(bitRate / 1000) : 0,
          fps: parseFrameRate(video?.r_frame_rate),
          audioCodec: audio?.codec_name ?? "none",
          audioChannels: audio?.channels ?? 0,
        });
      });
    } catch (err) {
      reject(err as Error);
    }
  });
}

/**
 * Downscale-and-normalise one rung.
 *
 * The scale filter's quote pairs matter: `min(...)` must be wrapped as
 * `'min(a,b)'` on BOTH arguments. The spec's sketch had a stray quote before
 * the second parenthesis (`min'(...)`), which ffmpeg rejects as a malformed
 * filtergraph.
 */
export async function transcodeVideo(
  sourcePath: string,
  outputPath: string,
  options: TranscodeOptions,
): Promise<TranscodeResult> {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const scale =
    `scale='min(${options.maxWidth},iw)':'min(${options.maxHeight},ih)'` +
    `:force_original_aspect_ratio=decrease:force_divisible_by=2`;

  await new Promise<void>((resolve, reject) => {
    ffmpeg(sourcePath)
      .videoCodec(options.videoCodec)
      .audioCodec(options.audioCodec)
      .audioBitrate(options.audioBitrate)
      .outputOptions([
        "-crf", String(options.crf),
        "-preset", options.preset,
        // Moves the moov atom to the front so a player can start before the
        // whole file has downloaded.
        "-movflags", "+faststart",
        // 4:2:0 8-bit — the only pixel format every browser decodes.
        "-pix_fmt", "yuv420p",
        "-y",
      ])
      .videoFilter(scale)
      .output(outputPath)
      .on("end", () => resolve())
      .on("error", (err: Error) => reject(err))
      .run();
  });

  const stats = fs.statSync(outputPath);
  // Re-probe the OUTPUT for its real dimensions: the scale filter's
  // aspect-preserving clamp means they are rarely exactly maxWidth×maxHeight.
  // A probe failure here must not discard a file that was written fine.
  let width = options.maxWidth;
  let height = options.maxHeight;
  let duration: number | undefined;
  let bitrate: number | undefined;
  try {
    const meta = await getVideoMetadata(outputPath);
    if (meta.width > 0) width = meta.width;
    if (meta.height > 0) height = meta.height;
    duration = meta.duration;
    bitrate = meta.bitrate;
  } catch (err) {
    logger.info(
      { outputPath, err: (err as Error).message },
      "dam: could not probe transcoded output — recording requested dimensions",
    );
  }

  return {
    profileCode: options.profileCode,
    filePath: outputPath,
    fileName: path.basename(outputPath),
    fileSize: stats.size,
    width,
    height,
    format: "mp4",
    duration,
    bitrate,
  };
}

/** Grab a single frame as a JPEG/PNG still. */
export async function extractPosterFrame(
  sourcePath: string,
  outputPath: string,
  options: PosterFrameOptions,
): Promise<TranscodeResult> {
  const folder = path.dirname(outputPath);
  const filename = path.basename(outputPath);
  fs.mkdirSync(folder, { recursive: true });

  // fluent-ffmpeg names screenshot files itself and reports what it wrote
  // through the `filenames` event, so we read that rather than assuming it used
  // `filename` verbatim.
  const actual = await new Promise<string>((resolve, reject) => {
    let produced: string | null = null;
    ffmpeg(sourcePath)
      .on("filenames", (names: string[]) => { produced = names[0] ?? null; })
      .on("end", () => resolve(path.join(folder, produced ?? filename)))
      .on("error", (err: Error) => reject(err))
      .screenshots({
        timestamps: [Math.max(0, options.timestamp)],
        filename,
        folder,
        size: `${options.maxWidth}x?`,
      });
  });

  // The caller's `outputPath` is what gets recorded as the rendition's storage
  // path, and on local disk the file is already AT its final location — so if
  // fluent-ffmpeg chose a different name, move it back or the DB row would
  // point at a file that isn't there.
  const written = outputPath;
  if (actual !== outputPath) {
    fs.renameSync(actual, outputPath);
  }

  const stats = fs.statSync(written);
  // Real output dimensions from Sharp — `size: "WxH?"` keeps the aspect ratio,
  // so the height is whatever the source ratio produced.
  let width = options.maxWidth;
  let height = 0;
  try {
    const meta = await sharp(written).metadata();
    width = meta.width ?? width;
    height = meta.height ?? 0;
  } catch (err) {
    logger.info(
      { written, err: (err as Error).message },
      "dam: could not read poster frame dimensions",
    );
  }

  return {
    profileCode: options.profileCode,
    filePath: written,
    fileName: path.basename(written),
    fileSize: stats.size,
    width,
    height,
    format: options.format === "png" ? "png" : "jpeg",
  };
}

export interface VideoProcessResult {
  generated: string[];
  skipped: string[];
  metadata: VideoMetadata | null;
}

export interface ProcessVideoInput {
  db: Db;
  tenantId: number;
  assetId: number;
  srcAbsPath: string;
  driver: StorageDriver;
  /** Restrict the run to these profile codes (the poster-frame endpoint). */
  onlyProfileCodes?: string[];
  /** Override the frame-grab timestamp, in seconds. Defaults to 1s. */
  posterTimestamp?: number;
}

async function recordRendition(
  db: Db,
  tenantId: number,
  assetId: number,
  profile: RenditionProfileRow,
  relPath: string,
  produced: TranscodeResult,
  renditionType: "video" | "poster",
  provider: string,
): Promise<void> {
  await db.run(
    `INSERT INTO asset_renditions
       (tenant_id, source_asset_id, profile_id, rendition_type, file_path, file_name,
        file_size, width_px, height_px, format, duration_seconds, bitrate_kbps,
        storage_provider)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      tenantId,
      assetId,
      profile.id,
      renditionType,
      relPath,
      path.basename(relPath),
      produced.fileSize,
      produced.width || null,
      produced.height || null,
      produced.format,
      produced.duration ?? null,
      produced.bitrate ?? null,
      provider,
    ],
  );
}

/** Store the source's own facts on the asset row without clobbering anything
 *  the inline metadata pass already established. */
async function persistSourceMetadata(
  db: Db,
  tenantId: number,
  assetId: number,
  meta: VideoMetadata,
): Promise<void> {
  await db.run(
    `UPDATE assets
        SET width_px         = COALESCE(width_px, ?),
            height_px        = COALESCE(height_px, ?),
            duration_seconds = COALESCE(duration_seconds, ?),
            extracted_metadata = COALESCE(extracted_metadata, '{}'::jsonb) || ?::jsonb
      WHERE id = ? AND tenant_id = ?`,
    [
      meta.width || null,
      meta.height || null,
      meta.duration || null,
      JSON.stringify({
        video_codec: meta.codec,
        audio_codec: meta.audioCodec,
        audio_channels: meta.audioChannels,
        frame_rate: meta.fps,
        bit_rate_kbps: meta.bitrate,
      }),
      assetId,
      tenantId,
    ],
  );
}

/**
 * Main orchestrator, called from the rendition engine when an uploaded asset is
 * a video. One profile failing never aborts the others.
 */
export async function processVideoAsset(input: ProcessVideoInput): Promise<VideoProcessResult> {
  const { db, tenantId, assetId, srcAbsPath, driver } = input;
  const result: VideoProcessResult = { generated: [], skipped: [], metadata: null };

  if (!(await isFFmpegAvailable())) {
    logger.info({ assetId }, "dam: ffmpeg not available — skipping video processing");
    result.skipped.push("ffmpeg_unavailable");
    return result;
  }

  try {
    result.metadata = await getVideoMetadata(srcAbsPath);
    await persistSourceMetadata(db, tenantId, assetId, result.metadata);
  } catch (err) {
    // Unprobeable source: still worth attempting the ladder, just without the
    // no-upscale short-circuit.
    logger.warn(
      { assetId, err: (err as Error).message },
      "dam: could not probe source video — transcoding without skip logic",
    );
    result.skipped.push("metadata_unavailable");
  }

  const profiles = (await listRenditionProfiles(db, tenantId, true, "video")).filter(
    (p) => !input.onlyProfileCodes || input.onlyProfileCodes.includes(p.code),
  );
  if (profiles.length === 0) {
    result.skipped.push("no_video_profiles");
    return result;
  }

  const meta = result.metadata;
  const sourceIsH264 = meta ? H264_CODECS.has(meta.codec.toLowerCase()) : false;

  for (const profile of profiles) {
    const isFrame = FRAME_FORMATS.has((profile.target_format ?? "").toLowerCase());
    // Same convention as the image pipeline: the extension IS target_format, so
    // a jpeg profile produces `*.jpeg` and stores format='jpeg'.
    const format = isFrame ? profile.target_format ?? "jpeg" : "mp4";
    const relPath = renditionRelativePath(tenantId, assetId, profile.code, format);
    const out = localOutputPath(driver, relPath);

    try {
      let produced: TranscodeResult;
      if (isFrame) {
        // Default to 1s in, but never past the end of a very short clip.
        const requested = input.posterTimestamp ?? 1;
        const timestamp = meta && meta.duration > 0 ? Math.min(requested, Math.max(0, meta.duration - 1)) : requested;
        produced = await extractPosterFrame(srcAbsPath, out.absPath, {
          profileCode: profile.code,
          timestamp,
          maxWidth: profile.max_width ?? 1280,
          format: profile.target_format ?? "jpeg",
        });
      } else {
        // No upscaling: a source already SMALLER than this rung and already
        // H.264 needs no rung of its own. A same-size or larger source is still
        // transcoded (it gains faststart and a normalised pixel format), and a
        // differently-encoded source is always transcoded to normalise it.
        if (
          meta &&
          sourceIsH264 &&
          profile.max_height != null &&
          meta.height > 0 &&
          meta.height < profile.max_height
        ) {
          result.skipped.push(`${profile.code}:no_upscale`);
          continue;
        }
        produced = await transcodeVideo(srcAbsPath, out.absPath, {
          profileCode: profile.code,
          maxWidth: profile.max_width ?? 1920,
          maxHeight: profile.max_height ?? 1080,
          videoCodec: profile.video_codec ?? "libx264",
          crf: profile.video_crf ?? 23,
          audioCodec: profile.audio_codec ?? "aac",
          audioBitrate: profile.audio_bitrate ?? "128k",
          preset: profile.video_preset ?? "medium",
        });
      }

      await storeFromLocal(driver, relPath, produced.filePath);
      await recordRendition(
        db, tenantId, assetId, profile, relPath, produced,
        isFrame ? "poster" : "video", driver.provider,
      );
      result.generated.push(profile.code);
    } catch (err) {
      logger.warn(
        { assetId, profile: profile.code, err: (err as Error).message },
        "dam: video rendition failed",
      );
      result.skipped.push(profile.code);
    } finally {
      out.cleanup();
    }
  }

  return result;
}

/**
 * Re-extract the poster and list thumbnail at a chosen timestamp, replacing
 * whatever frame grabs the asset already has. Returns undefined when the asset
 * doesn't exist; the ffmpeg-absent case comes back as a normal result with
 * `skipped: ["ffmpeg_unavailable"]`.
 */
export async function replacePosterFrame(
  db: Db,
  tenantId: number,
  assetId: number,
  timestampSeconds: number,
): Promise<VideoProcessResult | undefined> {
  const asset = await db.get<{
    id: number; file_path: string; storage_provider: string | null;
  }>(
    "SELECT id, file_path, storage_provider FROM assets WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL",
    [assetId, tenantId],
  );
  if (!asset) return undefined;

  // Check BEFORE deleting anything. Extracting a new frame is what justifies
  // discarding the old one, so on a host without ffmpeg this has to be a no-op
  // — otherwise the asset would permanently lose the poster it already had
  // while the caller is told the request did nothing.
  if (!(await isFFmpegAvailable())) {
    logger.info({ assetId }, "dam: ffmpeg not available — poster frame left unchanged");
    return { generated: [], skipped: ["ffmpeg_unavailable"], metadata: null };
  }

  const tdb = getTenantDb(db, tenantId);
  const driver = await getDriverForAsset(tenantId, tdb, asset.storage_provider);

  // Drop the old frame grabs (bytes then rows) so the replacement is not a
  // second poster competing with the first.
  const existing = await db.all<{ id: number; file_path: string; storage_provider: string }>(
    `SELECT id, file_path, storage_provider
       FROM asset_renditions
      WHERE source_asset_id = ? AND tenant_id = ? AND rendition_type = 'poster'`,
    [assetId, tenantId],
  );
  for (const row of existing) {
    try {
      const rowDriver = await getDriverForAsset(tenantId, tdb, row.storage_provider);
      await rowDriver.delete(row.file_path);
    } catch (err) {
      logger.warn(
        { renditionId: row.id, err: (err as Error).message },
        "dam: old poster byte delete failed",
      );
    }
    await db.run("DELETE FROM asset_renditions WHERE id = ? AND tenant_id = ?", [row.id, tenantId]);
  }

  const localised = await fetchToLocal(driver, asset.file_path);
  try {
    return await processVideoAsset({
      db,
      tenantId,
      assetId,
      srcAbsPath: localised.absPath,
      driver,
      onlyProfileCodes: ["video_poster", "video_thumb"],
      posterTimestamp: timestampSeconds,
    });
  } finally {
    localised.cleanup();
  }
}
