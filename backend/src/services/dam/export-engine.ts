import { csvCell } from "../../lib/csvSafe.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// archiver v8 is pure ESM and dropped the `archiver("zip", …)` factory of v5 —
// the formats are exported as classes instead.
import { ZipArchive } from "archiver";
import sharp from "sharp";
import { PDFDocument } from "pdf-lib";
import type { Db } from "../../db/pg/index.js";
import { logger } from "../../lib/logger.js";
import { getTenantDb } from "../../db/pg/tenantDb.js";
import { extFromName } from "../assetStorage.js";
import {
  fetchToLocal,
  getDriverForAsset,
  getStorageDriver,
  type StorageDriver,
} from "../storageConfig.js";
import { BULK_JOB_TEMP_ROOT, notifyExportJobFinished, removeJobTempDir } from "../bulkJobs.js";
import { createNotification } from "../notifications.js";
import { ServerShuttingDownError, isShuttingDown } from "../../lib/shutdown.js";
import { buildDocumentZip } from "../documentExport.js";
import { isImageExt, NO_RENDITION_EXTS } from "./metadata-extractor.js";
import { getRendition, listRenditions } from "./rendition-engine.js";
import { checkDownloadPermission } from "./rights-manager.js";
import { exportRelativePath } from "./paths.js";

// See packshot-service.ts for why DAM services take the raw Db + explicit tenantId.

const MM_PER_INCH = 25.4;

/** How long a generated export stays downloadable before the daily sweep
 *  deletes both the row and the file. */
export const EXPORT_TTL_HOURS = 24;

/** Roles that may download any user's export, not just their own. */
const EXPORT_ADMIN_ROLE_SLUGS = ["tenant-admin", "super-admin"];

// ---------------------------------------------------------------------------
// Print-ready export
// ---------------------------------------------------------------------------

export type PrintOutputFormat = "tiff" | "png" | "pdf";

export interface PrintReadyOptions {
  bleedMm?: number;
  includeCropMarks?: boolean;
  colorMode?: "cmyk" | "rgb";
  dpi?: number;
  format?: PrintOutputFormat;
}

export interface PrintReadyResult {
  buffer: Buffer;
  fileName: string;
  mimeType: string;
  widthPx: number;
  heightPx: number;
  bleedPx: number;
  /** The colour space of the bytes actually produced, read back from the output
   *  — never merely the colour space that was requested. */
  colorSpace: string;
  cropMarks: boolean;
  /** Set when the output had to deviate from what was asked for. */
  note?: string;
}

function cropMarkSvg(width: number, height: number, bleedPx: number): string {
  // Marks sit in the bleed margin, pointing at each trim corner.
  const len = Math.max(12, Math.round(bleedPx * 0.8));
  const offset = Math.max(2, Math.round(bleedPx * 0.15));
  const stroke = `stroke="black" stroke-width="1"`;
  const x0 = bleedPx;
  const y0 = bleedPx;
  const x1 = width - bleedPx;
  const y1 = height - bleedPx;
  const lines = [
    // top-left
    `<line x1="${x0}" y1="${y0 - offset}" x2="${x0}" y2="${Math.max(0, y0 - offset - len)}" ${stroke}/>`,
    `<line x1="${x0 - offset}" y1="${y0}" x2="${Math.max(0, x0 - offset - len)}" y2="${y0}" ${stroke}/>`,
    // top-right
    `<line x1="${x1}" y1="${y0 - offset}" x2="${x1}" y2="${Math.max(0, y0 - offset - len)}" ${stroke}/>`,
    `<line x1="${x1 + offset}" y1="${y0}" x2="${Math.min(width, x1 + offset + len)}" y2="${y0}" ${stroke}/>`,
    // bottom-left
    `<line x1="${x0}" y1="${y1 + offset}" x2="${x0}" y2="${Math.min(height, y1 + offset + len)}" ${stroke}/>`,
    `<line x1="${x0 - offset}" y1="${y1}" x2="${Math.max(0, x0 - offset - len)}" y2="${y1}" ${stroke}/>`,
    // bottom-right
    `<line x1="${x1}" y1="${y1 + offset}" x2="${x1}" y2="${Math.min(height, y1 + offset + len)}" ${stroke}/>`,
    `<line x1="${x1 + offset}" y1="${y1}" x2="${Math.min(width, x1 + offset + len)}" y2="${y1}" ${stroke}/>`,
  ];
  return `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">${lines.join("")}</svg>`;
}

/** Wrap a raster page in a single-page PDF at its true physical size. Sharp has
 *  no PDF writer; pdf-lib is already a dependency (PI documents use it). */
async function wrapInPdf(png: Buffer, widthPx: number, heightPx: number, dpi: number): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const image = await pdf.embedPng(png);
  // PDF user space is 1/72 inch, so pixels / dpi * 72 preserves physical size.
  const toPt = (px: number) => (px / dpi) * 72;
  const page = pdf.addPage([toPt(widthPx), toPt(heightPx)]);
  page.drawImage(image, { x: 0, y: 0, width: toPt(widthPx), height: toPt(heightPx) });
  return Buffer.from(await pdf.save());
}

/**
 * Press-ready export: canvas extended by the bleed, optional crop marks in the
 * bleed margin, a target DPI stamped into the output metadata, and TIFF / PNG /
 * PDF output.
 *
 * CMYK: `toColourspace("cmyk")` on its own is a no-op for TIFF output in this
 * libvips build — it writes 3-channel sRGB back out, which is why the previous
 * version of this function reported "srgb" after asking for CMYK. Attaching the
 * bundled CMYK ICC profile (`withMetadata({ icc: "cmyk" })`) is what actually
 * drives the separation: the output is then a genuine 4-channel CMYK TIFF with
 * the profile embedded (which a printer needs anyway). The profile is ~940 KB,
 * so a CMYK TIFF is much larger than its sRGB equivalent — that is expected.
 * PNG and PDF have no CMYK representation here, so those formats stay sRGB and
 * say so in `note` rather than claiming a conversion that did not happen.
 */
export async function exportPrintReady(
  db: Db,
  tenantId: number,
  assetId: number,
  options: PrintReadyOptions = {},
): Promise<PrintReadyResult> {
  const asset = await db.get<{
    id: number; file_name: string; file_path: string; storage_provider: string | null;
  }>(
    "SELECT id, file_name, file_path, storage_provider FROM assets WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL",
    [assetId, tenantId],
  );
  if (!asset) throw new Error("not_found");

  const ext = extFromName(asset.file_name);
  if (!isImageExt(ext) || NO_RENDITION_EXTS.has(ext)) {
    throw new Error("unsupported_source_format");
  }

  // A print-ready export is the clean, unwatermarked original at press
  // resolution — the single highest-fidelity way an asset can leave the system.
  // It goes through exactly the same gate as a download (which is what exportZip
  // does), so expired / withdrawn / licence-lapsed / consent-withdrawn assets
  // are refused. A draft has no compliant press representation at all: the
  // watermarked rendition is a 1200px JPEG, not something a printer can use, so
  // the honest answer is to refuse rather than quietly ship the clean file.
  const decision = await checkDownloadPermission(db, tenantId, assetId);
  if (!decision.allowed) throw new Error(decision.reason);
  if (decision.watermarked) throw new Error("draft_not_printable");

  const tdb = getTenantDb(db, tenantId);
  const driver = await getDriverForAsset(tenantId, tdb, asset.storage_provider);
  const localised = await fetchToLocal(driver, asset.file_path);

  try {
    const dpi = options.dpi ?? 300;
    const bleedMm = options.bleedMm ?? 3;
    const bleedPx = Math.max(0, Math.round((bleedMm / MM_PER_INCH) * dpi));
    const wantCmyk = options.colorMode !== "rgb";
    const format: PrintOutputFormat = options.format ?? "tiff";
    const notes: string[] = [];

    const base = sharp(localised.absPath).withMetadata({ density: dpi });
    const extended = base.extend({
      top: bleedPx, bottom: bleedPx, left: bleedPx, right: bleedPx,
      background: { r: 255, g: 255, b: 255, alpha: 1 },
    });

    let { data, info } = await extended.png().toBuffer({ resolveWithObject: true });

    const cropMarks = options.includeCropMarks !== false && bleedPx > 0;
    if (cropMarks) {
      const overlay = await sharp(Buffer.from(cropMarkSvg(info.width, info.height, bleedPx)))
        .resize(info.width, info.height, { fit: "fill" })
        .png()
        .toBuffer();
      const marked = await sharp(data)
        .composite([{ input: overlay }])
        .png()
        .toBuffer({ resolveWithObject: true });
      data = marked.data;
      info = marked.info;
    }

    // Press output is opaque by definition — the canvas was extended with solid
    // white and the crop-mark composite is the only thing that introduces an
    // alpha channel. Flattening it away keeps a CMYK TIFF at exactly four
    // channels instead of CMYK+alpha, which is what a printer expects. (It is a
    // no-op when there is no alpha to begin with.)
    const opaque = () =>
      sharp(data)
        .flatten({ background: { r: 255, g: 255, b: 255 } })
        .withMetadata({ density: dpi });

    let buffer: Buffer;
    let mimeType: string;
    let extension: string;

    if (format === "pdf") {
      const png = await opaque().png().toBuffer();
      buffer = await wrapInPdf(png, info.width, info.height, dpi);
      mimeType = "application/pdf";
      extension = "pdf";
      if (wantCmyk) notes.push("PDF output embeds an sRGB raster; CMYK separation was not applied.");
    } else if (format === "png") {
      buffer = await opaque().png().toBuffer();
      mimeType = "image/png";
      extension = "png";
      if (wantCmyk) notes.push("PNG has no CMYK representation; exported as sRGB.");
    } else {
      extension = "tiff";
      mimeType = "image/tiff";
      if (wantCmyk) {
        try {
          buffer = await sharp(data)
            .flatten({ background: { r: 255, g: 255, b: 255 } })
            .withMetadata({ density: dpi, icc: "cmyk" })
            .toColourspace("cmyk")
            .tiff({ compression: "lzw" })
            .toBuffer();
        } catch (err) {
          logger.info(
            { err: (err as Error).message },
            "dam: CMYK TIFF failed in this libvips build — exporting sRGB",
          );
          notes.push("CMYK conversion is unavailable in this build; exported as sRGB.");
          buffer = await opaque().tiff({ compression: "lzw" }).toBuffer();
        }
      } else {
        buffer = await opaque().tiff({ compression: "lzw" }).toBuffer();
      }
    }

    // Report what the bytes ARE, not what was asked for. PDF carries no Sharp-
    // readable colour space, so it is named directly.
    let colorSpace = "srgb";
    if (format === "pdf") {
      colorSpace = "srgb";
    } else {
      try {
        colorSpace = (await sharp(buffer).metadata()).space ?? "srgb";
      } catch {
        colorSpace = "unknown";
      }
    }
    if (wantCmyk && colorSpace !== "cmyk" && notes.length === 0) {
      notes.push(`CMYK was requested but the output reads back as ${colorSpace}.`);
    }

    const baseName = asset.file_name.replace(/\.[^.]+$/, "");
    return {
      buffer,
      fileName: `${baseName}_print_${dpi}dpi.${extension}`,
      mimeType,
      widthPx: info.width,
      heightPx: info.height,
      bleedPx,
      colorSpace,
      cropMarks,
      note: notes.length > 0 ? notes.join(" ") : undefined,
    };
  } finally {
    localised.cleanup();
  }
}

// ---------------------------------------------------------------------------
// ZIP export
// ---------------------------------------------------------------------------

// Formula-neutralised + RFC 4180 quoted (lib/csvSafe.ts).
const csvEscape = (value: unknown): string => csvCell(value);

export interface ZipExportResult {
  buffer: Buffer;
  fileName: string;
  included: number;
  skipped: Array<{ asset_id: number; reason: string }>;
}

export interface ZipExportOptions {
  includeMetadata?: boolean;
  /** Ship this named rendition instead of the original. */
  renditionCode?: string | null;
  /** Ship the original AND every rendition, in a per-asset subfolder. */
  includeAllRenditions?: boolean;
  /** Extra archive entries, e.g. the DSAR subject record. */
  extraFiles?: Array<{ name: string; content: string | Buffer }>;
  /** Called after each asset is considered, for export_jobs.processed_items. */
  onProgress?: (processed: number) => void | Promise<void>;
}

/**
 * Bundle assets (originals, one named rendition, or originals plus every
 * rendition) with a metadata.csv into a single ZIP. Every asset goes through the
 * same rights gate as a direct download, so a bulk export can never become a
 * way around a restriction — including `includeAllRenditions`, which is ignored
 * for a draft because a draft may only ever leave watermarked.
 * A missing file is logged and skipped; it never fails the whole archive.
 */
export async function exportZip(
  db: Db,
  tenantId: number,
  assetIds: number[],
  options: ZipExportOptions = {},
): Promise<ZipExportResult> {
  const tdb = getTenantDb(db, tenantId);
  const skipped: Array<{ asset_id: number; reason: string }> = [];
  const metadata: string[][] = [[
    "asset_id", "file_name", "asset_type", "asset_status", "format", "file_size",
    "width_px", "height_px", "brand_id", "expiry_date", "tags", "description",
  ]];

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sciagen-dam-zip-"));
  const zipPath = path.join(tmpDir, "export.zip");
  const output = fs.createWriteStream(zipPath);
  const archive = new ZipArchive({ zlib: { level: 9 } });
  const finished = new Promise<void>((resolve, reject) => {
    output.on("close", () => resolve());
    // Both sides can fail independently: archiver on a bad entry, the write
    // stream on ENOSPC/EACCES. A write-stream 'error' with no listener is
    // thrown by the stream machinery rather than surfaced here.
    output.on("error", reject);
    archive.on("error", reject);
  });
  // `finished` may reject before anything awaits it (an archiver error during
  // an append, say). Without this no-op handler that is an unhandled rejection,
  // which terminates the process on modern Node. The real error still reaches
  // the caller through the awaits below.
  finished.catch(() => undefined);
  archive.pipe(output);

  let included = 0;
  let processed = 0;
  const usedNames = new Set<string>();

  try {
    for (const assetId of assetIds) {
      const asset = await db.get<{
        id: number; file_name: string; file_path: string; storage_provider: string | null;
        asset_type: string | null; asset_status: string | null; file_size: number;
        width_px: number | null; height_px: number | null; brand_id: number | null;
        expiry_date: string | null; tags: unknown; description: string | null;
      }>(
        `SELECT id, file_name, file_path, storage_provider, asset_type, asset_status, file_size,
                width_px, height_px, brand_id, expiry_date::text AS expiry_date, tags, description
           FROM assets WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL`,
        [assetId, tenantId],
      );
      processed += 1;
      if (!asset) {
        skipped.push({ asset_id: assetId, reason: "not_found" });
        await options.onProgress?.(processed);
        continue;
      }

      const decision = await checkDownloadPermission(db, tenantId, assetId);
      if (!decision.allowed) {
        skipped.push({ asset_id: assetId, reason: decision.reason });
        await options.onProgress?.(processed);
        continue;
      }

      // Drafts only ever leave watermarked, bulk export included — which also
      // rules out shipping their originals or their other renditions.
      const code = decision.watermarked ? "draft_watermark" : options.renditionCode ?? null;
      const allRenditions = options.includeAllRenditions === true && !decision.watermarked;

      let relPath = asset.file_path;
      let entryName = asset.file_name;
      let provider = asset.storage_provider;
      if (code) {
        const rendition = await getRendition(db, tenantId, assetId, code);
        if (!rendition) {
          skipped.push({ asset_id: assetId, reason: "rendition_missing" });
          await options.onProgress?.(processed);
          continue;
        }
        relPath = rendition.file_path;
        entryName = rendition.file_name;
        provider = rendition.storage_provider;
      }

      let bytes: Buffer;
      try {
        const driver = await getDriverForAsset(tenantId, tdb, provider);
        bytes = await driver.read(relPath);
      } catch {
        skipped.push({ asset_id: assetId, reason: "file_missing" });
        await options.onProgress?.(processed);
        continue;
      }

      // Two assets can legitimately share a file name; disambiguate by id.
      let name = entryName;
      if (usedNames.has(name)) name = `${assetId}_${entryName}`;
      usedNames.add(name);

      archive.append(bytes, { name: `assets/${name}` });
      included++;

      if (allRenditions) {
        const folder = `renditions/${assetId}_${asset.file_name.replace(/\.[^.]+$/, "")}`;
        for (const rendition of await listRenditions(db, tenantId, assetId)) {
          try {
            const rDriver = await getDriverForAsset(tenantId, tdb, rendition.storage_provider);
            archive.append(await rDriver.read(rendition.file_path), {
              name: `${folder}/${rendition.file_name}`,
            });
          } catch (err) {
            // One unreadable rendition must not cost us the whole asset.
            logger.info(
              { assetId, renditionId: rendition.id, err: (err as Error).message },
              "dam: rendition skipped in ZIP export",
            );
          }
        }
      }

      metadata.push([
        String(asset.id), asset.file_name, asset.asset_type ?? "", asset.asset_status ?? "",
        extFromName(asset.file_name), String(asset.file_size),
        asset.width_px == null ? "" : String(asset.width_px),
        asset.height_px == null ? "" : String(asset.height_px),
        asset.brand_id == null ? "" : String(asset.brand_id),
        asset.expiry_date ?? "",
        Array.isArray(asset.tags) ? asset.tags.join("; ") : "",
        asset.description ?? "",
      ]);
      await options.onProgress?.(processed);
    }

    if (options.includeMetadata !== false) {
      archive.append(metadata.map((row) => row.map(csvEscape).join(",")).join("\n"), {
        name: "metadata.csv",
      });
    }
    for (const extra of options.extraFiles ?? []) {
      archive.append(extra.content, { name: extra.name });
    }

    // finalize() can reject on its own, which would skip `await finished`; the
    // no-op handler above keeps that from becoming an unhandled rejection, and
    // the finally below still removes the scratch directory either way.
    await archive.finalize();
    await finished;
    const buffer = fs.readFileSync(zipPath);

    return {
      buffer,
      fileName: `dam-export-${new Date().toISOString().slice(0, 10)}.zip`,
      included,
      skipped,
    };
  } finally {
    // A half-written archive in os.tmpdir() would otherwise survive every
    // failure path between mkdtempSync and here.
    archive.destroy();
    output.destroy();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// Job tracking
//
// The two functions above stay synchronous building blocks (the DSAR bundle in
// privacy.ts still uses exportZip directly). Everything a user triggers from the
// UI goes through an export_jobs row instead, so a long export can be polled
// rather than holding a request open.
// ---------------------------------------------------------------------------

export type ExportJobStatus = "pending" | "processing" | "complete" | "failed";
/** `document_zip` is the documents-module bulk export; it reuses this table and
 *  this runner rather than standing up a parallel job mechanism. Its bundling
 *  lives in services/documentExport.ts. */
export type ExportType = "zip" | "print_ready" | "document_zip";

export interface ExportJobRow {
  id: number;
  tenant_id: number;
  export_type: ExportType;
  status: ExportJobStatus;
  parameters: Record<string, unknown>;
  total_items: number;
  processed_items: number;
  output_file_path: string | null;
  output_file_name: string | null;
  output_file_size: number | null;
  storage_provider: string;
  mime_type: string | null;
  note: string | null;
  error_message: string | null;
  requested_by: number;
  created_at: string;
  completed_at: string | null;
  expires_at: string | null;
}

export async function createExportJob(
  db: Db,
  tenantId: number,
  input: {
    exportType: ExportType;
    parameters: Record<string, unknown>;
    totalItems: number;
    requestedBy: number;
    ttlHours?: number;
  },
): Promise<number> {
  if (isShuttingDown()) throw new ServerShuttingDownError();
  const ttl = input.ttlHours ?? EXPORT_TTL_HOURS;
  const res = await db.run(
    `INSERT INTO export_jobs
       (tenant_id, export_type, status, parameters, total_items, processed_items,
        requested_by, expires_at)
     VALUES (?, ?, 'pending', ?::jsonb, ?, 0, ?, NOW() + (?::int * INTERVAL '1 hour'))`,
    [tenantId, input.exportType, JSON.stringify(input.parameters), input.totalItems, input.requestedBy, ttl],
  );
  return Number(res.lastInsertRowid);
}

export async function getExportJob(
  db: Db,
  tenantId: number,
  jobId: number,
): Promise<ExportJobRow | undefined> {
  return db.get<ExportJobRow>(
    "SELECT * FROM export_jobs WHERE id = ? AND tenant_id = ?",
    [jobId, tenantId],
  );
}

export async function listExportJobs(
  db: Db,
  tenantId: number,
  userId: number,
  filters: { exportType?: string; status?: string; limit?: number } = {},
): Promise<ExportJobRow[]> {
  const params: unknown[] = [tenantId, userId];
  let sql = "SELECT * FROM export_jobs WHERE tenant_id = ? AND requested_by = ?";
  if (filters.exportType) { sql += " AND export_type = ?"; params.push(filters.exportType); }
  if (filters.status) { sql += " AND status = ?"; params.push(filters.status); }
  sql += " ORDER BY created_at DESC, id DESC LIMIT ?";
  params.push(Math.min(Math.max(filters.limit ?? 25, 1), 100));
  return db.all<ExportJobRow>(sql, params);
}

/** True when this user may download other users' exports. */
export async function isExportAdmin(db: Db, tenantId: number, userId: number): Promise<boolean> {
  // One placeholder per slug rather than `= ANY(?::text[])`: the array form
  // relies on node-pg's array serialisation lining up with the cast, and an
  // IN-list built from a fixed constant has no such coupling.
  const slugPlaceholders = EXPORT_ADMIN_ROLE_SLUGS.map(() => "?").join(", ");
  const row = await db.get<{ n: number }>(
    `SELECT COUNT(*)::int AS n
       FROM user_roles ur
       JOIN roles r ON r.id = ur.role_id
      WHERE ur.tenant_id = ? AND ur.user_id = ? AND r.slug IN (${slugPlaceholders})`,
    [tenantId, userId, ...EXPORT_ADMIN_ROLE_SLUGS],
  );
  return (row?.n ?? 0) > 0;
}

async function failJob(db: Db, tenantId: number, jobId: number, message: string): Promise<void> {
  await db.run(
    `UPDATE export_jobs
        SET status = 'failed', error_message = ?, completed_at = NOW()
      WHERE id = ? AND tenant_id = ?`,
    [message.slice(0, 2000), jobId, tenantId],
  );
}

/**
 * Note where the output is about to be written BEFORE writing it, so a write a
 * restart cuts short leaves a path behind that boot recovery (and the expiry
 * sweep) can delete. The download endpoints serve only `complete` jobs, so a
 * path on an unfinished job is never handed out.
 */
async function recordOutputPath(
  db: Db, tenantId: number, jobId: number, relPath: string, provider: string,
): Promise<void> {
  await db.run(
    "UPDATE export_jobs SET output_file_path = ?, storage_provider = ? WHERE id = ? AND tenant_id = ?",
    [relPath, provider, jobId, tenantId],
  );
}

/** Persist the generated bytes through the storage abstraction and close the
 *  job out as complete. */
async function completeJob(
  db: Db,
  tenantId: number,
  jobId: number,
  driver: StorageDriver,
  fileName: string,
  buffer: Buffer,
  mimeType: string,
  note: string | null,
): Promise<void> {
  const relPath = exportRelativePath(tenantId, `${jobId}_${fileName}`);
  await recordOutputPath(db, tenantId, jobId, relPath, driver.provider);
  await driver.write(relPath, buffer);
  await db.run(
    `UPDATE export_jobs
        SET status = 'complete', output_file_path = ?, output_file_name = ?,
            output_file_size = ?, storage_provider = ?, mime_type = ?, note = ?,
            completed_at = NOW()
      WHERE id = ? AND tenant_id = ?`,
    [relPath, fileName, buffer.length, driver.provider, mimeType, note, jobId, tenantId],
  );
}

/**
 * completeJob for an output that already lives in a local file (the streamed
 * documents export). The file is handed to the storage driver as a file —
 * copied on local disk, streamed to S3 — never read into memory.
 */
async function completeJobFromFile(
  db: Db,
  tenantId: number,
  jobId: number,
  driver: StorageDriver,
  fileName: string,
  absPath: string,
  size: number,
  mimeType: string,
  note: string | null,
): Promise<void> {
  const relPath = exportRelativePath(tenantId, `${jobId}_${fileName}`);
  await recordOutputPath(db, tenantId, jobId, relPath, driver.provider);
  if (driver.writeFromFile) {
    await driver.writeFromFile(relPath, absPath);
  } else {
    // A driver without file support: fall back to its buffer API (still one
    // file, never the whole export pipeline).
    await driver.write(relPath, await fs.promises.readFile(absPath));
  }
  await db.run(
    `UPDATE export_jobs
        SET status = 'complete', output_file_path = ?, output_file_name = ?,
            output_file_size = ?, storage_provider = ?, mime_type = ?, note = ?,
            completed_at = NOW()
      WHERE id = ? AND tenant_id = ?`,
    [relPath, fileName, size, driver.provider, mimeType, note, jobId, tenantId],
  );
}

/** Run a queued ZIP job to completion. Never throws: a failure is recorded on
 *  the row so the poller sees it. */
export async function runZipExportJob(db: Db, tenantId: number, jobId: number): Promise<void> {
  const job = await getExportJob(db, tenantId, jobId);
  if (!job || job.export_type !== "zip") return;
  await db.run("UPDATE export_jobs SET status = 'processing' WHERE id = ? AND tenant_id = ?", [
    jobId, tenantId,
  ]);

  try {
    const params = job.parameters ?? {};
    const assetIds = Array.isArray(params.asset_ids) ? (params.asset_ids as number[]) : [];
    const tdb = getTenantDb(db, tenantId);
    const driver = await getStorageDriver(tenantId, tdb);

    const result = await exportZip(db, tenantId, assetIds, {
      includeMetadata: params.include_metadata !== false,
      renditionCode: typeof params.rendition_code === "string" ? params.rendition_code : null,
      includeAllRenditions: params.include_all_renditions === true,
      onProgress: async (processed) => {
        await db.run("UPDATE export_jobs SET processed_items = ? WHERE id = ? AND tenant_id = ?", [
          processed, jobId, tenantId,
        ]);
      },
    });

    const note = result.skipped.length > 0
      ? `${result.skipped.length} of ${assetIds.length} asset(s) were skipped: ` +
        result.skipped.map((s) => `#${s.asset_id} (${s.reason})`).join(", ")
      : null;
    await completeJob(
      db, tenantId, jobId, driver, result.fileName, result.buffer, "application/zip",
      note ? note.slice(0, 2000) : null,
    );
  } catch (err) {
    logger.error({ jobId, err: (err as Error).message }, "dam: ZIP export job failed");
    await failJob(db, tenantId, jobId, (err as Error).message);
  }
}

/** Run a queued print-ready job to completion. Never throws. */
export async function runPrintReadyExportJob(
  db: Db,
  tenantId: number,
  jobId: number,
): Promise<void> {
  const job = await getExportJob(db, tenantId, jobId);
  if (!job || job.export_type !== "print_ready") return;
  await db.run("UPDATE export_jobs SET status = 'processing' WHERE id = ? AND tenant_id = ?", [
    jobId, tenantId,
  ]);

  try {
    const params = job.parameters ?? {};
    const assetId = Number(params.asset_id);
    const tdb = getTenantDb(db, tenantId);
    const driver = await getStorageDriver(tenantId, tdb);

    const result = await exportPrintReady(db, tenantId, assetId, {
      bleedMm: typeof params.bleed_mm === "number" ? params.bleed_mm : 3,
      includeCropMarks: params.include_crop_marks !== false,
      colorMode: params.color_mode === "rgb" ? "rgb" : "cmyk",
      dpi: typeof params.target_dpi === "number" && params.target_dpi > 0 ? params.target_dpi : 300,
      format: params.output_format === "png" || params.output_format === "pdf"
        ? params.output_format
        : "tiff",
    });

    await db.run("UPDATE export_jobs SET processed_items = 1 WHERE id = ? AND tenant_id = ?", [
      jobId, tenantId,
    ]);
    const note = [
      `${result.widthPx}x${result.heightPx}px, ${result.bleedPx}px bleed, ${result.colorSpace}`,
      result.note,
    ].filter(Boolean).join(" · ");
    await completeJob(
      db, tenantId, jobId, driver, result.fileName, result.buffer, result.mimeType, note,
    );
  } catch (err) {
    logger.error({ jobId, err: (err as Error).message }, "dam: print-ready export job failed");
    await failJob(db, tenantId, jobId, (err as Error).message);
  }
}

/** Run a queued documents bulk-export job to completion. Never throws. */
export async function runDocumentZipExportJob(
  db: Db,
  tenantId: number,
  jobId: number,
): Promise<void> {
  const job = await getExportJob(db, tenantId, jobId);
  if (!job || job.export_type !== "document_zip") return;
  await db.run("UPDATE export_jobs SET status = 'processing' WHERE id = ? AND tenant_id = ?", [
    jobId, tenantId,
  ]);

  // The ZIP is built in a per-job scratch directory with a predictable name,
  // so boot recovery can remove it if a restart interrupts the build.
  const scratchDir = exportScratchDir(tenantId, jobId);
  try {
    await fs.promises.mkdir(scratchDir, { recursive: true, mode: 0o700 });
    const params = job.parameters ?? {};
    const documentIds = Array.isArray(params.document_ids) ? (params.document_ids as number[]) : [];
    const tdb = getTenantDb(db, tenantId);
    const driver = await getStorageDriver(tenantId, tdb);

    const artifacts = params.artifacts && typeof params.artifacts === "object"
      ? params.artifacts as Record<string, unknown>
      : null;
    const result = await buildDocumentZip(db, tenantId, documentIds, {
      includeAssets: params.include_assets !== false,
      includeMetadataCsv: params.include_metadata_csv !== false,
      rendition: params.rendition === "source" ? "source" : "viewable",
      ...(artifacts ? {
        artifacts: {
          viewable: artifacts.viewable === true,
          source: artifacts.source === true,
          metadataCsv: artifacts.metadata_csv === true,
          auditCsv: artifacts.audit_csv === true,
          auditPdf: artifacts.audit_pdf === true,
          auditCombined: artifacts.audit_combined === true,
        },
      } : {}),
      versions: params.versions === "all" ? "all" : "latest",
      naming: typeof params.naming === "string" ? params.naming as "document_number" : "document_number",
      binderId: Number.isInteger(params.binder_id) ? Number(params.binder_id) : null,
      mirrorFolders: params.mirror_folders !== false,
      binderVersions: typeof params.binder_versions === "string"
        ? params.binder_versions as "follow_binding" | "all_major" | "all_major_minor"
        : undefined,
      requestedBy: job.requested_by,
      outputPath: path.join(scratchDir, "export.zip"),
      onProgress: async (processed) => {
        await db.run("UPDATE export_jobs SET processed_items = ? WHERE id = ? AND tenant_id = ?", [
          processed, jobId, tenantId,
        ]);
      },
    });

    const note = result.skipped.length > 0
      ? `${result.skipped.length} item(s) were skipped: `
        + result.skipped.map((s) => `#${s.document_id} (${s.artifact ? `${s.artifact}: ` : ""}${s.reason})`).join(", ")
      : null;
    try {
      await completeJobFromFile(
        db, tenantId, jobId, driver, result.fileName, result.zipPath, result.size, "application/zip",
        note ? note.slice(0, 2000) : null,
      );
    } finally {
      result.cleanup();
    }
    await notifyExportJobFinished(db, {
      id: jobId, tenant_id: tenantId, requested_by: job.requested_by, status: "complete",
      total_items: documentIds.length, error_message: null, skipped: result.skipped,
    }).catch((e) => logger.error({ jobId, err: (e as Error).message }, "documents: export notification failed"));
  } catch (err) {
    logger.error({ jobId, err: (err as Error).message }, "documents: bulk ZIP export job failed");
    await failJob(db, tenantId, jobId, (err as Error).message);
    await notifyExportJobFinished(db, {
      id: jobId, tenant_id: tenantId, requested_by: job.requested_by, status: "failed",
      total_items: job.total_items, error_message: (err as Error).message,
    }).catch((e) => logger.error({ jobId, err: (e as Error).message }, "documents: export notification failed"));
  } finally {
    await removeJobTempDir(scratchDir);
  }
}

/** Scratch directory of one documents export (under the bulk-job temp root,
 *  so removeJobTempDir's containment check applies). */
export function exportScratchDir(tenantId: number, jobId: number): string {
  return path.join(BULK_JOB_TEMP_ROOT, `export-${tenantId}-${jobId}`);
}

// ---------------------------------------------------------------------------
// Export queue (tracker M8)
//
// Exports run in-process, at most MAX_CONCURRENT_EXPORTS at once; the rest
// wait in an in-memory FIFO with status `pending`. During shutdown nothing new
// is started. A restart loses the queue, so recoverInterruptedExportJobs()
// closes out every pending/processing row at boot.
// ---------------------------------------------------------------------------

function envPositiveInt(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** Exports running at once (EXPORT_MAX_CONCURRENT overrides). Each one holds a
 *  ZIP build — memory for DAM exports, disk for documents exports. */
export const MAX_CONCURRENT_EXPORTS = envPositiveInt("EXPORT_MAX_CONCURRENT", 2);

type ExportRunner = (db: Db, tenantId: number, jobId: number) => Promise<void>;

const EXPORT_RUNNERS: Record<ExportType, ExportRunner> = {
  zip: runZipExportJob,
  print_ready: runPrintReadyExportJob,
  document_zip: runDocumentZipExportJob,
};

/** Test seam: replace the runner for one export type; returns the previous one. */
export function setExportRunner(type: ExportType, runner: ExportRunner): ExportRunner {
  const prev = EXPORT_RUNNERS[type];
  EXPORT_RUNNERS[type] = runner;
  return prev;
}

const exportQueue: Array<{ db: Db; tenantId: number; jobId: number; type: ExportType }> = [];
let exportsRunning = 0;
let exportIdleWaiters: Array<() => void> = [];

function exportsIdle(): boolean {
  return exportsRunning === 0 && (exportQueue.length === 0 || isShuttingDown());
}

function pumpExports(): void {
  while (!isShuttingDown() && exportsRunning < MAX_CONCURRENT_EXPORTS && exportQueue.length > 0) {
    const next = exportQueue.shift()!;
    exportsRunning += 1;
    void EXPORT_RUNNERS[next.type](next.db, next.tenantId, next.jobId)
      // The runners record their own failures; this only catches a failure
      // to record one.
      .catch((err) => logger.error({ jobId: next.jobId, err: (err as Error).message }, "dam: export job runner threw"))
      .finally(() => {
        exportsRunning -= 1;
        pumpExports();
        if (exportsIdle()) {
          const waiters = exportIdleWaiters;
          exportIdleWaiters = [];
          for (const w of waiters) w();
        }
      });
  }
}

/** Fire-and-forget kick-off: queue a recorded export to run in this process.
 *  The HTTP handler returns the job id immediately and the client polls. */
export function startExportJob(db: Db, tenantId: number, jobId: number, type: ExportType): void {
  exportQueue.push({ db, tenantId, jobId, type });
  pumpExports();
}

/** Exports currently running / waiting for a slot (tests, logging). */
export function exportQueueStats(): { running: number; queued: number } {
  return { running: exportsRunning, queued: exportQueue.length };
}

/** Resolves once no export is running or queued (tests, graceful shutdown).
 *  During shutdown, queued exports do not count — they will not be started. */
export function waitForExportsIdle(): Promise<void> {
  if (exportsIdle()) return Promise.resolve();
  return new Promise((resolve) => { exportIdleWaiters.push(resolve); });
}

export const EXPORT_INTERRUPTED_MESSAGE = "Interrupted by a server restart — please run the export again.";

/**
 * Boot recovery: every export a previous process left `pending` (queued) or
 * `processing` cannot still be running in this single-process app, so it is
 * marked failed, any partial output it owns is deleted, and the requester is
 * told. Queued exports are failed rather than restarted — the queue that held
 * them is gone and re-running work a user may have given up on is surprising.
 * Called once at boot, before the server accepts requests.
 */
export async function recoverInterruptedExportJobs(db: Db): Promise<number> {
  const orphans = await db.all<{
    id: number; tenant_id: number; export_type: ExportType; requested_by: number;
    total_items: number; output_file_path: string | null; storage_provider: string | null;
  }>(
    `WITH orphan AS (
       SELECT id, output_file_path FROM export_jobs
        WHERE status IN ('pending', 'processing')
        FOR UPDATE
     )
     UPDATE export_jobs e
        SET status = 'failed', error_message = ?, completed_at = NOW(),
            output_file_path = NULL, output_file_name = NULL, output_file_size = NULL
       FROM orphan
      WHERE e.id = orphan.id
      RETURNING e.id, e.tenant_id, e.export_type, e.requested_by, e.total_items,
                orphan.output_file_path, e.storage_provider`,
    [EXPORT_INTERRUPTED_MESSAGE],
  );
  for (const job of orphans) {
    await removeJobTempDir(exportScratchDir(job.tenant_id, job.id));
    if (job.output_file_path) {
      try {
        const tdb = getTenantDb(db, job.tenant_id);
        const driver = await getDriverForAsset(job.tenant_id, tdb, job.storage_provider ?? "local");
        await driver.delete(job.output_file_path);
      } catch (err) {
        logger.warn({ jobId: job.id, err: (err as Error).message }, "dam: interrupted export's partial file delete failed");
      }
    }
    try {
      if (job.export_type === "document_zip") {
        // The documents export's own notifier (in-app + email, linking to
        // its status page).
        await notifyExportJobFinished(db, {
          id: job.id, tenant_id: job.tenant_id, requested_by: job.requested_by, status: "failed",
          total_items: job.total_items, error_message: EXPORT_INTERRUPTED_MESSAGE,
        });
      } else {
        // DAM exports have no status page the notification could link to.
        await createNotification(
          getTenantDb(db, job.tenant_id), job.requested_by, "bulk_jobs",
          `Export failed: ${EXPORT_INTERRUPTED_MESSAGE}`, null, null,
        );
      }
    } catch (err) {
      logger.error({ jobId: job.id, err: (err as Error).message }, "dam: interrupted export notification failed");
    }
  }
  if (orphans.length > 0) logger.warn({ count: orphans.length }, "dam: interrupted exports marked failed at startup");
  return orphans.length;
}

/**
 * Open an export's output as a stream for the download endpoint — the file is
 * never read whole into memory. `size` is the stored size for Content-Length.
 */
export async function openExportOutputStream(
  db: Db,
  tenantId: number,
  job: ExportJobRow,
): Promise<{ stream: NodeJS.ReadableStream; size: number | null }> {
  if (!job.output_file_path) throw new Error("output_missing");
  const tdb = getTenantDb(db, tenantId);
  const driver = await getDriverForAsset(tenantId, tdb, job.storage_provider);
  if (driver.readStream) {
    return { stream: await driver.readStream(job.output_file_path), size: job.output_file_size ?? null };
  }
  const buf = await driver.read(job.output_file_path);
  const { Readable } = await import("node:stream");
  return { stream: Readable.from(buf), size: buf.length };
}

/** Read an export's bytes back for the download endpoint. */
export async function readExportOutput(
  db: Db,
  tenantId: number,
  job: ExportJobRow,
): Promise<Buffer> {
  if (!job.output_file_path) throw new Error("output_missing");
  const tdb = getTenantDb(db, tenantId);
  const driver = await getDriverForAsset(tenantId, tdb, job.storage_provider);
  return driver.read(job.output_file_path);
}

export interface ExportCleanupSummary {
  jobsDeleted: number;
  filesDeleted: number;
}

/**
 * Daily sweep: drop expired export rows and the files they point at. Wired into
 * the same 24h interval in index.ts that runs runDamExpiryChecks.
 */
export async function cleanupExpiredExportJobs(db: Db): Promise<ExportCleanupSummary> {
  const expired = await db.all<{
    id: number; tenant_id: number; output_file_path: string | null; storage_provider: string;
  }>(
    `SELECT id, tenant_id, output_file_path, storage_provider
       FROM export_jobs
      WHERE expires_at IS NOT NULL AND expires_at < NOW()`,
  );
  const summary: ExportCleanupSummary = { jobsDeleted: 0, filesDeleted: 0 };
  for (const job of expired) {
    if (job.output_file_path) {
      try {
        const tdb = getTenantDb(db, job.tenant_id);
        const driver = await getDriverForAsset(job.tenant_id, tdb, job.storage_provider);
        await driver.delete(job.output_file_path);
        summary.filesDeleted += 1;
      } catch (err) {
        logger.warn(
          { jobId: job.id, err: (err as Error).message },
          "dam: expired export file delete failed",
        );
      }
    }
    await db.run("DELETE FROM export_jobs WHERE id = ? AND tenant_id = ?", [job.id, job.tenant_id]);
    summary.jobsDeleted += 1;
  }
  if (summary.jobsDeleted > 0) {
    logger.info(summary, "dam: expired exports cleaned up");
  }
  return summary;
}
