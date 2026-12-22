/**
 * Review meetings / batch review — Roadmap #24.
 *
 * Mounted at /api/review-meetings (see routes/index.ts). A top-level resource
 * rather than a participant in the hand-sequenced /documents mounts, for the
 * same reason document-binders.ts is: those mounts are ordered by hand so each
 * router claims its /documents/:id/… patterns before routes/documents.ts sees
 * them, and adding another participant to that arrangement for something that
 * is not a document would be a change to a fragile ordering for no benefit.
 *
 * Authorization: every handler runs behind requireUser and delegates document
 * visibility to services/reviewMeeting.ts, which uses the existing canRead.
 * Managing meetings themselves is open to any tenant user — a review meeting is
 * a shared working surface like a binder or a saved list view, and gating it
 * behind tenant-admin would make it useless to the reviewers who actually run
 * the meetings.
 *
 * The batch action does NOT get its own authorization: it goes through
 * services/documentBulk.ts `bulkTransition`, which enforces exactly what the
 * single-document transition route enforces, per row.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../db/pg/index.js";
import { requireUser } from "../middleware/auth.js";
import { writeAudit } from "../services/audit.js";
import {
  ReviewMeetingError,
  addDocumentToAgenda,
  createMeeting,
  deleteMeeting,
  getMeeting,
  listAgenda,
  listMeetings,
  listMeetingsForDocument,
  recordDecision,
  removeDocumentFromAgenda,
  runBatchApproval,
  runMeetingBatchReject,
  runSignedBatchApproval,
  setMeetingStatus,
  updateMeeting,
} from "../services/reviewMeeting.js";
import { verifySessionPassword } from "../services/passwordVerification.js";
import { AiUnavailableError } from "../services/aiClient.js";
import { recordAiInteraction } from "../services/ai/audit-trail.js";
import { buildMinutesPdf, generateMeetingMinutes, loadMinutesSource } from "../services/meetingMinutes.js";

const router: IRouter = Router();
router.use(requireUser);

function parseId(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Map a ReviewMeetingError onto an HTTP status, as document-binders.ts does. */
function sendMeetingError(res: Response, e: ReviewMeetingError): void {
  const status =
    e.code === "meeting_not_found" || e.code === "document_not_found" || e.code === "not_on_agenda"
      ? 404
      : e.code === "document_not_readable"
        ? 403
        : e.code === "agenda_empty" || e.code === "agenda_too_large" || e.code === "invalid_meeting_status"
          ? 409
          : e.code === "office_conversion_unavailable"
            ? 503
            : 400;
  res.status(status).json({ error: e.code, message: e.message });
}

function auditCtx(req: Request) {
  return {
    actorId: req.session.userId ?? null,
    actorType: "user" as const,
    tenantId: req.tenantId ?? null,
    module: "workflow",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    source: "ui" as const,
  };
}

// ---------------------------------------------------------------------------
// Meetings
// ---------------------------------------------------------------------------

router.get("/", async (req: Request, res: Response) => {
  res.json({ meetings: await listMeetings(req.tenantDb!) });
});

/** Mounted before /:id so "for-document" is not parsed as an id. */
router.get("/for-document/:documentId", async (req: Request, res: Response) => {
  const documentId = parseId(req.params.documentId);
  if (documentId === null) { res.status(400).json({ error: "invalid_id" }); return; }
  res.json({ meetings: await listMeetingsForDocument(req.tenantDb!, documentId) });
});

router.get("/:id", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const meeting = await getMeeting(req.tenantDb!, id);
  if (!meeting) { res.status(404).json({ error: "meeting_not_found" }); return; }
  try {
    const agenda = await listAgenda(req.tenantDb!, id, req.session.userId!);
    res.json({ meeting, agenda });
  } catch (e) {
    if (e instanceof ReviewMeetingError) { sendMeetingError(res, e); return; }
    throw e;
  }
});

router.post("/", async (req: Request, res: Response) => {
  const { title, scheduled_at, notes } = (req.body ?? {}) as Record<string, unknown>;
  try {
    const meeting = await createMeeting(req.tenantDb!, {
      title, scheduled_at, notes, createdBy: req.session.userId!,
    });
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "review_meeting.create",
      entityType: "review_meeting",
      entityId: String(meeting.id),
      entityLabel: meeting.title,
      targetType: "review_meeting",
      targetId: meeting.id,
      after: { id: meeting.id, title: meeting.title, scheduled_at: meeting.scheduled_at },
    }).catch(() => undefined);
    res.status(201).json({ meeting });
  } catch (e) {
    if (e instanceof ReviewMeetingError) { sendMeetingError(res, e); return; }
    throw e;
  }
});

router.patch("/:id", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const before = await getMeeting(req.tenantDb!, id);
  try {
    const meeting = await updateMeeting(req.tenantDb!, id, {
      // Passed through as `undefined` when absent, so a notes-only save cannot
      // blank the title. See updateMeeting.
      ...("title" in body ? { title: body.title } : {}),
      ...("scheduled_at" in body ? { scheduled_at: body.scheduled_at } : {}),
      ...("notes" in body ? { notes: body.notes } : {}),
    });
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "review_meeting.update",
      entityType: "review_meeting",
      entityId: String(id),
      entityLabel: meeting.title,
      targetType: "review_meeting",
      targetId: id,
      before: before
        ? { title: before.title, scheduled_at: before.scheduled_at }
        : undefined,
      after: { title: meeting.title, scheduled_at: meeting.scheduled_at },
    }).catch(() => undefined);
    res.json({ meeting });
  } catch (e) {
    if (e instanceof ReviewMeetingError) { sendMeetingError(res, e); return; }
    throw e;
  }
});

router.delete("/:id", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const before = await getMeeting(req.tenantDb!, id);
  try {
    await deleteMeeting(req.tenantDb!, id);
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "review_meeting.delete",
      entityType: "review_meeting",
      entityId: String(id),
      entityLabel: before?.title ?? String(id),
      targetType: "review_meeting",
      targetId: id,
      before: before ? { id, title: before.title } : undefined,
    }).catch(() => undefined);
    res.status(204).end();
  } catch (e) {
    if (e instanceof ReviewMeetingError) { sendMeetingError(res, e); return; }
    throw e;
  }
});

// ---------------------------------------------------------------------------
// Agenda
// ---------------------------------------------------------------------------

router.post("/:id/documents", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const documentId = parseId((req.body ?? {}).document_id);
  if (documentId === null) {
    res.status(400).json({ error: "document_id is required" }); return;
  }
  try {
    await addDocumentToAgenda(req.tenantDb!, id, documentId, req.session.userId!);
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "review_meeting.agenda.add",
      entityType: "review_meeting",
      entityId: String(id),
      targetType: "document",
      targetId: documentId,
      after: { meeting_id: id, document_id: documentId },
    }).catch(() => undefined);
    const agenda = await listAgenda(req.tenantDb!, id, req.session.userId!);
    res.status(201).json({ agenda });
  } catch (e) {
    if (e instanceof ReviewMeetingError) { sendMeetingError(res, e); return; }
    throw e;
  }
});

router.delete("/:id/documents/:documentId", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  const documentId = parseId(req.params.documentId);
  if (id === null || documentId === null) {
    res.status(400).json({ error: "invalid_id" }); return;
  }
  try {
    await removeDocumentFromAgenda(req.tenantDb!, id, documentId, req.session.userId!);
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "review_meeting.agenda.remove",
      entityType: "review_meeting",
      entityId: String(id),
      targetType: "document",
      targetId: documentId,
      before: { meeting_id: id, document_id: documentId },
    }).catch(() => undefined);
    res.status(204).end();
  } catch (e) {
    if (e instanceof ReviewMeetingError) { sendMeetingError(res, e); return; }
    throw e;
  }
});

// ---------------------------------------------------------------------------
// Batch approval
// ---------------------------------------------------------------------------

/**
 * Run the meeting's agenda through the existing bulkTransition.
 *
 * Answers 200 even when every row failed, matching POST /documents/bulk/transition:
 * the per-document outcome IS the payload, and a transport-level error code
 * would hide it.
 */
router.post("/:id/batch-approve", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const targetStageId = parseId(body.target_stage_id);
  if (targetStageId === null) {
    res.status(400).json({ error: "target_stage_id is required" }); return;
  }
  const stage = await req.tenantDb!.get<{ id: number }>(
    "SELECT id FROM stages WHERE id = ?", [targetStageId],
  );
  if (!stage) { res.status(404).json({ error: "stage_not_found" }); return; }

  const assignedUserId = parseId(body.assigned_user_id);

  try {
    const result = await runBatchApproval(rawDb, req.tenantId!, req.session.userId!, id, {
      targetStageId,
      comment: typeof body.comment === "string" ? body.comment : undefined,
      assignedUserId,
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    });
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "review_meeting.batch_approve",
      entityType: "review_meeting",
      entityId: String(id),
      targetType: "review_meeting",
      targetId: id,
      after: {
        meeting_id: id,
        target_stage_id: targetStageId,
        requested: result.requested_ids.length,
        succeeded: result.succeeded,
        failed: result.failed,
      },
    }).catch(() => undefined);
    res.json(result);
  } catch (e) {
    if (e instanceof ReviewMeetingError) { sendMeetingError(res, e); return; }
    throw e;
  }
});

// ---------------------------------------------------------------------------
// Meeting workspace — per-document decisions, meeting state, AI minutes (F11)
// ---------------------------------------------------------------------------

router.patch("/:id/documents/:documentId/decision", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  const documentId = parseId(req.params.documentId);
  if (id === null || documentId === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const item = await recordDecision(req.tenantDb!, id, documentId, req.session.userId!, {
      decision: body.decision,
      decision_notes: body.decision_notes,
      conditions: body.conditions,
      discussion_summary: body.discussion_summary,
    });
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "review_meeting.decision.record",
      entityType: "review_meeting",
      entityId: String(id),
      targetType: "document",
      targetId: documentId,
      after: {
        meeting_id: id,
        document_id: documentId,
        decision: item.decision,
        conditions: item.conditions,
      },
    }).catch(() => undefined);
    res.json({ item });
  } catch (e) {
    if (e instanceof ReviewMeetingError) { sendMeetingError(res, e); return; }
    throw e;
  }
});

async function moveStatus(
  req: Request, res: Response, next: "in_progress" | "completed" | "cancelled",
): Promise<void> {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  try {
    const meeting = await setMeetingStatus(req.tenantDb!, id, next);
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: `review_meeting.${next}`,
      entityType: "review_meeting",
      entityId: String(id),
      entityLabel: meeting.title,
      targetType: "review_meeting",
      targetId: id,
      after: { meeting_status: meeting.meeting_status },
    }).catch(() => undefined);
    res.json({ meeting });
  } catch (e) {
    if (e instanceof ReviewMeetingError) { sendMeetingError(res, e); return; }
    throw e;
  }
}

router.post("/:id/start", (req, res) => moveStatus(req, res, "in_progress"));
router.post("/:id/complete", (req, res) => moveStatus(req, res, "completed"));
router.post("/:id/cancel", (req, res) => moveStatus(req, res, "cancelled"));

router.post("/:id/generate-minutes", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  try {
    const result = await generateMeetingMinutes(req.tenantDb!, id, req.session.userId!);
    // F13 — meeting minutes are an AI generation like any other, and the
    // decisions handed to the model are exactly the provenance an auditor
    // reading the minutes will want to check them against.
    void recordAiInteraction(rawDb, {
      tenantId: req.tenantId!,
      userId: req.session.userId ?? null,
      surface: "meeting_minutes",
      sessionId: id,
      userPrompt: result.userPrompt,
      systemPrompt: result.systemPrompt,
      sourceDataUsed: { review_meeting_id: id, decision_counts: result.counts },
      rawResponse: result.minutes,
      modelUsed: result.modelUsed,
      responseTimeMs: result.responseTimeMs,
    });
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "review_meeting.minutes.generate",
      entityType: "review_meeting",
      entityId: String(id),
      targetType: "review_meeting",
      targetId: id,
      after: { model_used: result.modelUsed, counts: result.counts },
    }).catch(() => undefined);
    res.json({ minutes: result.minutes, model_used: result.modelUsed, counts: result.counts });
  } catch (e) {
    if (e instanceof AiUnavailableError) {
      res.status(503).json({ error: "ai_unavailable", detail: e.message }); return;
    }
    if (e instanceof ReviewMeetingError) { sendMeetingError(res, e); return; }
    throw e;
  }
});

router.get("/:id/minutes", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  try {
    if (req.query.format === "pdf") {
      const { filename, pdf } = await buildMinutesPdf(req.tenantDb!, id, req.session.userId!);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.send(pdf);
      return;
    }
    const src = await loadMinutesSource(req.tenantDb!, id, req.session.userId!);
    res.json({
      minutes: src.meeting.ai_meeting_summary,
      generated_at: src.meeting.ai_minutes_generated_at,
      counts: src.counts,
    });
  } catch (e) {
    if (e instanceof ReviewMeetingError) { sendMeetingError(res, e); return; }
    throw e;
  }
});

// ---------------------------------------------------------------------------
// Signed batch approval / rejection (F12)
// ---------------------------------------------------------------------------

/**
 * The chair authenticates ONCE here; services/reviewMeeting.ts then captures a
 * separate, independently-verifiable signature per document. The password never
 * leaves this handler.
 */
router.post("/:id/batch-approve-signed", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const targetStageId = parseId(body.target_stage_id);
  if (targetStageId === null) { res.status(400).json({ error: "target_stage_id is required" }); return; }
  const documentIds = Array.isArray(body.document_ids)
    ? body.document_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0)
    : [];
  if (documentIds.length === 0) { res.status(400).json({ error: "document_ids is required" }); return; }
  const password = typeof body.password === "string" ? body.password : "";
  const signatureMeaning = typeof body.signature_meaning === "string" ? body.signature_meaning : "";

  const verdict = await verifySessionPassword(
    rawDb, req.sessionID, req.session.userId!, req.tenantId!, password,
  );
  if (!verdict.ok) { res.status(verdict.status).json({ error: verdict.error }); return; }

  try {
    const result = await runSignedBatchApproval(rawDb, req.tenantId!, req.session.userId!, id, {
      documentIds,
      targetStageId,
      signatureMeaning,
      signatureStatementText: typeof body.signature_statement_text === "string"
        ? body.signature_statement_text : undefined,
      comment: typeof body.comment === "string" ? body.comment : undefined,
      assignedUserId: parseId(body.assigned_user_id),
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    });
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "review_meeting.batch_approve_signed",
      entityType: "review_meeting",
      entityId: String(id),
      targetType: "review_meeting",
      targetId: id,
      after: {
        meeting_id: id,
        target_stage_id: targetStageId,
        requested: result.requested_ids.length,
        succeeded: result.succeeded,
        failed: result.failed,
        esignature_ids: result.succeeded_rows.map((r) => r.esignature_id),
      },
    }).catch(() => undefined);
    res.json(result);
  } catch (e) {
    if (e instanceof ReviewMeetingError) { sendMeetingError(res, e); return; }
    throw e;
  }
});

router.post("/:id/batch-reject", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const rawComments = body.comments;
  if (typeof rawComments !== "object" || rawComments === null || Array.isArray(rawComments)) {
    res.status(400).json({ error: "comments must be an object keyed by document id" }); return;
  }
  const comments: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawComments as Record<string, unknown>)) {
    if (typeof v === "string") comments[k] = v;
  }

  // A send-back into a signing stage still needs re-authentication; the caller
  // sends the password only when the UI knows a signature will be required.
  if (typeof body.password === "string" && body.password.length > 0) {
    const verdict = await verifySessionPassword(
      rawDb, req.sessionID, req.session.userId!, req.tenantId!, body.password,
    );
    if (!verdict.ok) { res.status(verdict.status).json({ error: verdict.error }); return; }
  }

  try {
    const result = await runMeetingBatchReject(rawDb, req.tenantId!, req.session.userId!, id, {
      comments,
      signatureMeaning: typeof body.signature_meaning === "string" ? body.signature_meaning : undefined,
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    });
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "review_meeting.batch_reject",
      entityType: "review_meeting",
      entityId: String(id),
      targetType: "review_meeting",
      targetId: id,
      after: {
        meeting_id: id,
        requested: result.requested_ids.length,
        succeeded: result.succeeded,
        failed: result.failed,
      },
    }).catch(() => undefined);
    res.json(result);
  } catch (e) {
    if (e instanceof ReviewMeetingError) { sendMeetingError(res, e); return; }
    throw e;
  }
});

export default router;
