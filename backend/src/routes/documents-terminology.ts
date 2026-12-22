// AI Feature 1 — per-document terminology scan.
//
// Mounted at root, BEFORE documentsRouter (same reason as documents-mlr.ts /
// documents-regulatory.ts — see routes/index.ts) so it claims
// /documents/:id/terminology-scan* before documentsRouter's own /:id patterns.
//
// The scan itself is fully deterministic (services/terminologyRules.ts) — no
// model call, no API key needed. Feature 2 runs the same matcher as one half of
// its pre-check and additionally persists the results as ai_precheck_findings.
import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth";
import { db as rawDb } from "../db/pg/index";
import { writeAudit } from "../services/audit";
import { canRead, getUserRoleIds, type DocumentRow } from "../services/document";
import {
  runTerminologyScan,
  listTermScanResults,
  updateTermScanResultStatus,
  SCAN_RESULT_STATUSES,
  type ScanResultStatus,
} from "../services/terminologyRules";

const router: IRouter = Router();
router.use(requireUser);

async function loadDocOrFail(req: Request, res: Response): Promise<DocumentRow | null> {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return null; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return null; }
  const userRoleIds = await getUserRoleIds(req.tenantDb!, req.session.userId!);
  if (!(await canRead(req.tenantDb!, userRoleIds, doc, req.session.userId!))) {
    res.status(403).json({ error: "forbidden" });
    return null;
  }
  return doc;
}

router.post("/documents/:id/terminology-scan", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const includeAssets = req.body?.include_assets !== false;
  const result = await runTerminologyScan(req.tenantDb!, req.tenantId!, doc.id, { includeAssets });
  await writeAudit(rawDb, {
    actorId: req.session.userId!, actorType: "user", ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    action: "terminology_scan.run", targetType: "documents", targetId: doc.id,
    after: { tenant_id: req.tenantId, ...result.summary },
  });
  res.json(result);
});

router.get("/documents/:id/terminology-scan/results", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const status = typeof req.query.status === "string" ? req.query.status : undefined;
  if (status && !(SCAN_RESULT_STATUSES as readonly string[]).includes(status)) {
    res.status(400).json({ error: "invalid_status" }); return;
  }
  res.json({ results: await listTermScanResults(req.tenantDb!, doc.id, { status }) });
});

router.patch("/documents/:id/terminology-scan/results/:resultId", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const resultId = Number(req.params.resultId);
  if (!Number.isFinite(resultId)) { res.status(400).json({ error: "invalid_result_id" }); return; }
  const status = typeof req.body?.status === "string" ? req.body.status : "";
  if (!(SCAN_RESULT_STATUSES as readonly string[]).includes(status)) {
    res.status(400).json({ error: "invalid_status" }); return;
  }
  const note = typeof req.body?.resolution_note === "string" ? req.body.resolution_note.slice(0, 1000) : null;
  const updated = await updateTermScanResultStatus(
    req.tenantDb!, doc.id, resultId, status as ScanResultStatus, req.session.userId!, note,
  );
  if (!updated) { res.status(404).json({ error: "not_found" }); return; }
  await writeAudit(rawDb, {
    actorId: req.session.userId!, actorType: "user", ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    action: "terminology_scan.result_updated", targetType: "term_scan_results", targetId: resultId,
    after: { tenant_id: req.tenantId, document_id: doc.id, status },
  });
  res.json(updated);
});

export default router;
