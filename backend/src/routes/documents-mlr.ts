// Section C — per-document MLR checklist tracking. Mounted at root, before
// documentsRouter (same reason as assetsRouter/designInstancesRouter — see
// routes/index.ts) so it claims /documents/:id/mlr-* first.
import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth";
import { db as rawDb } from "../db/pg/index";
import { writeAudit } from "../services/audit";
import { canRead, getUserRoleIds, type DocumentRow } from "../services/document";
import {
  getChecklistForDocument, updateCheckResult, bulkUpdateCheckResults, getMlrSummary, runRuleBasedPreCheck,
} from "../services/mlrChecklist";
import {
  MlrExportError, buildChecklistCsv, buildChecklistHtml, buildChecklistPdf,
} from "../services/mlrChecklistExport";
import {
  aiReviewBlockers, isMlrReviewConfigured, latestAiReviewRun, refreshAiReviewRun, startAiReview,
} from "../services/mlrAiReview";

const router: IRouter = Router();
router.use(requireUser);

const STATUSES = ["not_checked", "pass", "fail", "na", "waived"];

async function loadDocOrFail(req: Request, res: Response): Promise<DocumentRow | null> {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return null; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return null; }
  return doc;
}

async function requireReadAccess(req: Request, res: Response, doc: DocumentRow): Promise<boolean> {
  const userId = req.session.userId!;
  const userRoleIds = await getUserRoleIds(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" });
    return false;
  }
  return true;
}

router.get("/documents/:id/mlr-checklist", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  if (!(await requireReadAccess(req, res, doc))) return;
  res.json({ items: await getChecklistForDocument(req.tenantDb!, doc.id) });
});

router.get("/documents/:id/mlr-summary", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  if (!(await requireReadAccess(req, res, doc))) return;
  res.json(await getMlrSummary(req.tenantDb!, doc.id));
});

router.patch("/documents/:id/mlr-checks/:itemId", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  if (!(await requireReadAccess(req, res, doc))) return;
  const itemId = Number(req.params.itemId);
  if (!Number.isFinite(itemId)) { res.status(400).json({ error: "invalid_item_id" }); return; }
  const status = req.body?.status;
  if (!STATUSES.includes(status)) { res.status(400).json({ error: "invalid_status" }); return; }
  const notes = typeof req.body?.notes === "string" ? req.body.notes : undefined;

  await updateCheckResult(req.tenantDb!, doc.id, itemId, { status, notes, checkedBy: req.session.userId! });
  await writeAudit(rawDb, {
    actorId: req.session.userId!, actorType: "user", ipAddress: req.ip ?? null, userAgent: req.get("user-agent") ?? null,
    action: "mlr_check.updated", targetType: "documents", targetId: doc.id,
    after: { checklist_item_id: itemId, status },
  });
  res.json({ ok: true });
});

router.post("/documents/:id/mlr-checks/bulk", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  if (!(await requireReadAccess(req, res, doc))) return;
  const checks = req.body?.checks;
  if (!Array.isArray(checks) || checks.length === 0) { res.status(400).json({ error: "invalid_checks" }); return; }
  for (const c of checks) {
    if (!Number.isFinite(Number(c.item_id)) || !STATUSES.includes(c.status)) {
      res.status(400).json({ error: "invalid_checks" }); return;
    }
  }
  await bulkUpdateCheckResults(
    req.tenantDb!, doc.id,
    checks.map((c) => ({ itemId: Number(c.item_id), status: c.status, notes: c.notes })),
    req.session.userId!,
  );
  await writeAudit(rawDb, {
    actorId: req.session.userId!, actorType: "user", ipAddress: req.ip ?? null, userAgent: req.get("user-agent") ?? null,
    action: "mlr_check.bulk_updated", targetType: "documents", targetId: doc.id,
    after: { count: checks.length },
  });
  res.json({ ok: true, count: checks.length });
});

/**
 * GET /documents/:id/mlr-export?format=csv|pdf|html — Roadmap #57.
 *
 * One endpoint with a format parameter rather than three, mirroring
 * routes/briefs.ts's `GET /briefs/:id/document?format=...` and for the same
 * reason: these really are one operation. Identical authorization, identical
 * content, identical failure modes — the PDF is literally the HTML after a
 * conversion step, and the CSV is the same rows without the typesetting.
 *
 * Authorization is the service's, which is canRead()'s — the same gate the
 * checklist itself is behind, deliberately not a second looser rule. The
 * service is given the raw document id; it does the 404/403 itself so the
 * export cannot be authorized differently from the data it renders.
 */
const EXPORT_FORMATS = ["csv", "pdf", "html"] as const;
type ExportFormat = (typeof EXPORT_FORMATS)[number];

router.get("/documents/:id/mlr-export", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }

  const raw = req.query.format;
  const format: ExportFormat | null =
    raw === undefined ? "csv"
      : EXPORT_FORMATS.includes(raw as ExportFormat) ? (raw as ExportFormat)
        : null;
  if (format === null) {
    res.status(400).json({ error: "invalid_format", message: "format must be csv, pdf or html" });
    return;
  }

  const userId = req.session.userId!;
  try {
    if (format === "pdf") {
      const { filename, pdf } = await buildChecklistPdf(req.tenantDb!, id, userId);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.send(pdf);
      return;
    }
    if (format === "html") {
      const { filename, html } = await buildChecklistHtml(req.tenantDb!, id, userId);
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      // inline, not attachment: the HTML is the previewable form. The PDF and
      // the CSV are the ones people file and send on, so those download.
      res.setHeader("Content-Disposition", `inline; filename="${filename}"`);
      res.send(html);
      return;
    }
    const { filename, csv } = await buildChecklistCsv(req.tenantDb!, id, userId);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(csv);
  } catch (e) {
    if (e instanceof MlrExportError) {
      // 503 for the missing converter, not 500: the checklist is fine and the
      // CSV export still works — this environment simply has no LibreOffice.
      // Same contract routes/briefs.ts gives the brief PDF.
      const status = e.code === "document_not_found" ? 404
        : e.code === "forbidden" ? 403
          : 503;
      res.status(status).json({ error: e.code, message: e.message });
      return;
    }
    throw e;
  }
});

/**
 * AI MLR review (services/mlrAiReview): the mlr-review service's agents check
 * the document against its brand's Pre-MLR context. GET returns the latest
 * run, brought up to date while it is still running — the checklist page polls
 * it — and why a review can't start yet. POST starts a run.
 */
router.get("/documents/:id/mlr-ai-review", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  if (!(await requireReadAccess(req, res, doc))) return;
  const tdb = req.tenantDb!;
  let run = await latestAiReviewRun(tdb, doc.id);
  if (run) run = await refreshAiReviewRun(tdb, run);
  res.json({
    configured: isMlrReviewConfigured(),
    blockers: await aiReviewBlockers(tdb, doc.id),
    run,
  });
});

router.post("/documents/:id/mlr-ai-review", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  if (!(await requireReadAccess(req, res, doc))) return;
  const userId = req.session.userId!;
  const user = await req.tenantDb!.get<{ name: string | null; email: string }>(
    "SELECT name, email FROM users WHERE id = ?",
    [userId],
  );
  const result = await startAiReview({
    tenantId: req.tenantId!,
    tdb: req.tenantDb!,
    documentId: doc.id,
    user: { id: userId, name: user?.name || user?.email || `User ${userId}` },
  });
  await writeAudit(rawDb, {
    actorId: userId, actorType: "user", ipAddress: req.ip ?? null, userAgent: req.get("user-agent") ?? null,
    action: result.ok ? "mlr_ai_review.started" : "mlr_ai_review.start_failed",
    targetType: "documents", targetId: doc.id,
    after: result.ok
      ? { run_id: result.run.id, external_review_id: result.run.external_review_id, brand_id: result.run.brand_id }
      : { error: result.error },
  });
  if (!result.ok) { res.status(result.http).json({ error: result.error, message: result.message }); return; }
  res.status(202).json({ run: result.run });
});

router.post("/documents/:id/mlr-checks/pre-check", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  if (!(await requireReadAccess(req, res, doc))) return;
  const suggested = await runRuleBasedPreCheck(req.tenantDb!, doc.id);
  res.json({ ok: true, suggested });
});

export default router;
