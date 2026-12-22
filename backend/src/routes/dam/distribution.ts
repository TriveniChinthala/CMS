import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index.js";
import { writeAudit } from "../../services/audit.js";
import { publishToCdn, unpublishFromCdn, listCdnUrls } from "../../services/dam/cdn-service.js";
import {
  createExportJob,
  getExportJob,
  isExportAdmin,
  listExportJobs,
  readExportOutput,
  startExportJob,
  type ExportJobRow,
} from "../../services/dam/export-engine.js";
import { checkDownloadPermission, logDownload } from "../../services/dam/rights-manager.js";

const router: IRouter = Router();

function idOf(req: Request): number | null {
  const id = Number(req.params.id);
  return Number.isInteger(id) && id > 0 ? id : null;
}

router.post("/assets/:id/publish-cdn", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const result = await publishToCdn(rawDb, req.tenantId!, id);
  if (result.skipped) {
    res.status(result.skipped === "not_found" ? 404 : 409).json({ error: result.skipped });
    return;
  }
  void writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action: "dam.cdn.publish",
    module: "dam",
    targetType: "asset",
    targetId: id,
    tenantId: req.tenantId ?? null,
    after: { published: result.published },
    source: "api",
  });
  res.json(result);
});

router.delete("/assets/:id/unpublish-cdn", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  const invalidated = await unpublishFromCdn(rawDb, req.tenantId!, id);
  void writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action: "dam.cdn.unpublish",
    module: "dam",
    targetType: "asset",
    targetId: id,
    tenantId: req.tenantId ?? null,
    after: { invalidated },
    source: "api",
  });
  res.json({ invalidated });
});

router.get("/assets/:id/cdn-urls", async (req: Request, res: Response) => {
  const id = idOf(req);
  if (!id) { res.status(400).json({ error: "invalid_id" }); return; }
  res.json({ urls: await listCdnUrls(rawDb, req.tenantId!, id) });
});

// ---------------------------------------------------------------------------
// Exports
//
// Both export kinds are asynchronous: the request creates an export_jobs row,
// kicks the worker off in the background and returns a job id. The client polls
// /export/:jobId/status and then downloads. This replaced a pair of synchronous
// endpoints that built the whole archive inline and held the request open for
// its duration; there is deliberately no synchronous form left, so there is only
// one code path to reason about for rights enforcement and auditing.
// ---------------------------------------------------------------------------

function parseAssetIds(raw: unknown): number[] {
  const list = Array.isArray(raw) ? raw : String(raw ?? "").split(",");
  return list.map(Number).filter((n) => Number.isInteger(n) && n > 0);
}

function jobIdOf(req: Request): number | null {
  const id = Number(req.params.jobId);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function jobResponse(job: ExportJobRow): Record<string, unknown> {
  return {
    job_id: job.id,
    export_type: job.export_type,
    status: job.status,
    total_items: job.total_items,
    processed_items: job.processed_items,
    output_file_name: job.output_file_name,
    output_file_size: job.output_file_size,
    mime_type: job.mime_type,
    note: job.note,
    error_message: job.error_message,
    created_at: job.created_at,
    completed_at: job.completed_at,
    expires_at: job.expires_at,
    download_url: job.status === "complete" ? `/api/dam/export/${job.id}/download` : null,
  };
}

router.post("/export/zip", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const assetIds = parseAssetIds(body.asset_ids);
  if (assetIds.length === 0) { res.status(400).json({ error: "asset_ids is required" }); return; }
  if (assetIds.length > 500) {
    res.status(400).json({ error: "too_many_assets", message: "Export at most 500 assets at a time." });
    return;
  }
  const renditionCode = body.rendition_code;
  const jobId = await createExportJob(rawDb, req.tenantId!, {
    exportType: "zip",
    parameters: {
      asset_ids: assetIds,
      include_metadata: body.include_metadata !== false,
      rendition_code: typeof renditionCode === "string" && renditionCode ? renditionCode : null,
      include_all_renditions: body.include_all_renditions === true,
    },
    totalItems: assetIds.length,
    requestedBy: req.session.userId!,
  });
  startExportJob(rawDb, req.tenantId!, jobId, "zip");

  void writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action: "dam.export.zip",
    module: "dam",
    targetType: "export_job",
    targetId: jobId,
    tenantId: req.tenantId ?? null,
    after: { requested: assetIds.length, rendition_code: renditionCode ?? null },
    source: "api",
  });

  res.status(202).json({ job_id: jobId, status: "processing", total_items: assetIds.length });
});

router.post("/export/print-ready", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const assetId = Number(body.asset_id);
  if (!Number.isInteger(assetId) || assetId <= 0) {
    res.status(400).json({ error: "asset_id is required" });
    return;
  }
  // exportPrintReady enforces this too — that is the real gate. Checking here as
  // well means a rights refusal comes back as an immediate, explained 403
  // instead of a queued job the user watches fail a moment later.
  const decision = await checkDownloadPermission(rawDb, req.tenantId!, assetId);
  if (!decision.allowed) {
    res.status(decision.reason === "not_found" ? 404 : 403).json({
      error: decision.reason,
      message: decision.detail,
    });
    return;
  }
  if (decision.watermarked) {
    res.status(403).json({
      error: "draft_not_printable",
      message:
        "This asset is not approved. Unapproved assets may only leave watermarked, and a "
        + "watermarked web rendition is not a press-ready file.",
    });
    return;
  }

  const bleedMm = Number(body.bleed_mm);
  // `dpi` is the name the previous synchronous endpoint used; accept both.
  const dpi = Number(body.target_dpi ?? body.dpi);
  const outputFormat = body.output_format === "png" || body.output_format === "pdf"
    ? body.output_format
    : "tiff";

  const jobId = await createExportJob(rawDb, req.tenantId!, {
    exportType: "print_ready",
    parameters: {
      asset_id: assetId,
      bleed_mm: Number.isFinite(bleedMm) && bleedMm >= 0 ? bleedMm : 3,
      include_crop_marks: body.include_crop_marks !== false,
      color_mode: body.color_mode === "rgb" ? "rgb" : "cmyk",
      target_dpi: Number.isFinite(dpi) && dpi > 0 ? dpi : 300,
      output_format: outputFormat,
    },
    totalItems: 1,
    requestedBy: req.session.userId!,
  });
  startExportJob(rawDb, req.tenantId!, jobId, "print_ready");

  void writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action: "dam.export.print_ready",
    module: "dam",
    targetType: "asset",
    targetId: assetId,
    tenantId: req.tenantId ?? null,
    after: { job_id: jobId, output_format: outputFormat },
    source: "api",
  });

  res.status(202).json({ job_id: jobId, status: "processing" });
});

// Literal path — declared before /export/:jobId/* so it is never read as an id.
router.get("/export/history", async (req: Request, res: Response) => {
  const limit = Number(req.query.limit);
  const jobs = await listExportJobs(rawDb, req.tenantId!, req.session.userId!, {
    exportType: typeof req.query.type === "string" ? req.query.type : undefined,
    status: typeof req.query.status === "string" ? req.query.status : undefined,
    limit: Number.isInteger(limit) && limit > 0 ? limit : undefined,
  });
  res.json({ jobs: jobs.map(jobResponse) });
});

router.get("/export/:jobId/status", async (req: Request, res: Response) => {
  const jobId = jobIdOf(req);
  if (!jobId) { res.status(400).json({ error: "invalid_id" }); return; }
  const job = await getExportJob(rawDb, req.tenantId!, jobId);
  if (!job) { res.status(404).json({ error: "not_found" }); return; }
  if (job.requested_by !== req.session.userId! && !(await isExportAdmin(rawDb, req.tenantId!, req.session.userId!))) {
    res.status(403).json({ error: "forbidden" });
    return;
  }
  res.json(jobResponse(job));
});

router.get("/export/:jobId/download", async (req: Request, res: Response) => {
  const jobId = jobIdOf(req);
  if (!jobId) { res.status(400).json({ error: "invalid_id" }); return; }
  const job = await getExportJob(rawDb, req.tenantId!, jobId);
  // An expired job has already been swept away (row and file), so it reads as
  // not_found — which is also what a caller guessing ids gets.
  if (!job) { res.status(404).json({ error: "not_found" }); return; }
  if (job.expires_at != null && new Date(job.expires_at).getTime() <= Date.now()) {
    res.status(404).json({ error: "expired", message: "This export has expired." });
    return;
  }
  if (job.requested_by !== req.session.userId! && !(await isExportAdmin(rawDb, req.tenantId!, req.session.userId!))) {
    res.status(403).json({ error: "forbidden" });
    return;
  }
  if (job.status !== "complete") {
    res.status(409).json({ error: "not_ready", status: job.status, message: job.error_message });
    return;
  }

  let bytes: Buffer;
  try {
    bytes = await readExportOutput(rawDb, req.tenantId!, job);
  } catch (err) {
    req.log.error({ jobId, err: (err as Error).message }, "dam: export output read failed");
    res.status(404).json({ error: "file_missing" });
    return;
  }

  // A print-ready export is one asset leaving the system, so it belongs in the
  // per-asset download log too. A ZIP spans many assets and is recorded in the
  // audit trail only.
  const assetId = Number((job.parameters ?? {}).asset_id);
  if (job.export_type === "print_ready" && Number.isInteger(assetId) && assetId > 0) {
    await logDownload(rawDb, req.tenantId!, {
      assetId,
      renditionId: null,
      userId: req.session.userId!,
      purpose: "print_ready_export",
      ipAddress: req.ip ?? null,
    });
  }
  void writeAudit(rawDb, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action: "dam.export.download",
    module: "dam",
    targetType: "export_job",
    targetId: job.id,
    tenantId: req.tenantId ?? null,
    after: { export_type: job.export_type, file_name: job.output_file_name, bytes: bytes.length },
    source: "api",
  });

  res.setHeader("Content-Type", job.mime_type ?? "application/octet-stream");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="${encodeURIComponent(job.output_file_name ?? `export-${job.id}`)}"`,
  );
  res.setHeader("Cache-Control", "private, max-age=0, must-revalidate");
  res.setHeader("Content-Length", String(bytes.length));
  res.send(bytes);
});

export default router;
