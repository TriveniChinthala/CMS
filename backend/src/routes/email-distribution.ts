/**
 * Approved Email distribution — Roadmap #102.
 *
 * Mounted at /api/email-distribution (see routes/index.ts). A top-level
 * resource rather than a participant in the hand-sequenced /documents mounts,
 * for the same reason document-binders.ts, review-meetings.ts, briefs.ts and
 * events.ts are: a distribution list is not a document. The two
 * document-scoped reads (a document's send history) are namespaced under this
 * router rather than added to that ordering.
 *
 * AUTHORIZATION. Every handler runs behind requireUser. Managing lists is open
 * to any tenant user, as binders and review meetings are — an audience is a
 * shared working object, and gating it behind tenant-admin would put it out of
 * reach of the people who run campaigns.
 *
 * SENDING is different, and is gated twice:
 *   * the caller must be able to READ the document (canRead), so a send cannot
 *     be used to discover material, and
 *   * the DOCUMENT must be approved, which is enforced in
 *     services/emailDistribution.ts by the existing isDocumentEligible — the
 *     same predicate the CRM push and the Distribution workspace use, not a
 *     new rule invented here.
 *
 * READING A SEND LOG is gated on the same canRead as the document behind it.
 * Tenant scoping alone would not be enough: the log holds the exact message
 * delivered to each named address, so a user who cannot open a document must
 * not be able to read its recipient list or its delivered HTML by guessing a
 * send id.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../db/pg/index.js";
import { requireUser } from "../middleware/auth.js";
import { writeAudit } from "../services/audit.js";
import { resolveEffectiveRoles } from "../services/delegation.js";
import { canRead, type DocumentRow } from "../services/document.js";
import {
  EmailDistributionError,
  addRecipients,
  createDistributionList,
  deleteDistributionList,
  getDistributionList,
  getSentEmail,
  listDistributionLists,
  listRecipients,
  listSendRecipients,
  listSendsForDocument,
  removeRecipient,
  sendApprovedEmail,
  updateDistributionList,
} from "../services/emailDistribution.js";

const router: IRouter = Router();
router.use(requireUser);

function parseId(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Map an EmailDistributionError onto a status.
 *
 * `document_not_approved` and `module_not_approved` are 409, not 403: the
 * caller is permitted to do this, the MATERIAL is not ready. A 403 would send
 * an author to their administrator about a permissions problem they do not
 * have.
 */
function sendDistError(res: Response, e: EmailDistributionError): void {
  const status =
    e.code === "list_not_found" || e.code === "recipient_not_found"
      || e.code === "document_not_found"
      ? 404
      : e.code === "document_not_approved" || e.code === "module_not_approved"
        || e.code === "promotional_needs_crm"
        || e.code === "duplicate_name" || e.code === "list_full"
        ? 409
        : 400;
  res.status(status).json({ error: e.code, message: e.message, details: e.details });
}

async function handle(res: Response, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof EmailDistributionError) { sendDistError(res, e); return; }
    throw e;
  }
}

function auditCtx(req: Request) {
  return {
    actorId: req.session.userId ?? null,
    actorType: "user" as const,
    tenantId: req.tenantId ?? null,
    module: "distribution",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    source: "ui" as const,
  };
}

/**
 * Read gate on the DOCUMENT behind a send.
 *
 * The send log holds the exact message delivered to each named address, so it
 * is at least as sensitive as the document itself. Tenant scoping alone is not
 * enough here: a user who cannot open a document must not be able to read its
 * recipient list or the HTML that went out, which they otherwise could by
 * guessing a send id.
 */
async function requireReadableSend(
  req: Request, res: Response, sendId: number,
): Promise<boolean> {
  const row = await req.tenantDb!.get<{ document_id: number }>(
    "SELECT document_id FROM email_sends WHERE id = ?", [sendId],
  );
  if (!row) { res.status(404).json({ error: "send_not_found" }); return false; }
  return requireReadableDocument(req, res, row.document_id);
}

/** Read gate on a document — a send must not be a way to discover material. */
async function requireReadableDocument(
  req: Request, res: Response, documentId: number,
): Promise<boolean> {
  const tdb = req.tenantDb!;
  const doc = await tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [documentId]);
  if (!doc) { res.status(404).json({ error: "document_not_found" }); return false; }
  const { effectiveRoleIds } = await resolveEffectiveRoles(tdb, req.session.userId!);
  if (!(await canRead(tdb, effectiveRoleIds, doc, req.session.userId!))) {
    res.status(403).json({ error: "forbidden" });
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Document-scoped reads. Literal prefix, mounted BEFORE /lists/:id so the
// router's own patterns cannot shadow them.
// ---------------------------------------------------------------------------

router.get("/documents/:documentId/sends", async (req: Request, res: Response) => {
  const documentId = parseId(req.params.documentId);
  if (documentId === null) { res.status(400).json({ error: "invalid_id" }); return; }
  if (!(await requireReadableDocument(req, res, documentId))) return;
  res.json({ sends: await listSendsForDocument(req.tenantDb!, documentId) });
});

router.get("/sends/:sendId/recipients", async (req: Request, res: Response) => {
  const sendId = parseId(req.params.sendId);
  if (sendId === null) { res.status(400).json({ error: "invalid_id" }); return; }
  if (!(await requireReadableSend(req, res, sendId))) return;
  res.json({ recipients: await listSendRecipients(req.tenantDb!, sendId) });
});

/** The exact message that was delivered, as snapshotted at send time. */
router.get("/sends/:sendId/content", async (req: Request, res: Response) => {
  const sendId = parseId(req.params.sendId);
  if (sendId === null) { res.status(400).json({ error: "invalid_id" }); return; }
  if (!(await requireReadableSend(req, res, sendId))) return;
  const content = await getSentEmail(req.tenantDb!, sendId);
  if (!content) { res.status(404).json({ error: "send_not_found" }); return; }
  res.json(content);
});

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------

router.get("/lists", async (req: Request, res: Response) => {
  res.json({ lists: await listDistributionLists(req.tenantDb!) });
});

router.post("/lists", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  await handle(res, async () => {
    const list = await createDistributionList(req.tenantDb!, {
      name: body.name,
      description: body.description,
      createdBy: req.session.userId!,
    });
    await writeAudit(rawDb, {
      ...auditCtx(req),
      action: "email_distribution_list_created",
      entityType: "email_distribution_list",
      entityId: list.id,
      entityLabel: list.name,
      after: list,
    });
    res.status(201).json(list);
  });
});

router.get("/lists/:id", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const list = await getDistributionList(req.tenantDb!, id);
  if (!list) { res.status(404).json({ error: "list_not_found" }); return; }
  res.json({ ...list, recipients: await listRecipients(req.tenantDb!, id) });
});

router.put("/lists/:id", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  await handle(res, async () => {
    res.json(await updateDistributionList(req.tenantDb!, id, (req.body ?? {}) as Record<string, unknown>));
  });
});

router.delete("/lists/:id", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  await handle(res, async () => {
    const before = await getDistributionList(req.tenantDb!, id);
    await deleteDistributionList(req.tenantDb!, id);
    await writeAudit(rawDb, {
      ...auditCtx(req),
      action: "email_distribution_list_deleted",
      entityType: "email_distribution_list",
      entityId: id,
      entityLabel: before?.name ?? null,
      before,
    });
    res.status(204).end();
  });
});

// ---------------------------------------------------------------------------
// Recipients
// ---------------------------------------------------------------------------

router.post("/lists/:id/recipients", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const body = (req.body ?? {}) as Record<string, unknown>;
  // A batch, because that is how audiences are built — a paste from a
  // spreadsheet. A single address is accepted as a one-element batch.
  const entries = Array.isArray(body.recipients)
    ? (body.recipients as Array<{ email: unknown; display_name?: unknown }>)
    : body.email !== undefined
      ? [{ email: body.email, display_name: body.display_name }]
      : null;
  if (entries === null) {
    res.status(400).json({ error: "invalid_request", message: "recipients[] or email required." });
    return;
  }
  await handle(res, async () => {
    const result = await addRecipients(req.tenantDb!, id, entries);
    // Per-address outcomes rather than a whole-batch failure: a 400 on a
    // 500-address paste with no indication of which row is wrong is unusable.
    res.status(201).json({
      added: result.added,
      duplicates: result.duplicates,
      invalid: result.invalid,
    });
  });
});

router.delete("/lists/:id/recipients/:recipientId", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  const recipientId = parseId(req.params.recipientId);
  if (id === null || recipientId === null) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  await handle(res, async () => {
    await removeRecipient(req.tenantDb!, id, recipientId);
    res.status(204).end();
  });
});

// ---------------------------------------------------------------------------
// Send
// ---------------------------------------------------------------------------

router.post("/send", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const documentId = parseId(body.document_id);
  const listId = parseId(body.list_id);
  if (documentId === null || listId === null) {
    res.status(400).json({ error: "invalid_request" });
    return;
  }
  if (!(await requireReadableDocument(req, res, documentId))) return;

  await handle(res, async () => {
    const result = await sendApprovedEmail(rawDb, req.tenantId!, {
      documentId,
      listId,
      userId: req.session.userId!,
      subject: typeof body.subject === "string" ? body.subject : undefined,
    });
    await writeAudit(rawDb, {
      ...auditCtx(req),
      action: "approved_email_sent",
      entityType: "document",
      entityId: documentId,
      after: {
        send_id: result.sendId,
        list_id: result.listId,
        subject: result.subject,
        recipient_count: result.recipientCount,
        sent: result.sent,
        failed: result.failed,
      },
      result: result.failed === 0 ? "success" : "partial",
    });
    res.status(201).json(result);
  });
});

export default router;
