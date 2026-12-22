/**
 * Events management — Roadmap #103.
 *
 * Mounted at /api/events (see routes/index.ts). A top-level resource rather
 * than a participant in the hand-sequenced /documents mounts, for the same
 * reason document-binders.ts, review-meetings.ts and briefs.ts are: those
 * mounts are ordered by hand so each router claims its /documents/:id/…
 * patterns before routes/documents.ts sees them, and an event is not a
 * document.
 *
 * Authorization: every handler runs behind requireUser and delegates document
 * visibility to services/events.ts, which uses the existing canRead. Managing
 * events themselves is open to any tenant user — an event is a shared planning
 * surface like a binder or a review meeting, and gating it behind tenant-admin
 * would make it useless to the medical affairs people who actually run
 * congresses.
 *
 * Nothing here decides anything about a document's approval. See the service
 * header: an event's `status` is the EVENT's state, and the readiness summary
 * is a report over the existing stages.issues_approval_code flag, not a gate.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../db/pg/index.js";
import { requireUser } from "../middleware/auth.js";
import { writeAudit } from "../services/audit.js";
import {
  EVENT_STATUSES,
  EVENT_TYPES,
  EventError,
  addDocumentToEvent,
  createEvent,
  deleteEvent,
  getEvent,
  getEventReadiness,
  listEventContent,
  listEvents,
  listEventsForDocument,
  removeDocumentFromEvent,
  updateEvent,
} from "../services/events.js";

const router: IRouter = Router();
router.use(requireUser);

function parseId(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Map an EventError onto an HTTP status, as review-meetings.ts does. */
function sendEventError(res: Response, e: EventError): void {
  const status =
    e.code === "event_not_found" || e.code === "document_not_found"
      ? 404
      : e.code === "document_not_readable"
        ? 403
        : e.code === "duplicate_name" || e.code === "event_full"
          ? 409
          : 400;
  res.status(status).json({ error: e.code, message: e.message });
}

async function handle(res: Response, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof EventError) { sendEventError(res, e); return; }
    throw e;
  }
}

function auditCtx(req: Request) {
  return {
    actorId: req.session.userId ?? null,
    actorType: "user" as const,
    tenantId: req.tenantId ?? null,
    module: "content",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    source: "ui" as const,
  };
}

// ---------------------------------------------------------------------------
// Vocabularies. Literal path, mounted BEFORE /:id so it is not swallowed.
// ---------------------------------------------------------------------------
router.get("/types", (_req: Request, res: Response) => {
  res.json({ event_types: EVENT_TYPES, statuses: EVENT_STATUSES });
});

// ---------------------------------------------------------------------------
// "Which events is this document going to?" — literal prefix, before /:id.
// ---------------------------------------------------------------------------
router.get("/for-document/:documentId", async (req: Request, res: Response) => {
  const documentId = parseId(req.params.documentId);
  if (documentId === null) { res.status(400).json({ error: "invalid_id" }); return; }
  res.json({ events: await listEventsForDocument(req.tenantDb!, documentId) });
});

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

router.get("/", async (req: Request, res: Response) => {
  res.json({
    events: await listEvents(req.tenantDb!, {
      status: typeof req.query.status === "string" ? req.query.status : undefined,
      eventType: typeof req.query.event_type === "string" ? req.query.event_type : undefined,
      search: typeof req.query.q === "string" ? req.query.q.trim() || undefined : undefined,
    }),
  });
});

router.post("/", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  await handle(res, async () => {
    const event = await createEvent(req.tenantDb!, {
      name: body.name,
      event_type: body.event_type,
      start_date: body.start_date,
      end_date: body.end_date,
      location: body.location,
      status: body.status,
      description: body.description,
      createdBy: req.session.userId!,
    });
    await writeAudit(rawDb, {
      ...auditCtx(req),
      action: "event_created",
      entityType: "event",
      entityId: event.id,
      entityLabel: event.name,
      after: event,
    });
    res.status(201).json(event);
  });
});

router.get("/:id", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const event = await getEvent(req.tenantDb!, id);
  if (!event) { res.status(404).json({ error: "event_not_found" }); return; }
  res.json(event);
});

router.put("/:id", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const body = (req.body ?? {}) as Record<string, unknown>;
  await handle(res, async () => {
    const before = await getEvent(req.tenantDb!, id);
    const event = await updateEvent(req.tenantDb!, id, body);
    await writeAudit(rawDb, {
      ...auditCtx(req),
      action: "event_updated",
      entityType: "event",
      entityId: event.id,
      entityLabel: event.name,
      before,
      after: event,
    });
    res.json(event);
  });
});

router.delete("/:id", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  await handle(res, async () => {
    const before = await getEvent(req.tenantDb!, id);
    await deleteEvent(req.tenantDb!, id);
    await writeAudit(rawDb, {
      ...auditCtx(req),
      action: "event_deleted",
      entityType: "event",
      entityId: id,
      entityLabel: before?.name ?? null,
      before,
    });
    res.status(204).end();
  });
});

// ---------------------------------------------------------------------------
// Content bundle
// ---------------------------------------------------------------------------

router.get("/:id/documents", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  await handle(res, async () => {
    res.json({ documents: await listEventContent(req.tenantDb!, id, req.session.userId!) });
  });
});

router.get("/:id/readiness", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  await handle(res, async () => {
    res.json(await getEventReadiness(req.tenantDb!, id, req.session.userId!));
  });
});

router.post("/:id/documents", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  const documentId = parseId((req.body as Record<string, unknown> | undefined)?.document_id);
  if (id === null || documentId === null) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  await handle(res, async () => {
    await addDocumentToEvent(
      req.tenantDb!, id, documentId, req.session.userId!,
      (req.body as Record<string, unknown>).role,
    );
    await writeAudit(rawDb, {
      ...auditCtx(req),
      action: "event_document_added",
      entityType: "document",
      entityId: documentId,
      after: { event_id: id, document_id: documentId },
    });
    res.status(201).json({ ok: true });
  });
});

router.delete("/:id/documents/:documentId", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  const documentId = parseId(req.params.documentId);
  if (id === null || documentId === null) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  await handle(res, async () => {
    await removeDocumentFromEvent(req.tenantDb!, id, documentId, req.session.userId!);
    await writeAudit(rawDb, {
      ...auditCtx(req),
      action: "event_document_removed",
      entityType: "document",
      entityId: documentId,
      before: { event_id: id, document_id: documentId },
    });
    res.status(204).end();
  });
});

export default router;
