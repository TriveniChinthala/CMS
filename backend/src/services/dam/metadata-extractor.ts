import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { config } from "../../config/env.js";
import type { Db } from "../../db/pg/index.js";
import { logger } from "../../lib/logger.js";
import { extFromName } from "../assetStorage.js";
import { computeContentHash, computeContentHashFromFile } from "../duplicate-detector.js";
import { parsePdfInWorker, type PdfParseLane } from "./pdf-metadata-runner.js";

const execFileAsync = promisify(execFile);

const IMAGE_EXTS = new Set(["jpg", "jpeg", "png", "tiff", "tif", "webp", "gif", "bmp"]);
const VIDEO_EXTS = new Set(["mp4", "webm", "mov"]);
const AUDIO_EXTS = new Set(["mp3", "aac", "wav", "ogg"]);
/** Source formats we store as-is: no rendition pipeline, no sharp decode. */
export const NO_RENDITION_EXTS = new Set(["ai", "psd", "cdr", "indd", "idml", "eps", "afdesign", "afpub"]);

export interface AssetMetadata {
  asset_type: string;
  width_px: number | null;
  height_px: number | null;
  resolution_dpi: number | null;
  color_space: string | null;
  has_transparency: boolean;
  orientation: string | null;
  duration_seconds: number | null;
  content_hash: string;
  extracted: Record<string, unknown>;
}

export function isImageExt(ext: string): boolean {
  return IMAGE_EXTS.has(ext);
}
export function isVideoExt(ext: string): boolean {
  return VIDEO_EXTS.has(ext);
}

/** Coarse type from the file alone. The AI tagger (section 4) refines an
 *  image into photograph / illustration / chart / diagram / logo / packshot. */
export function classifyAssetType(fileName: string, mimeType: string): string {
  const ext = extFromName(fileName);
  // Checked first: .psd/.ai carry image/* mime types but Sharp cannot decode
  // them, so they are design sources, not photographs.
  if (NO_RENDITION_EXTS.has(ext)) return "illustration";
  if (IMAGE_EXTS.has(ext) || mimeType.startsWith("image/")) return "photograph";
  if (VIDEO_EXTS.has(ext) || mimeType.startsWith("video/")) return "video";
  if (AUDIO_EXTS.has(ext) || mimeType.startsWith("audio/")) return "audio";
  return "document";
}

function orientationOf(w: number | null, h: number | null): string | null {
  if (!w || !h) return null;
  if (w > h) return "landscape";
  if (h > w) return "portrait";
  return "square";
}

async function extractImage(buffer: Buffer): Promise<Partial<AssetMetadata>> {
  const m = await sharp(buffer).metadata();
  const width = m.width ?? null;
  const height = m.height ?? null;
  return {
    width_px: width,
    height_px: height,
    resolution_dpi: m.density ?? null,
    color_space: m.space ?? null,
    has_transparency: Boolean(m.hasAlpha),
    orientation: orientationOf(width, height),
    extracted: {
      format: m.format ?? null,
      channels: m.channels ?? null,
      depth: m.depth ?? null,
      is_progressive: m.isProgressive ?? null,
      has_profile: m.hasProfile ?? null,
      pages: m.pages ?? null,
      exif_present: Boolean(m.exif),
      icc_present: Boolean(m.icc),
    },
  };
}

/**
 * Why metadata could not be read inline. Stored on
 * assets.extracted_metadata.metadata_status / metadata_status_reason so the
 * library can tell "no metadata yet" from "file has none":
 *   - deferred:    too large for inline parsing; a background pass will retry
 *   - unavailable: parse timed out or failed; upload kept without metadata
 */
export type MetadataStatus = "deferred" | "unavailable";

/** Limits for the inline metadata pass. Defaults come from env (config.damMetadata). */
export interface MetadataExtractionOptions {
  /** Hard deadline for PDF parsing in the worker thread. */
  timeoutMs?: number;
  /** Above this many bytes, PDF parsing is deferred instead of run inline. */
  inlineMaxBytes?: number;
  maxHeapMb?: number;
  concurrency?: number;
  /** "background" for the deferred pass (separate concurrency lane). */
  lane?: PdfParseLane;
}

function resolveOptions(opts: MetadataExtractionOptions = {}): Required<MetadataExtractionOptions> {
  const c = config.damMetadata;
  return {
    timeoutMs: opts.timeoutMs ?? c.timeoutMs,
    inlineMaxBytes: opts.inlineMaxBytes ?? c.inlineMaxBytes,
    maxHeapMb: opts.maxHeapMb ?? c.workerMaxHeapMb,
    concurrency: opts.concurrency ?? c.workerConcurrency,
    lane: opts.lane ?? "inline",
  };
}

function statusFields(status: MetadataStatus, reason: string): Partial<AssetMetadata> {
  return { extracted: { metadata_status: status, metadata_status_reason: reason } };
}

/**
 * PDF page box + document info, parsed in a worker thread (pdf-metadata-runner)
 * so a malformed file can never block the event loop. Never throws.
 */
export async function extractPdf(
  buffer: Buffer,
  fileName: string,
  opts: MetadataExtractionOptions = {},
): Promise<Partial<AssetMetadata>> {
  const o = resolveOptions(opts);
  if (buffer.length > o.inlineMaxBytes) {
    logger.info(
      { fileName, bytes: buffer.length, limitBytes: o.inlineMaxBytes },
      "dam: PDF above inline metadata size limit; deferring extraction",
    );
    return statusFields("deferred", "size_limit");
  }
  const outcome = await parsePdfInWorker(buffer, {
    timeoutMs: o.timeoutMs,
    maxHeapMb: o.maxHeapMb,
    concurrency: o.concurrency,
    lane: o.lane,
  });
  if (outcome.status === "timeout") {
    logger.warn(
      { fileName, bytes: buffer.length, timeoutMs: o.timeoutMs },
      "dam: PDF metadata extraction timed out; worker terminated, upload kept without metadata",
    );
    return statusFields("unavailable", "timeout");
  }
  if (outcome.status === "failed") {
    logger.warn(
      { fileName, bytes: buffer.length, err: outcome.error },
      "dam: PDF metadata extraction failed; upload kept without metadata",
    );
    return statusFields("unavailable", "parse_failed");
  }
  const r = outcome.result;
  const w = r.page_width_pt;
  const h = r.page_height_pt;
  return {
    // PDF points are 1/72 inch; report the page box in pixels at 72 dpi so the
    // library's dimension filters mean something for PDFs too.
    width_px: w != null ? Math.round(w) : null,
    height_px: h != null ? Math.round(h) : null,
    resolution_dpi: 72,
    orientation: w != null && h != null ? orientationOf(w, h) : null,
    extracted: { ...r },
  };
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  bit_rate?: string;
}

/** ffprobe-based video/audio probe. Returns null when ffmpeg isn't installed —
 *  the upload must never fail because of a missing optional binary. */
export async function probeMedia(
  absPath: string,
  timeoutMs: number = config.damMetadata.timeoutMs,
): Promise<Partial<AssetMetadata> | null> {
  try {
    // ffprobe is a child process, so it never blocks the event loop; the
    // timeout (SIGKILL on expiry) only bounds how long the upload waits.
    const { stdout } = await execFileAsync(
      "ffprobe",
      ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", absPath],
      { maxBuffer: 8 * 1024 * 1024, timeout: timeoutMs, killSignal: "SIGKILL" },
    );
    const probe = JSON.parse(stdout) as {
      streams?: FfprobeStream[];
      format?: { duration?: string; format_name?: string; bit_rate?: string };
    };
    const streams = probe.streams ?? [];
    const video = streams.find((s) => s.codec_type === "video");
    const audio = streams.find((s) => s.codec_type === "audio");
    const duration = Number(probe.format?.duration);
    const width = video?.width ?? null;
    const height = video?.height ?? null;
    return {
      width_px: width,
      height_px: height,
      orientation: orientationOf(width, height),
      duration_seconds: Number.isFinite(duration) ? Math.round(duration) : null,
      extracted: {
        container: probe.format?.format_name ?? null,
        video_codec: video?.codec_name ?? null,
        audio_codec: audio?.codec_name ?? null,
        frame_rate: video?.r_frame_rate ?? null,
        bit_rate: probe.format?.bit_rate ?? null,
      },
    };
  } catch (err) {
    logger.info(
      { err: (err as Error).message },
      "dam: ffprobe unavailable or failed — skipping media metadata",
    );
    return null;
  }
}

/** True when ffmpeg/ffprobe are callable on this host. */
export async function isFfmpegAvailable(): Promise<boolean> {
  try {
    await execFileAsync("ffmpeg", ["-version"], { maxBuffer: 1024 * 1024 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Full metadata pass for one uploaded file. Never throws: a format sharp or
 * pdf-lib can't decode degrades to the always-available fields (content hash,
 * coarse asset type).
 *
 * Event-loop safety per format:
 *   - images: sharp runs on libuv's thread pool (async, off the JS thread)
 *   - PDF:    pdf-lib is synchronous, so it runs in a worker thread with a
 *             hard timeout (extractPdf / pdf-metadata-runner)
 *   - video/audio: ffprobe child process with a kill timeout
 *   - Office/other: no inline parsing
 */
export async function extractAssetMetadata(
  buffer: Buffer,
  fileName: string,
  mimeType: string,
  absPath?: string,
  opts: MetadataExtractionOptions = {},
): Promise<AssetMetadata> {
  const ext = extFromName(fileName);
  const base: AssetMetadata = {
    asset_type: classifyAssetType(fileName, mimeType),
    width_px: null,
    height_px: null,
    resolution_dpi: null,
    color_space: null,
    has_transparency: false,
    orientation: null,
    duration_seconds: null,
    // An empty buffer + absPath means a large non-image upload left on disk.
    content_hash: buffer.length === 0 && absPath
      ? await computeContentHashFromFile(absPath)
      : computeContentHash(buffer),
    extracted: {},
  };

  try {
    if (IMAGE_EXTS.has(ext) || (mimeType.startsWith("image/") && !NO_RENDITION_EXTS.has(ext))) {
      Object.assign(base, await extractImage(buffer));
    } else if (ext === "pdf") {
      Object.assign(base, await extractPdf(buffer, fileName, opts));
    } else if (VIDEO_EXTS.has(ext) || AUDIO_EXTS.has(ext)) {
      const probePath = absPath ?? (await writeTempFile(buffer, ext));
      const cleanup = absPath ? null : probePath;
      try {
        const media = await probeMedia(probePath, resolveOptions(opts).timeoutMs);
        if (media) Object.assign(base, media);
      } finally {
        if (cleanup) safeUnlinkDir(cleanup);
      }
    }
  } catch (err) {
    logger.warn(
      { fileName, err: (err as Error).message },
      "dam: metadata extraction failed; keeping base metadata",
    );
  }
  return base;
}

async function writeTempFile(buffer: Buffer, ext: string): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sciagen-dam-"));
  const p = path.join(dir, `probe.${ext}`);
  await fs.promises.writeFile(p, buffer);
  return p;
}

function safeUnlinkDir(filePath: string): void {
  try {
    fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

/** Persist an extraction result onto the asset row. Tenant-scoped by caller. */
export async function persistAssetMetadata(
  db: Db,
  tenantId: number,
  assetId: number,
  meta: AssetMetadata,
): Promise<void> {
  await db.run(
    `UPDATE assets
        SET asset_type = ?, width_px = ?, height_px = ?, resolution_dpi = ?,
            color_space = ?, has_transparency = ?, orientation = ?,
            duration_seconds = ?, extracted_metadata = ?
      WHERE id = ? AND tenant_id = ?`,
    [
      meta.asset_type,
      meta.width_px,
      meta.height_px,
      meta.resolution_dpi,
      meta.color_space,
      meta.has_transparency,
      meta.orientation,
      meta.duration_seconds,
      JSON.stringify(meta.extracted),
      assetId,
      tenantId,
    ],
  );
}
