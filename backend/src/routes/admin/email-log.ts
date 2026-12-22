/**
 * Step 15 — Admin Email Log viewer (Scope A)
 *
 * Reads from `email_log`. Tenant-scoped via req.tenantDb. Includes:
 *   GET  /api/admin/email-log         — list with simple filters
 *   GET  /api/admin/email-log/:id     — full row including body_html
 *   GET  /api/admin/email-log/templates — registry metadata for the
 *                                          placeholder Email Templates page.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { TEMPLATE_REGISTRY } from "../../services/notifications.js";

const router: IRouter = Router();

interface EmailLogRow {
  id: number;
  event_type: string;
  document_id: number | null;
  recipient_user_id: number | null;
  recipient_name_snapshot: string;
  recipient_email_snapshot: string;
  subject: string;
  status: string;
  sent_at: string;
  document_number: string | null;
  document_title: string | null;
}

// GET /api/admin/email-log/templates  — metadata for the placeholder page
router.get("/templates", (_req: Request, res: Response) => {
  res.json({ templates: TEMPLATE_REGISTRY });
});

// GET /api/admin/email-log  — list (newest first)
router.get("/", async (req: Request, res: Response) => {
  const where: string[] = [];
  const params: unknown[] = [];

  const event = typeof req.query.event_type === "string" ? req.query.event_type.trim() : "";
  if (event) { where.push("el.event_type = ?"); params.push(event); }

  const docId = Number(req.query.document_id);
  if (Number.isFinite(docId) && docId > 0) { where.push("el.document_id = ?"); params.push(docId); }

  const status = typeof req.query.status === "string" ? req.query.status.trim() : "";
  if (status) { where.push("el.status = ?"); params.push(status); }

  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

  // tenantDb auto-injects tenant_id predicates. Scalar subqueries for
  // FK lookups per the tenantDb LEFT-JOIN constraint (documents may be
  // NULL when event_type is non-document-scoped in the future).
  const rows = await req.tenantDb!.all<EmailLogRow>(
    `SELECT
       el.id, el.event_type, el.document_id, el.recipient_user_id,
       el.recipient_name_snapshot, el.recipient_email_snapshot,
       el.subject, el.status, el.sent_at,
       (SELECT d.document_number FROM documents d WHERE d.id = el.document_id) AS document_number,
       (SELECT d.title           FROM documents d WHERE d.id = el.document_id) AS document_title
     FROM email_log el
     ${whereSql}
     ORDER BY el.sent_at DESC, el.id DESC
     LIMIT 200`,
    params,
  );

  res.json({ count: rows.length, emails: rows });
});

// GET /api/admin/email-log/:id  — single row incl. body_html + parsed context
router.get("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }

  const row = await req.tenantDb!.get<{
    id: number;
    event_type: string;
    document_id: number | null;
    recipient_user_id: number | null;
    recipient_name_snapshot: string;
    recipient_email_snapshot: string;
    subject: string;
    body_html: string;
    outbox_file_path: string | null;
    context_json: string;
    status: string;
    error: string | null;
    sent_at: string;
    document_number: string | null;
    document_title: string | null;
  }>(
    `SELECT
       el.*,
       (SELECT d.document_number FROM documents d WHERE d.id = el.document_id) AS document_number,
       (SELECT d.title           FROM documents d WHERE d.id = el.document_id) AS document_title
     FROM email_log el
     WHERE el.id = ?`,
    [id],
  );
  if (!row) { res.status(404).json({ error: "not_found" }); return; }

  let context: unknown = {};
  try { context = JSON.parse(row.context_json); } catch { /* leave as {} */ }

  res.json({
    ...row,
    context,
    context_json: undefined,
  });
});

export default router;
