/**
 * /api/documents/:id/regulatory-checks — Innovation Feature 4.
 *
 * Mounted BEFORE documentsRouter in routes/index.ts so it claims these paths
 * before that router's `/:id` patterns can, matching how assetsRouter,
 * documentsMlrRouter and documentTranslationsRouter are already mounted.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../db/pg/index.js";
import { requireUser } from "../middleware/auth.js";
import { writeAudit } from "../services/audit.js";
import { canRead, canEdit, type DocumentRow, type StageRow } from "../services/document.js";
import { resolveEffectiveRoles } from "../services/delegation.js";
import {
  generateRegulatoryChecklist,
  runAutomatedChecks,
  getRegulatoryChecklist,
  setCheckStatus,
  markAllReviewed,
  RegulatoryCheckError,
  MANUAL_STATUSES,
  type CheckStatus,
} from "../services/compliance/regulatory-engine.js";

const router: IRouter = Router();
router.use(requireUser);

/** Read gate shared by every route here. Returns the document or null. */
async function loadReadable(req: Request, res: Response): Promise<DocumentRow | null> {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return null; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return null; }
  const userId = req.session.userId!;
  const { effectiveRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, effectiveRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return null;
  }
  return doc;
}

/**
 * Write gate: recording a compliance decision is a review action, so it needs
 * the same authority as acting on the document at its current stage (canEdit),
 * or creator rights. Read access alone is not enough — a checklist sign-off is
 * an assertion a reviewer is accountable for.
 */
async function canDecide(req: Request, doc: DocumentRow): Promise<boolean> {
  const userId = req.session.userId!;
  if (doc.created_by === userId) return true;
  const { effectiveRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  const stage = await req.tenantDb!.get<StageRow>(
    "SELECT * FROM stages WHERE id = ?", [doc.current_stage_id],
  );
  if (!stage) return false;
  return canEdit(req.tenantDb!, effectiveRoleIds, stage);
}

// ---------------------------------------------------------------------------
// GET /api/documents/:id/regulatory-checks
//
// Returns the stored checklist. Generates it on first read so a document that
// predates this feature (or whose creation hook failed) is not shown an empty
// panel — the same on-demand-backfill shape the risk score uses.
// ---------------------------------------------------------------------------
router.get("/documents/:id/regulatory-checks", async (req: Request, res: Response) => {
  const doc = await loadReadable(req, res);
  if (!doc) return;
  let list = await getRegulatoryChecklist(req.tenantDb!, doc.id);
  if (list.items.length === 0 && list.countries.length > 0) {
    list = await generateRegulatoryChecklist(rawDb, doc.id, req.tenantId!);
  }
  res.json(list);
});

// ---------------------------------------------------------------------------
// POST /api/documents/:id/regulatory-checks/run
//
// Body: { mode?: "automated" | "full" }
//   automated (default) — re-run only the automated checks, leaving every
//                         manual decision untouched ("Run Auto-Checks").
//   full                — also (re)create placeholder rows for any rule that
//                         now applies, e.g. after the country changed.
// ---------------------------------------------------------------------------
router.post("/documents/:id/regulatory-checks/run", async (req: Request, res: Response) => {
  const doc = await loadReadable(req, res);
  if (!doc) return;
  const mode = (req.body ?? {}).mode === "full" ? "full" : "automated";
  const list = mode === "full"
    ? await generateRegulatoryChecklist(rawDb, doc.id, req.tenantId!)
    : await runAutomatedChecks(rawDb, doc.id, req.tenantId!);

  void writeAudit(rawDb, {
    actorId: req.session.userId!,
    actorType: "user",
    action: "document.regulatory_checks_run",
    tenantId: req.tenantId,
    module: "documents",
    entityType: "document",
    entityId: String(doc.id),
    entityLabel: `${doc.document_number} — ${doc.title}`,
    targetType: "document",
    targetId: doc.id,
    after: { mode, summary: list.summary },
    reason: "regulatory auto-checks run",
    source: "ui",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  }).catch(() => undefined);

  res.json(list);
});

// ---------------------------------------------------------------------------
// PATCH /api/documents/:id/regulatory-checks/:checkId
// Body: { status?, notes? }
// ---------------------------------------------------------------------------
router.patch("/documents/:id/regulatory-checks/:checkId", async (req: Request, res: Response) => {
  const doc = await loadReadable(req, res);
  if (!doc) return;
  const checkId = Number(req.params.checkId);
  if (!Number.isFinite(checkId)) { res.status(400).json({ error: "invalid_check_id" }); return; }
  if (!(await canDecide(req, doc))) { res.status(403).json({ error: "forbidden" }); return; }

  const body = (req.body ?? {}) as { status?: unknown; notes?: unknown };
  if (body.status !== undefined && !MANUAL_STATUSES.includes(body.status as CheckStatus)) {
    res.status(400).json({ error: "invalid_status", allowed: MANUAL_STATUSES });
    return;
  }

  try {
    const item = await setCheckStatus(req.tenantDb!, doc.id, checkId, req.session.userId!, {
      status: body.status as CheckStatus | undefined,
      notes: body.notes === undefined ? undefined : (body.notes == null ? null : String(body.notes)),
    });
    void writeAudit(rawDb, {
      actorId: req.session.userId!,
      actorType: "user",
      action: "document.regulatory_check_decided",
      tenantId: req.tenantId,
      module: "documents",
      entityType: "document",
      entityId: String(doc.id),
      entityLabel: `${doc.document_number} — ${doc.title}`,
      targetType: "document",
      targetId: doc.id,
      after: { rule_code: item.rule_code, status: item.status, notes: item.notes },
      reason: "regulatory checklist decision",
      source: "ui",
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    }).catch(() => undefined);
    res.json(item);
  } catch (e) {
    if (e instanceof RegulatoryCheckError) {
      res.status(e.message === "check_not_found" ? 404 : 400).json({ error: e.message });
      return;
    }
    throw e;
  }
});

// ---------------------------------------------------------------------------
// POST /api/documents/:id/regulatory-checks/mark-all-reviewed
//
// Stamps every still-unchecked MANUAL item as reviewed. Automated failures are
// deliberately not touched — bulk-clearing a real automated finding is exactly
// the action a compliance checklist should not make easy.
// ---------------------------------------------------------------------------
router.post("/documents/:id/regulatory-checks/mark-all-reviewed", async (req: Request, res: Response) => {
  const doc = await loadReadable(req, res);
  if (!doc) return;
  if (!(await canDecide(req, doc))) { res.status(403).json({ error: "forbidden" }); return; }

  const updated = await markAllReviewed(req.tenantDb!, doc.id, req.session.userId!);
  void writeAudit(rawDb, {
    actorId: req.session.userId!,
    actorType: "user",
    action: "document.regulatory_checks_mark_all_reviewed",
    tenantId: req.tenantId,
    module: "documents",
    entityType: "document",
    entityId: String(doc.id),
    entityLabel: `${doc.document_number} — ${doc.title}`,
    targetType: "document",
    targetId: doc.id,
    after: { items_marked_reviewed: updated },
    reason: "manual regulatory items marked reviewed in bulk",
    source: "ui",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  }).catch(() => undefined);

  res.json({ updated, ...(await getRegulatoryChecklist(req.tenantDb!, doc.id)) });
});

export default router;
