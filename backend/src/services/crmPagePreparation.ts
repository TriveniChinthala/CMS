import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { CrmPdfSplitMessage } from "./crm-pdf-split-worker.js";
import { logger } from "../lib/logger.js";
import {
  getDriverForAsset,
  getPublicS3ObjectUrl,
  type ObjectHeaders,
  type StorageDriver,
} from "./storageConfig.js";
import type { TenantDb } from "../db/pg/tenantDb.js";
import type { DistributionAsset } from "./distribution.js";

/**
 * Heap the splitting thread may use. This is not a limit on the PDF's size: a 64 MB PDF of images needs a few
 * hundred MB, while one made of very many small objects (links, drawing) can need several GB. A file that does not
 * fit stops only that thread, and the document is then sent whole with a warning instead of taking the server down.
 */
export const PDF_SPLIT_MEMORY_MB = Number(process.env.CRM_PDF_SPLIT_MEMORY_MB) > 0 ? Number(process.env.CRM_PDF_SPLIT_MEMORY_MB) : 3072;

export function pageStorageKey(documentId: number, assetId: number, slideNo: number): string {
  return `distribution/${documentId}/${assetId}/page-${String(slideNo).padStart(4, "0")}.pdf`;
}

const OPENABLE_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm",
  mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav",
};

/**
 * What S3 should tell a browser or mail app about a file served from its public address: its real type, and
 * "inline" with a readable file name (the document's own name, not page-0001.pdf) so it opens in the browser
 * instead of downloading, and two attachments never save under the same name. null for a type that has no
 * business opening inline.
 */
export function publicFileHeaders(fileName: string, displayName: string): ObjectHeaders | null {
  const ext = fileName.toLowerCase().split(".").pop() ?? "";
  const contentType = OPENABLE_TYPES[ext];
  if (!contentType) return null;
  const base = displayName.replace(/[\u0000-\u001f\u007f"\\/:*?<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) || "document";
  const name = base.toLowerCase().endsWith(`.${ext}`) ? base : `${base}.${ext}`;
  const ascii = name.replace(/[^\x20-\x7e]/g, "_");
  return { contentType, contentDisposition: `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}` };
}

/** The name a page of a document is saved under: the document's title, with the page number when there are several. */
export const pageDisplayName = (title: string, slideNo: number, pageCount: number) =>
  pageCount > 1 ? `${title} - Page ${slideNo}` : title;

/**
 * Make sure a file already in the store carries those headers; files uploaded before they were set are labelled
 * application/octet-stream and cannot be opened from a link. Returns true when it had to change them. Never throws:
 * distribution must not fail because a header could not be refreshed.
 */
export async function ensurePublicHeaders(driver: StorageDriver, relativePath: string, wanted: ObjectHeaders | null): Promise<boolean> {
  if (!wanted || !driver.getObjectHeaders || !driver.setObjectHeaders) return false;
  try {
    const have = await driver.getObjectHeaders(relativePath);
    if (!have) return false;
    if (have.contentType === wanted.contentType && have.contentDisposition === wanted.contentDisposition) return false;
    await driver.setObjectHeaders(relativePath, wanted);
    return true;
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err), relativePath }, "could not refresh the headers of a distributed file");
    return false;
  }
}

export function isPdfAsset(asset: DistributionAsset): boolean {
  if (asset.file_kind === "watermarked_pdf" || asset.file_kind === "converted_pdf") return true;
  if (asset.mime_type === "application/pdf") return true;
  return asset.file_name.toLowerCase().endsWith(".pdf");
}

const SPLIT_WORKER_BASENAME = "crm-pdf-split-worker";
const DEFAULT_SPLIT_MEMORY_MB = 3072;

let cachedSplitWorkerUrl: URL | null = null;

/** Locate the worker next to this module (source) or next to the bundle (dist). */
function resolveSplitWorkerUrl(): URL {
  if (cachedSplitWorkerUrl) return cachedSplitWorkerUrl;
  for (const ext of [".mjs", ".js", ".ts"]) {
    const candidate = new URL(`./${SPLIT_WORKER_BASENAME}${ext}`, import.meta.url);
    if (fs.existsSync(fileURLToPath(candidate))) {
      cachedSplitWorkerUrl = candidate;
      return candidate;
    }
  }
  throw new Error(
    `crm pdf split worker not found next to ${fileURLToPath(import.meta.url)} ` +
      `(expected ${SPLIT_WORKER_BASENAME}.mjs in dist/ or ${SPLIT_WORKER_BASENAME}.ts in src/)`,
  );
}

function defaultSplitMemoryMb(): number {
  const fromEnv = Number(process.env.CRM_PDF_SPLIT_MEMORY_MB);
  return fromEnv > 0 ? fromEnv : DEFAULT_SPLIT_MEMORY_MB;
}

export interface SplitPdfOptions {
  /** Heap limit for the split thread. Defaults to CRM_PDF_SPLIT_MEMORY_MB, else 3072. */
  memoryMb?: number;
}

/**
 * Split a PDF into one single-page PDF per page, in a worker thread. There is
 * no limit on the file size; the only limit is the thread's memory. Rejects
 * with `code === "ERR_WORKER_OUT_OF_MEMORY"` when the thread runs out of it.
 */
export function splitPdfToPageBuffers(pdfBytes: Buffer | Uint8Array, opts: SplitPdfOptions = {}): Promise<Buffer[]> {
  const memoryMb = opts.memoryMb && opts.memoryMb > 0 ? opts.memoryMb : defaultSplitMemoryMb();
  return new Promise<Buffer[]>((resolve, reject) => {
    let settled = false;
    let worker: Worker | undefined;

    const finish = (err: Error | null, pages?: Buffer[]) => {
      if (settled) return;
      settled = true;
      void worker?.terminate().catch(() => undefined);
      if (err) reject(err);
      else resolve(pages!);
    };

    try {
      worker = new Worker(resolveSplitWorkerUrl(), {
        resourceLimits: { maxOldGenerationSizeMb: memoryMb },
        stdout: false,
        stderr: false,
      });
    } catch (err) {
      reject(err as Error);
      return;
    }

    worker.once("message", (msg: CrmPdfSplitMessage) => {
      if (msg.ok) {
        finish(null, msg.pages.map((p) => Buffer.from(p.buffer, p.byteOffset, p.byteLength)));
      } else {
        finish(new Error(msg.error));
      }
    });
    worker.once("error", (err: Error) => finish(err));
    worker.once("exit", (code) => finish(new Error(`crm pdf split worker exited early (code ${code})`)));

    // Structured-clone copy (no transfer): the caller's Buffer may be a slice
    // of Node's shared pool, and transferring would detach unrelated buffers.
    worker.postMessage(pdfBytes);
  });
}

/** Notices for the sender when a PDF is sent whole because it could not be split. */
export const SPLIT_NOTICE_TOO_COMPLEX =
  "This PDF is too complex to split into pages on the server, so it was sent as one document, not one slide per page. Compress or simplify the file and send it again.";
export const SPLIT_NOTICE_NOT_SPLIT =
  "This PDF could not be split into pages, so it was sent as one document, not one slide per page. Check that the file opens and is not password-protected, then send it again.";

export function splitFailureNotice(err: unknown): string {
  return (err as { code?: string } | null)?.code === "ERR_WORKER_OUT_OF_MEMORY"
    ? SPLIT_NOTICE_TOO_COMPLEX
    : SPLIT_NOTICE_NOT_SPLIT;
}

/** Set on the error when the thread ran out of memory, so the caller can tell the sender why. */
export const PDF_SPLIT_OUT_OF_MEMORY = "ERR_WORKER_OUT_OF_MEMORY";

export interface PreparedPage {
  slideNo: number;
  slideName: string;
  assetUrl: string;
  assetFileType: string;
  relativePath: string;
}

/**
 * CMS Content Push needs one URL per page. Salesforce `Asset_URL__c` is 255
 * chars, so these are unsigned public S3 object URLs (not SigV4 signed URLs).
 * PDFs are split and stored under distribution/{doc}/{asset}/page-NNNN.pdf.
 */
export async function prepareCmsContentPushPages(opts: {
  tenantId: number;
  tdb: TenantDb;
  documentId: number;
  title: string;
  asset: DistributionAsset;
  assetFileType: string;
  /** Called with a sender-facing message when the PDF is sent whole instead of split. */
  onNotice?: (message: string) => void;
}): Promise<PreparedPage[]> {
  const driver = await getDriverForAsset(
    opts.tenantId,
    opts.tdb,
    opts.asset.storage_provider,
  );
  if (driver.provider !== "s3") throw new Error("ASSET_NOT_ON_S3");

  const title = opts.title.trim() || "Slide";
  const publicUrl = (relativePath: string) =>
    getPublicS3ObjectUrl(opts.tenantId, opts.tdb, "s3", relativePath);

  const fallback = async (): Promise<PreparedPage[]> => {
    await ensurePublicHeaders(driver, opts.asset.relative_path, publicFileHeaders(opts.asset.file_name, title));
    const assetUrl = await publicUrl(opts.asset.relative_path);
    return [{
      slideNo: 1,
      slideName: title,
      assetUrl,
      assetFileType: opts.assetFileType,
      relativePath: opts.asset.relative_path,
    }];
  };

  if (!isPdfAsset(opts.asset)) {
    return fallback();
  }

  // Fast-path: Check if pages for this asset were already prepared and stored in a prior distribution log
  try {
    const prior = await opts.tdb.get<{ request_json: string }>(
      `SELECT request_json FROM crm_distribution_log
        WHERE document_id = ? AND asset_id = ?
          AND request_json LIKE '%"pages"%'
        ORDER BY id DESC LIMIT 1`,
      [opts.documentId, opts.asset.id],
    );
    if (prior?.request_json) {
      const parsed = JSON.parse(prior.request_json) as {
        pages?: Array<{ slideNo?: number; slideName?: string; assetUrl?: string; assetFileType?: string }>;
      };
      if (Array.isArray(parsed.pages) && parsed.pages.length > 0) {
        const firstKey = pageStorageKey(opts.documentId, opts.asset.id, 1);
        if (await driver.exists(firstKey)) {
          // Pages stored before their headers were set are refreshed once, here.
          const count = parsed.pages.length;
          for (let n = 1; n <= count; n++) {
            await ensurePublicHeaders(driver, pageStorageKey(opts.documentId, opts.asset.id, n), publicFileHeaders("page.pdf", pageDisplayName(title, n, count)));
          }
          return parsed.pages.map((p, idx) => ({
            slideNo: typeof p.slideNo === "number" ? p.slideNo : idx + 1,
            slideName: p.slideName || `${title} - Page ${idx + 1}`,
            assetUrl: p.assetUrl || "",
            assetFileType: p.assetFileType || "PDF",
            relativePath: pageStorageKey(opts.documentId, opts.asset.id, idx + 1),
          }));
        }
      }
    }
  } catch {
    /* If checking prior log fails, proceed to generate pages */
  }

  try {
    const sourceBytes = await driver.read(opts.asset.relative_path);
    const pageBuffers = await splitPdfToPageBuffers(sourceBytes);

    // Resolve base public URL once to avoid querying getS3Settings N times
    const sampleKey = pageStorageKey(opts.documentId, opts.asset.id, 1);
    const sampleUrl = await publicUrl(sampleKey);
    const urlPrefix = sampleUrl.slice(0, sampleUrl.lastIndexOf("/") + 1);

    const uploadPage = async (i: number): Promise<PreparedPage> => {
      const slideNo = i + 1;
      const relativePath = pageStorageKey(opts.documentId, opts.asset.id, slideNo);
      await driver.write(relativePath, pageBuffers[i]!, publicFileHeaders("page.pdf", pageDisplayName(title, slideNo, pageBuffers.length)) ?? undefined);
      return {
        slideNo,
        slideName: `${title} - Page ${slideNo}`,
        assetUrl: `${urlPrefix}page-${String(slideNo).padStart(4, "0")}.pdf`,
        assetFileType: "PDF",
        relativePath,
      };
    };

    // Concurrently upload with bounded concurrency
    const CONCURRENCY = 4;
    const results: PreparedPage[] = new Array(pageBuffers.length);
    let nextIndex = 0;
    const workers = Array.from({ length: Math.min(CONCURRENCY, pageBuffers.length) }, async () => {
      while (nextIndex < pageBuffers.length) {
        const idx = nextIndex++;
        results[idx] = await uploadPage(idx);
      }
    });
    await Promise.all(workers);

    return results;
  } catch (e) {
    const msg = (e as Error).message;
    if (msg === "ASSET_NOT_ON_S3" || msg === "s3_config_missing") throw e;
    opts.onNotice?.(splitFailureNotice(e));
    return fallback();
  }
}

