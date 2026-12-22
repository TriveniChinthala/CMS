import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import multer from "multer";
import type { Request, Response } from "express";
import { fileTypeFromBuffer } from "file-type";
import { extFromName, getMaxUploadMb } from "./assetStorage.js";
import { computeContentHashFromFile, computeFingerprint, type Fingerprint } from "./duplicate-detector.js";
import type { StorageDriver } from "./storageConfig.js";

// CMS-250: content uploads go to a temp file on disk, never into memory. With a
// 500 MB per-file limit and the multi-upload page sending three files at once,
// memory buffering would put ~1.5 GB per user batch on the heap. Everything
// downstream takes an UploadedFile, which is either such a temp file (`path`) or
// bytes already in memory (`buffer` — the ZIP bulk path, whose entries are
// unpacked from an in-memory archive).

export interface UploadedFile {
  originalname: string;
  size: number;
  path?: string;
  buffer?: Buffer;
}

export const UPLOAD_TMP_DIR = path.join(os.tmpdir(), "cms-uploads");

/**
 * Per-request upload middleware for a single `file` field: the tenant's own
 * size limit (tenant_settings.max_upload_mb, resolved per request so an admin's
 * change applies immediately), streamed to a temp file that is deleted once the
 * response has been sent. multer aborts and removes the partial file as soon as
 * the limit is exceeded. The limit is stashed on the request so LIMIT_FILE_SIZE
 * handlers can quote it.
 */
export async function uploadToTempWithTenantLimit(
  req: Request,
  res: Response,
  next: (e?: unknown) => void,
): Promise<void> {
  let mb: number;
  try {
    mb = await getMaxUploadMb(req.tenantDb!);
  } catch (e) {
    next(e);
    return;
  }
  req.maxUploadMb = mb;
  fs.mkdirSync(UPLOAD_TMP_DIR, { recursive: true });
  res.on("close", () => {
    const tmp = (req as Request & { file?: Express.Multer.File }).file?.path;
    if (tmp) fs.rm(tmp, { force: true }, () => {});
  });
  multer({
    storage: multer.diskStorage({ destination: UPLOAD_TMP_DIR }),
    limits: { fileSize: mb * 1024 * 1024, files: 1 },
  }).single("file")(req, res, next);
}

// Every signature the upload allowlist relies on sits at the start of the file.
const SNIFF_BYTES = 64 * 1024;

/**
 * Magic-byte detected extension (lower-case), or undefined when unrecognised.
 * For a file on disk only its first SNIFF_BYTES are read. (Not file-type's own
 * fileTypeFromFile: it dynamically imports `strtok3` at runtime, which the
 * esbuild bundle cannot resolve under pnpm's strict node_modules.)
 */
export async function detectFileExt(file: UploadedFile): Promise<string | undefined> {
  let bytes = file.buffer;
  if (!bytes) {
    const fh = await fs.promises.open(file.path!, "r");
    try {
      const head = Buffer.alloc(SNIFF_BYTES);
      const { bytesRead } = await fh.read(head, 0, SNIFF_BYTES, 0);
      bytes = head.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
  }
  const detected = (await fileTypeFromBuffer(bytes))?.ext?.toLowerCase();
  if (detected && detected !== "xml") return detected;
  return looksLikeSvg(bytes) ? "svg" : detected;
}

// An SVG document: optional BOM, XML declaration, comments and DOCTYPE, then
// the <svg> root element. file-type does not recognise text formats.
const SVG_ROOT = /^﻿?\s*(?:<\?xml[^>]*\?>\s*)?(?:(?:<!--[\s\S]*?-->|<!DOCTYPE[^>]*>)\s*)*<svg[\s>]/i;

export function looksLikeSvg(bytes: Buffer): boolean {
  return SVG_ROOT.test(bytes.subarray(0, SNIFF_BYTES).toString("utf8"));
}

/** Store the upload under `relativePath`, streaming from disk when possible. */
export async function writeUploadedFile(
  driver: StorageDriver,
  relativePath: string,
  file: UploadedFile,
): Promise<void> {
  if (file.path && driver.writeFromFile) {
    await driver.writeFromFile(relativePath, file.path);
    return;
  }
  await driver.write(relativePath, file.buffer ?? (await fs.promises.readFile(file.path!)));
}

// Formats whose analysis (sharp, pdf-lib, perceptual hash, colours) needs the
// bytes in memory. Everything else — video, audio, Office, archives — is hashed
// and probed straight from the file, so a 500 MB video is never loaded.
const IN_MEMORY_ANALYSIS_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "tif", "tiff", "bmp", "svg", "pdf"]);

/**
 * Bytes for the inline DAM analysis: the real bytes for images and PDFs, an
 * empty buffer otherwise (callers pass `file.path` as absPath alongside it).
 */
export async function analysisBytes(file: UploadedFile): Promise<Buffer> {
  if (file.buffer) return file.buffer;
  if (!file.path || !IN_MEMORY_ANALYSIS_EXTS.has(extFromName(file.originalname))) return Buffer.alloc(0);
  return fs.promises.readFile(file.path);
}

/** Duplicate-detection fingerprint without loading non-image files into memory. */
export async function fingerprintUploadedFile(file: UploadedFile, mime: string): Promise<Fingerprint> {
  if (file.buffer) return computeFingerprint(file.buffer, file.originalname, mime);
  const bytes = await analysisBytes(file);
  if (bytes.length > 0) return computeFingerprint(bytes, file.originalname, mime);
  return { contentHash: await computeContentHashFromFile(file.path!), perceptualHash: null };
}
