/**
 * /api/agency/assignments — the internal team's view of agency work.
 *
 * Distinct from /api/admin/agencies (tenant-admin only): assigning a document
 * to an agency is an everyday brand/marketing action, not an administrative
 * one, so this sits at the normal authenticated surface and gates on the
 * DOCUMENT instead — the caller must be able to read the document they are
 * handing over.
 *
 * Agency users cannot reach this router: middleware/blockAgencyUsers.ts refuses
 * them everything outside /portal/agency.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../db/pg/index.js";
import { requireUser } from "../middleware/auth.js";
import { writeAudit } from "../services/audit.js";
import { canRead, canEdit, type DocumentRow, type StageRow } from "../services/document.js";
import { resolveEffectiveRoles } from "../services/delegation.js";
import {
  sendNotification, buildDocumentUrl, dedupeRecipientIds,
} from "../services/notifications.js";
import {
  createAssignment, updateAssignment, listAssignments,
  listAgencyUsers, AgencyError, INTERNAL_ASSIGNMENT_STATUSES,
} from "../services/agency/agency-service.js";

const router: IRouter = Router();
router.use(requireUser);

function sendAgencyError(res: Response, e: unknown): boolean {
  if (!(e instanceof AgencyError)) return false;
  const status =
    e.code === "not_found" || e.code === "agency_not_found" || e.code === "document_not_found" ? 404
    : e.code === "brand_not_authorized" || e.code === "agency_inactive" ? 403
    : 400;
  res.status(status).json({ error: e.code });
  return true;
}

/**
 * The caller must be able to ACT on the document, not merely read it: handing
 * a document to an external agency exposes it outside the company, which is a
 * stronger step than viewing it.
 */
async function loadWritableDocument(req: Request, res: Response, documentId: number): Promise<DocumentRow | null> {
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [documentId]);
  if (!doc) { res.status(404).json({ error: "document_not_found" }); return null; }
  const userId = req.session.userId!;
  const { effectiveRoleIds } = await resolveEffectiveRoles(req.tenantDb!, userId);
  if (!(await canRead(req.tenantDb!, effectiveRoleIds, doc, userId))) {
    res.status(403).json({ error: "forbidden" }); return null;
  }
  if (doc.created_by === userId) return doc;
  const stage = await req.tenantDb!.get<StageRow>(
    "SELECT * FROM stages WHERE id = ?", [doc.current_stage_id],
  );
  if (!stage || !(await canEdit(req.tenantDb!, effectiveRoleIds, stage))) {
    res.status(403).json({ error: "forbidden" }); return null;
  }
  return doc;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// ---------------------------------------------------------------------------
// GET /api/agency/assignments?agency_id=&status=
// ---------------------------------------------------------------------------
router.get("/assignments", async (req: Request, res: Response) => {
  const agencyRaw = Number(req.query.agency_id);
  const status = typeof req.query.status === "string" ? req.query.status : null;
  if (status != null && !INTERNAL_ASSIGNMENT_STATUSES.includes(status)) {
    res.status(400).json({ error: "invalid_status" });
    return;
  }
  res.json({
    assignments: await listAssignments(req.tenantDb!, {
      agencyId: Number.isInteger(agencyRaw) && agencyRaw > 0 ? agencyRaw : null,
      status,
    }),
  });
});

// ---------------------------------------------------------------------------
// POST /api/agency/assignments — hand a document to an agency
// ---------------------------------------------------------------------------
router.post("/assignments", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const agencyId = Number(body.agency_id);
  const documentId = Number(body.document_id);
  if (!Number.isInteger(agencyId) || agencyId <= 0) { res.status(400).json({ error: "invalid_agency_id" }); return; }
  if (!Number.isInteger(documentId) || documentId <= 0) { res.status(400).json({ error: "invalid_document_id" }); return; }
  const dueDate = body.due_date == null ? null : String(body.due_date);
  if (dueDate != null && !DATE_RE.test(dueDate)) { res.status(400).json({ error: "invalid_due_date" }); return; }

  const doc = await loadWritableDocument(req, res, documentId);
  if (!doc) return;

  try {
    const assignment = await createAssignment(req.tenantDb!, {
      agencyId,
      documentId,
      assignedBy: req.session.userId!,
      briefSummary: body.brief_summary == null ? null : String(body.brief_summary),
      dueDate,
    });

    void writeAudit(rawDb, {
      actorId: req.session.userId!,
      actorType: "user",
      action: "agency.assignment_created",
      tenantId: req.tenantId,
      module: "agency",
      entityType: "agency_assignments",
      entityId: String(assignment.id),
      entityLabel: `${doc.document_number} → agency ${agencyId}`,
      targetType: "document",
      targetId: documentId,
      after: assignment,
      reason: "document assigned to external agency",
      source: "ui",
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    }).catch(() => undefined);

    void notifyAgency(req, agencyId, doc, assignment.brief_summary, "assigned");
    res.status(201).json(assignment);
  } catch (e) {
    if (!sendAgencyError(res, e)) throw e;
  }
});

// ---------------------------------------------------------------------------
// PATCH /api/agency/assignments/:id — status, feedback, due date, brief
//
// This is where "revision_requested" and "approved" are set by the internal
// reviewer, and where the agency gets told about it.
// ---------------------------------------------------------------------------
router.patch("/assignments/:id", async (req: Request, res: Response) => {
  const assignmentId = Number(req.params.id);
  if (!Number.isInteger(assignmentId) || assignmentId <= 0) {
    res.status(400).json({ error: "invalid_id" }); return;
  }
  const existing = (await listAssignments(req.tenantDb!)).find((a) => a.id === assignmentId);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const doc = await loadWritableDocument(req, res, existing.document_id);
  if (!doc) return;

  const body = (req.body ?? {}) as Record<string, unknown>;
  const dueDate = body.due_date === undefined ? undefined : (body.due_date == null ? null : String(body.due_date));
  if (dueDate != null && dueDate !== undefined && !DATE_RE.test(dueDate)) {
    res.status(400).json({ error: "invalid_due_date" }); return;
  }

  try {
    const updated = await updateAssignment(req.tenantDb!, assignmentId, {
      status: body.status === undefined ? undefined : String(body.status),
      feedbackSummary: body.feedback_summary === undefined
        ? undefined : (body.feedback_summary == null ? null : String(body.feedback_summary)),
      briefSummary: body.brief_summary === undefined
        ? undefined : (body.brief_summary == null ? null : String(body.brief_summary)),
      dueDate,
    });

    void writeAudit(rawDb, {
      actorId: req.session.userId!,
      actorType: "user",
      action: "agency.assignment_updated",
      tenantId: req.tenantId,
      module: "agency",
      entityType: "agency_assignments",
      entityId: String(assignmentId),
      entityLabel: `${doc.document_number} → agency ${existing.agency_id}`,
      targetType: "document",
      targetId: existing.document_id,
      before: existing,
      after: updated,
      reason: "agency assignment updated",
      source: "ui",
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    }).catch(() => undefined);

    if (updated.status === "revision_requested" || updated.status === "approved") {
      void notifyAgency(req, existing.agency_id, doc, updated.feedback_summary, updated.status);
    }
    res.json(updated);
  } catch (e) {
    if (!sendAgencyError(res, e)) throw e;
  }
});

/**
 * Tell the agency's users something happened. Reuses the existing notification
 * system rather than building a second one; agency users are ordinary `users`
 * rows, so in-app and email delivery work unchanged.
 */
async function notifyAgency(
  req: Request,
  agencyId: number,
  doc: Pick<DocumentRow, "id" | "document_number" | "title">,
  message: string | null,
  kind: "assigned" | "revision_requested" | "approved",
): Promise<void> {
  try {
    const users = await listAgencyUsers(req.tenantDb!, agencyId);
    const ids = dedupeRecipientIds(users.filter((u) => u.status === "active").map((u) => u.user_id));
    if (ids.length === 0) return;

    const headline =
      kind === "assigned" ? "New assignment from the MLR team."
      : kind === "revision_requested" ? "Revisions requested on your submission."
      : "Your submission has been approved.";

    await sendNotification({
      tenant_id: req.tenantId!,
      // Reuses an existing template — the agency-facing message is a "this
      // moved, and here is the note" message, which is what it says. A new
      // template registry entry for one sentence would be more surface than
      // the message is worth.
      event_type: kind === "revision_requested" ? "stage_transition_sendback" : "stage_transition_forward",
      document_id: doc.id,
      recipient_user_ids: ids,
      context: {
        document_number: doc.document_number,
        document_title: doc.title,
        actor_name: "MLR team",
        comment: message ? `${headline} ${message}` : headline,
        document_url: buildDocumentUrl(doc.id),
      },
    });
  } catch (e) {
    req.log?.warn({ err: (e as Error).message, agencyId }, "agency: notification failed");
  }
}

export default router;
