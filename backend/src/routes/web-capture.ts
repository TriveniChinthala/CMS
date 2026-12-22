/**
 * Web capture from a link: save a public web page as one self-contained HTML
 * file and attach it to a document (services/webCapture).
 *
 *   GET  /api/web-capture/status          → { enabled } (WEB_CAPTURE_CHROME_PATH set)
 *   POST /api/documents/:id/web-capture   { url } → 202 { job_id, status, status_url }
 *
 * The request runs the single-file upload's gates (routes/assets.ts) and the
 * URL check up front; the capture itself (up to 180 s) runs as a `web_capture`
 * bulk job, which re-checks the URL and attaches through the one attach core.
 */
import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../db/pg/index.js";
import { config } from "../config/env.js";
import { logger } from "../lib/logger.js";
import { isShuttingDown, onShutdown } from "../lib/shutdown.js";
import { requireUser } from "../middleware/auth.js";
import { writeAudit } from "../services/audit.js";
import { getMaxUploadMb } from "../services/assetStorage.js";
import { getUserRoleIds, type DocumentRow } from "../services/document.js";
import type { BulkContext, BulkItemOutcome } from "../services/documentBulk.js";
import { relativeAssetPath } from "../services/assetStorage.js";
import { getDriverForAsset } from "../services/storageConfig.js";
import { printSavedPage } from "../services/webCapture/printPdf.js";
import { finalizeIfApproved } from "../services/conversionRunner.js";
import {
  BULK_ACTION_LABELS,
  BulkJobRejectedError,
  getBulkJob,
  createBulkJob,
  registerBulkExecutor,
  removeJobTempDir,
  startBulkJob,
  withKeyedLock,
} from "../services/bulkJobs.js";
import { WebCaptureError, assertCapturableUrl } from "../services/webCapture/egress.js";
import { captureWithChrome } from "../services/webCapture/chromeCapture.js";
import {
  AssetAttachError,
  attachAssetBlockFor,
  attachAssetToDocument,
  blockedFromAttachingAsset,
  loadDocOrFail,
} from "./assets.js";

const router: IRouter = Router();

// ---------------------------------------------------------------------------
// Test seam: while set, the route and the executor use `fn` and treat the
// feature as on with `chromePath` (null = off). Read per request / per run.
// ---------------------------------------------------------------------------
let testCapturer: typeof captureWithChrome | null = null;
let testChromePath: string | null = null;
let testPrinter: typeof printSavedPage | null = null;

export function setCapturerForTests(fn: typeof captureWithChrome | null, chromePath: string | null = "test-chrome"): void {
  testCapturer = fn;
  testChromePath = fn ? chromePath : null;
}

/** Test seam for the PDF step (null = the real printer). */
export function setPdfPrinterForTests(fn: typeof printSavedPage | null): void {
  testPrinter = fn;
}

const effectiveChromePath = (): string | null => (testCapturer ? testChromePath : config.webCapture.chromePath);
const capturer = (): typeof captureWithChrome => testCapturer ?? captureWithChrome;
const printer = (): typeof printSavedPage => testPrinter ?? printSavedPage;

/** Added to the job's note for a capture attached without its PDF; finalize looks for it. */
export const PDF_FAILED_NOTE = " (the PDF for review could not be made)";

/**
 * The PDF for MLR review: printed from the saved page and stored as the asset's converted PDF, the rendition the
 * claim scan, the AI content check, the watermark on approval and the export read (the viewer keeps showing the HTML).
 * Never fails the attach: a failed print leaves conversion_status 'failed'. Returns whether the PDF was stored.
 */
async function storeCapturePdf(
  ctx: BulkContext,
  // document_id is nullable on the assets row type (standalone DAM assets, migration 044), but a web capture
  // is always attached to its document — the guard only satisfies the type.
  asset: { id: number; document_id: number | null; storage_provider: string },
  htmlPath: string,
  chromePath: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (asset.document_id == null) return false;
  const rel = relativeAssetPath(ctx.tenantId, asset.document_id, asset.id, "pdf", "converted");
  try {
    await ctx.tdb.run("UPDATE assets SET conversion_status = 'pending' WHERE id = ?", [asset.id]);
    const pdf = await printer()(htmlPath, { chromePath, signal });
    // The same limit the HTML passed; a very long page can print thousands of pages.
    const maxMb = await getMaxUploadMb(ctx.tdb);
    if (pdf.length > maxMb * 1024 * 1024) throw new Error(`PDF of ${pdf.length} bytes is over the ${maxMb} MB upload limit`);
    const driver = await getDriverForAsset(ctx.tenantId, ctx.tdb, asset.storage_provider);
    await driver.write(rel, pdf);
    await ctx.tdb.run(
      "UPDATE assets SET conversion_status = 'completed', converted_pdf_path = ?, conversion_error = NULL WHERE id = ?",
      [rel, asset.id],
    );
    // Approved while printing: the watermark runner found no PDF and only locked the page. Stamp it now, as the
    // Office conversion does when its PDF lands late (best-effort; records watermark_error itself).
    const now = await ctx.tdb.get<{ is_locked: number; watermarked_file_path: string | null }>(
      "SELECT is_locked, watermarked_file_path FROM assets WHERE id = ?", [asset.id],
    );
    if (now?.is_locked === 1 && !now.watermarked_file_path) {
      await finalizeIfApproved(
        ctx.tdb,
        { id: asset.id, document_id: asset.document_id as number, storage_provider: asset.storage_provider, tenant_id: ctx.tenantId },
        rel,
      );
    }
    return true;
  } catch (e) {
    logger.warn({ assetId: asset.id, err: (e as Error).message }, "web capture: the PDF of the page could not be made");
    await ctx.tdb.run(
      "UPDATE assets SET conversion_status = 'failed', conversion_error = ? WHERE id = ?",
      ["The PDF of the captured page could not be made.", asset.id],
    ).catch((err) => logger.error({ assetId: asset.id, err: (err as Error).message }, "web capture: could not record the PDF failure"));
    return false;
  }
}

/** `<hostname>-<YYYYMMDD-HHmm>.html`, UTC. */
export function captureFileName(url: URL, now = new Date()): string {
  const host = url.hostname.replace(/^\[|\]$|\.$/g, "").replace(/[^a-z0-9.-]/gi, "-");
  const [date, time] = now.toISOString().slice(0, 16).split("T");
  return `${host}-${date.replace(/-/g, "")}-${time.replace(":", "")}.html`;
}

const hasAsset = async (tdb: BulkContext["tdb"], documentId: number): Promise<boolean> =>
  Number((await tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM assets WHERE document_id = ?", [documentId]))?.n ?? 0) >= 1;

const ATTACH_COPY: Record<string, string> = {
  one_asset_limit: "The document already has a file, so the captured page was not attached.",
  assets_locked_after_review: "The document's files are locked after review, so the captured page was not attached.",
  forbidden: "You no longer have access to this document.",
  document_locked: "The document is locked, so the captured page was not attached.",
  no_write_permission_on_current_stage: "You can no longer add files to this document at its current stage.",
};

// The capture running now (one at a time — see the executor's lock). A shutdown
// aborts it instead of waiting up to 180 s: Chrome is killed, the temp dir
// removed, and the job fails with capture_aborted.
let activeCapture: AbortController | null = null;
onShutdown(() => activeCapture?.abort());

// ---------------------------------------------------------------------------
// Executor — one document per job, params { url }.
// ---------------------------------------------------------------------------
async function captureStep(ctx: BulkContext, documentId: number, jobId: number | null, rawUrl: string): Promise<BulkItemOutcome> {
  const fail = (error: string, message: string, status: number): BulkItemOutcome =>
    ({ document_id: documentId, ok: false, error, message, status });
  // The request's gate ladder (routes/assets.ts), re-run against the document
  // as it is now: a hold, lock or permission change may land while queued.
  const gate = async (): Promise<{ doc: DocumentRow } | { failed: BulkItemOutcome }> => {
    const doc = await ctx.tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [documentId]);
    if (!doc) return { failed: fail("not_found", "The document no longer exists.", 404) };
    const block = await attachAssetBlockFor(ctx.tdb, ctx.tenantId, doc, ctx.userId, ctx.effectiveRoleIds);
    if (!block) return { doc };
    const code = block.body.error;
    return { failed: fail(code, block.body.message ?? ATTACH_COPY[code] ?? code, block.status) };
  };
  let tempDir: string | undefined;
  try {
    const chromePath = effectiveChromePath();
    if (!chromePath) return fail("web_capture_unavailable", "Web capture is not available on this server.", 503);
    // DNS may have changed since the request was accepted.
    const url = await assertCapturableUrl(rawUrl);
    const early = await gate(); // cheap exit before starting Chrome
    if ("failed" in early) return early.failed;
    if (await hasAsset(ctx.tdb, documentId)) return fail("one_asset_limit", ATTACH_COPY.one_asset_limit, 409);
    const controller = new AbortController();
    if (isShuttingDown()) controller.abort(); // waited on the lock past the start of a shutdown
    activeCapture = controller;
    let capture: Awaited<ReturnType<typeof captureWithChrome>>;
    try {
      capture = await capturer()(url.href, { chromePath, signal: controller.signal });
    } finally {
      activeCapture = null;
    }
    tempDir = capture.tempDir;
    const maxMb = await getMaxUploadMb(ctx.tdb);
    if (capture.bytes > maxMb * 1024 * 1024) {
      return fail("file_too_large", `The captured page is larger than the ${maxMb} MB upload limit.`, 413);
    }
    const checked = await gate(); // the required check: right before attaching
    if ("failed" in checked) return checked.failed;
    const { doc } = checked;
    const { asset } = await attachAssetToDocument({
      tenantId: ctx.tenantId,
      tdb: ctx.tdb,
      userId: ctx.userId,
      userRoleIds: ctx.effectiveRoleIds,
      ipAddress: ctx.ipAddress ?? null,
      userAgent: ctx.userAgent ?? null,
      bulkJobId: jobId,
      log: logger,
    }, doc, { path: capture.filePath, originalname: captureFileName(url), size: capture.bytes });
    // Same lock and shutdown abort as the capture: one Chrome at a time.
    const printing = new AbortController();
    if (isShuttingDown()) printing.abort();
    activeCapture = printing;
    let pdf: boolean;
    try {
      pdf = await storeCapturePdf(ctx, asset, capture.filePath, chromePath, printing.signal);
    } finally {
      activeCapture = null;
    }
    await writeAudit(ctx.rawDb, {
      actorId: ctx.userId,
      actorType: "user",
      action: "asset.web_capture",
      tenantId: ctx.tenantId,
      module: "assets",
      targetType: "asset",
      targetId: asset.id,
      after: {
        document_id: doc.id, url: url.href, file_name: asset.file_name, file_size: asset.file_size, bulk_job_id: jobId,
        pdf: pdf ? "completed" : "failed",
      },
      ipAddress: ctx.ipAddress ?? null,
      userAgent: ctx.userAgent ?? null,
      source: "api",
    });
    return { document_id: documentId, ok: true, note: pdf ? asset.file_name : asset.file_name + PDF_FAILED_NOTE };
  } catch (e) {
    if (e instanceof WebCaptureError) return fail(e.code, e.message, e.status);
    if (e instanceof AssetAttachError) {
      const code = String(e.body.error);
      return fail(code, ATTACH_COPY[code] ?? code, e.status);
    }
    logger.error({ documentId, jobId, err: (e as Error).message }, "web capture: job step failed");
    return fail("capture_failed", "The page could not be captured.", 502);
  } finally {
    await removeJobTempDir(tempDir);
  }
}

registerBulkExecutor<number | null>("web_capture", {
  // `_job_id` is only handed to prepare; keep it for the audit rows.
  prepare: async (_ctx, params) => {
    const id = Number(params._job_id);
    return Number.isInteger(id) && id > 0 ? id : null;
  },
  // ponytail: one capture at a time per process (one Chrome). Ceiling: a queued
  // capture holds one of the bulk runner's 2 slots (MAX_CONCURRENT_JOBS) while
  // it waits for this lock (up to 180 s capture + 90 s PDF per job ahead of it),
  // so two queued captures stall every other bulk job.
  // Upgrade: a dedicated capture queue (or a Chrome pool) outside the runner.
  step: (ctx, documentId, jobId, params) =>
    withKeyedLock("web-capture", () => captureStep(ctx, documentId, jobId, String(params.url ?? ""))),
  // The page is attached either way; say so when its PDF is missing.
  finalize: async (ctx, job) => {
    const fresh = await getBulkJob(ctx.rawDb, ctx.tenantId, job.id);
    if (!(fresh?.results ?? []).some((r) => r.ok && r.note?.endsWith(PDF_FAILED_NOTE))) return;
    return {
      notification_message: `${BULK_ACTION_LABELS.web_capture} finished: the page was attached, but the PDF for review could not be made.`,
      outcome_note: "The page was attached, but the PDF for review could not be made.",
    };
  },
});

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
router.get("/web-capture/status", requireUser, (_req: Request, res: Response) => {
  res.json({ enabled: !!effectiveChromePath() });
});

async function handleCapture(req: Request, res: Response): Promise<void> {
  if (!effectiveChromePath()) {
    res.status(503).json({ error: "web_capture_unavailable", message: "Web capture is not available on this server." });
    return;
  }
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const userId = req.session.userId!;
  const userRoleIds = await getUserRoleIds(req.tenantDb!, userId);
  if (await blockedFromAttachingAsset(req, res, doc, userId, userRoleIds)) return;
  // The attach core enforces this again when the job attaches; checking here
  // too saves a doomed capture.
  if (await hasAsset(req.tenantDb!, doc.id)) { res.status(409).json({ error: "one_asset_limit" }); return; }
  const tenantId = req.tenantId!;
  try {
    const url = await assertCapturableUrl((req.body as { url?: unknown } | undefined)?.url as string);
    // ponytail: in-process lock, as for the capture itself (one server process).
    // Several processes would need a DB guard (partial unique index or advisory lock).
    const jobId = await withKeyedLock(`web-capture-queue:${tenantId}:${doc.id}`, async () => {
      const running = await rawDb.get(
        `SELECT id FROM bulk_jobs
          WHERE tenant_id = ? AND action = 'web_capture' AND status IN ('queued', 'running')
            AND document_ids @> ?::jsonb
          LIMIT 1`,
        [tenantId, JSON.stringify([doc.id])],
      );
      if (running) return null;
      return createBulkJob(rawDb, tenantId, userId, {
        action: "web_capture",
        documentIds: [doc.id],
        params: { url: url.href },
        ipAddress: req.ip ?? null,
        userAgent: req.get("user-agent") ?? null,
      });
    });
    if (jobId === null) {
      res.status(409).json({ error: "web_capture_in_progress", message: "A capture of a page is already running for this document." });
      return;
    }
    startBulkJob(rawDb, tenantId, jobId);
    res.status(202).json({ job_id: jobId, status: "queued", status_url: `/api/documents/bulk/jobs/${jobId}` });
  } catch (e) {
    if (e instanceof WebCaptureError || e instanceof BulkJobRejectedError) {
      res.status(e.status).json({ error: e.code, message: e.message });
      return;
    }
    throw e;
  }
}

router.post("/documents/:id/web-capture", requireUser, (req, res, next) => { handleCapture(req, res).catch(next); });

export default router;
