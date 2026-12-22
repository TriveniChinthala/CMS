import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../db/pg/index.js";
import { requireUser } from "../middleware/auth.js";
import { sendNotification } from "../services/notifications.js";
import { isTenantAdmin, isDocumentWithdrawn } from "../services/document.js";
import { writeAudit } from "../services/audit.js";
const router: IRouter = Router();
router.use(requireUser);

interface DownloadRequestRow {
  id: number;
  document_id: number;
  requester_id: number;
  reason: string;
  status: "pending" | "approved" | "denied";
  approver_id: number | null;
  denial_reason: string | null;
  approved_at: string | null;
  expires_at: string | null;
  created_at: string;
  asset_id: number | null;
}

interface DocumentRow {
  id: number;
  document_number: string;
  title: string;
  created_by: number;
  current_stage_id: number;
}

interface UserRow {
  id: number;
  name: string;
  email: string;
}

// ---------------------------------------------------------------------------
// GET /api/download-requests/approvals
// Returns pending download requests on documents the current user created.
// Includes requester_role for display in the approval UI.
// ---------------------------------------------------------------------------
router.get("/download-requests/approvals", async (req: Request, res: Response) => {
  const userId = req.session.userId!;

  const rows = await req.tenantDb!.all<{
    id: number;
    document_id: number;
    document_number: string;
    document_title: string;
    requester_id: number;
    requester_name: string;
    requester_email: string;
    requester_role: string | null;
    reason: string;
    status: string;
    created_at: string;
    asset_id: number | null;
    asset_file_name: string | null;
  }>(
    // CMS-74: surface which file is being requested — the approver is granting
    // access to one specific asset, not "the document" in the abstract.
    // asset_id NULL means a legacy document-wide request (pre-dates per-asset
    // scoping); asset_file_name stays NULL for those.
    `SELECT dr.id, dr.document_id, d.document_number, d.title AS document_title,
            dr.requester_id, u.name AS requester_name, u.email AS requester_email,
            (SELECT r.name FROM roles r
               JOIN user_roles ur ON ur.role_id = r.id
              WHERE ur.user_id = dr.requester_id LIMIT 1) AS requester_role,
            dr.reason, dr.status, dr.created_at,
            dr.asset_id, ast.file_name AS asset_file_name
     FROM download_requests dr
     JOIN documents d ON d.id = dr.document_id
     JOIN users u ON u.id = dr.requester_id
     LEFT JOIN assets ast ON ast.id = dr.asset_id
     WHERE d.created_by = ? AND dr.status = 'pending'
     ORDER BY dr.created_at ASC`,
    [userId],
  );

  res.json(rows);
});

// ---------------------------------------------------------------------------
// GET /api/download-requests/my-requests
// Returns current user's most recent download request per document.
// Returns: Record<documentId, RequestRow>
// ---------------------------------------------------------------------------
router.get("/download-requests/my-requests", async (req: Request, res: Response) => {
  const userId = req.session.userId!;

  const rows = await req.tenantDb!.all<{
    id: number;
    document_id: number;
    status: string;
    reason: string;
    denial_reason: string | null;
    approved_at: string | null;
    expires_at: string | null;
    created_at: string;
  }>(
    `SELECT id, document_id, status, reason, denial_reason, approved_at, expires_at, created_at
     FROM download_requests
     WHERE requester_id = ?
     ORDER BY created_at DESC`,
    [userId],
  );

  // Return as a map keyed by document_id (most recent per doc wins)
  const map: Record<number, (typeof rows)[number]> = {};
  for (const r of rows) {
    if (!map[r.document_id]) map[r.document_id] = r;
  }

  res.json(map);
});

// ---------------------------------------------------------------------------
// PATCH /api/download-requests/:id/approve
// Document creator approves the request — grants a 24 h download window.
// ---------------------------------------------------------------------------
router.patch("/download-requests/:id/approve", async (req: Request, res: Response) => {
  const requestId = Number(req.params.id);
  const userId = req.session.userId!;

  const dr = await req.tenantDb!.get<DownloadRequestRow>(
    "SELECT * FROM download_requests WHERE id = ?",
    [requestId],
  );
  if (!dr) { res.status(404).json({ error: "not_found" }); return; }
  if (dr.status !== "pending") { res.status(409).json({ error: "already_resolved" }); return; }

  const doc = await req.tenantDb!.get<DocumentRow>(
    "SELECT id, document_number, title, created_by, current_stage_id FROM documents WHERE id = ?",
    [dr.document_id],
  );
  if (!doc) { res.status(404).json({ error: "document_not_found" }); return; }
  if (doc.created_by !== userId) { res.status(403).json({ error: "forbidden" }); return; }
  if (await isDocumentWithdrawn(req.tenantDb!, doc)) {
    res.status(403).json({ error: "withdrawn" }); return;
  }

  const now = new Date().toISOString();
  const expires = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

  await req.tenantDb!.run(
    `UPDATE download_requests
     SET status = 'approved', approver_id = ?, approved_at = ?, expires_at = ?
     WHERE id = ?`,
    [userId, now, expires, requestId],
  );

  const approver = await req.tenantDb!.get<UserRow>("SELECT name FROM users WHERE id = ?", [userId]);

  // CMS-83: audit the approval.
  void writeAudit(rawDb, {
    actorId: userId,
    actorType: "user",
    action: "download_request.approve",
    targetType: "download_request",
    targetId: requestId,
    before: { status: dr.status },
    after: {
      tenant_id: req.tenantId,
      document_id: dr.document_id,
      asset_id: dr.asset_id,
      requester_id: dr.requester_id,
      expires_at: expires,
    },
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  }).catch((err) => {
    req.log.warn({ err: (err as Error).message, requestId }, "audit write failed");
  });

  await sendNotification({
    tenant_id: req.session.tenantId!,
    event_type: "download_request_approved",
    document_id: dr.document_id,
    recipient_user_ids: [dr.requester_id],
    context: {
      document_number: doc.document_number,
      document_title: doc.title,
      actor_name: approver?.name ?? "the document owner",
      expires_at: expires,
    },
  }).catch(() => { /* best effort */ });

  res.json({ ok: true, expires_at: expires });
});

// ---------------------------------------------------------------------------
// PATCH /api/download-requests/:id/deny
// Document creator denies the request.
// ---------------------------------------------------------------------------
router.patch("/download-requests/:id/deny", async (req: Request, res: Response) => {
  const requestId = Number(req.params.id);
  const userId = req.session.userId!;

  const body = req.body as { denial_reason?: string };
  const denialReason = (body?.denial_reason ?? "").trim();
  if (!denialReason) {
    res.status(400).json({ error: "denial_reason_required" }); return;
  }

  const dr = await req.tenantDb!.get<DownloadRequestRow>(
    "SELECT * FROM download_requests WHERE id = ?",
    [requestId],
  );
  if (!dr) { res.status(404).json({ error: "not_found" }); return; }
  if (dr.status !== "pending") { res.status(409).json({ error: "already_resolved" }); return; }

  const doc = await req.tenantDb!.get<DocumentRow>(
    "SELECT id, document_number, title, created_by, current_stage_id FROM documents WHERE id = ?",
    [dr.document_id],
  );
  if (!doc) { res.status(404).json({ error: "document_not_found" }); return; }
  if (doc.created_by !== userId) { res.status(403).json({ error: "forbidden" }); return; }
  if (await isDocumentWithdrawn(req.tenantDb!, doc)) {
    res.status(403).json({ error: "withdrawn" }); return;
  }

  await req.tenantDb!.run(
    `UPDATE download_requests SET status = 'denied', approver_id = ?, denial_reason = ? WHERE id = ?`,
    [userId, denialReason, requestId],
  );

  const approver = await req.tenantDb!.get<UserRow>("SELECT name FROM users WHERE id = ?", [userId]);

  // CMS-83: audit the denial.
  void writeAudit(rawDb, {
    actorId: userId,
    actorType: "user",
    action: "download_request.deny",
    targetType: "download_request",
    targetId: requestId,
    before: { status: dr.status },
    after: {
      tenant_id: req.tenantId,
      document_id: dr.document_id,
      asset_id: dr.asset_id,
      requester_id: dr.requester_id,
      denial_reason: denialReason,
    },
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  }).catch((err) => {
    req.log.warn({ err: (err as Error).message, requestId }, "audit write failed");
  });

  await sendNotification({
    tenant_id: req.session.tenantId!,
    event_type: "download_request_denied",
    document_id: dr.document_id,
    recipient_user_ids: [dr.requester_id],
    context: {
      document_number: doc.document_number,
      document_title: doc.title,
      actor_name: approver?.name ?? "the document owner",
      denial_reason: denialReason,
    },
  }).catch(() => { /* best effort */ });

  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// GET /api/download-requests/:id/download?assetId=:assetId
// Time-windowed download endpoint — validates the download_request is approved
// and non-expired, then redirects to the asset file stream.
// Tied to the requesting user only (requester_id check).
// ---------------------------------------------------------------------------
router.get("/download-requests/:id/download", async (req: Request, res: Response) => {
  const requestId = Number(req.params.id);
  const assetId = Number(req.query.assetId);
  const userId = req.session.userId!;

  if (!assetId || isNaN(assetId)) {
    res.status(400).json({ error: "assetId_required" }); return;
  }

  const dr = await req.tenantDb!.get<DownloadRequestRow>(
    "SELECT * FROM download_requests WHERE id = ?",
    [requestId],
  );
  if (!dr) { res.status(404).json({ error: "not_found" }); return; }
  if (dr.requester_id !== userId) { res.status(403).json({ error: "forbidden" }); return; }
  if (dr.status !== "approved") {
    const code = dr.status === "pending" ? "pending_request" : "denied_request";
    res.status(403).json({ error: code }); return;
  }
  if (dr.expires_at && new Date(dr.expires_at) < new Date()) {
    res.status(403).json({ error: "download_access_expired" }); return;
  }
  // CMS-74: this request was approved for one asset (asset_id NULL = legacy
  // document-wide grant). Reject an assetId that doesn't match — otherwise the
  // query string alone would let someone swap in a sibling file's id and reuse
  // an unrelated approval.
  if (dr.asset_id != null && dr.asset_id !== assetId) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  // Redirect to asset file endpoint — the gate there will find the approved request.
  res.redirect(`/api/assets/${assetId}/file?variant=original`);
});

// ---------------------------------------------------------------------------
// GET /api/download-requests/access-log/:documentId
// Access log for a document — all requests. Visible to creator + tenant admin.
// Includes requester_role for display in the access log table.
// ---------------------------------------------------------------------------
router.get("/download-requests/access-log/:documentId", async (req: Request, res: Response) => {
  const docId = Number(req.params.documentId);
  const userId = req.session.userId!;
  const tdb = req.tenantDb!;

  const doc = await req.tenantDb!.get<DocumentRow>(
    "SELECT id, document_number, title, created_by FROM documents WHERE id = ?",
    [docId],
  );
  if (!doc) { res.status(404).json({ error: "not_found" }); return; }

  const isCreator = doc.created_by === userId;
  const userRoleIdRows = await tdb.all<{ role_id: number }>(
    "SELECT role_id FROM user_roles WHERE user_id = ?", [userId],
  );
  const userRoleIds = userRoleIdRows.map((r) => r.role_id);
  const isAdmin = await isTenantAdmin(tdb, userRoleIds);
  if (!isCreator && !isAdmin) {
    res.status(403).json({ error: "forbidden" }); return;
  }

  const rows = await tdb.all<{
    id: number;
    requester_id: number;
    requester_name: string;
    requester_email: string;
    requester_role: string | null;
    reason: string;
    status: string;
    denial_reason: string | null;
    approved_at: string | null;
    expires_at: string | null;
    created_at: string;
    approver_name: string | null;
    asset_id: number | null;
    asset_file_name: string | null;
  }>(
    `SELECT dr.id, dr.requester_id, u.name AS requester_name, u.email AS requester_email,
            (SELECT r.name FROM roles r
               JOIN user_roles ur ON ur.role_id = r.id
              WHERE ur.user_id = dr.requester_id LIMIT 1) AS requester_role,
            dr.reason, dr.status, dr.denial_reason, dr.approved_at, dr.expires_at, dr.created_at,
            a.name AS approver_name,
            dr.asset_id, ast.file_name AS asset_file_name
     FROM download_requests dr
     JOIN users u ON u.id = dr.requester_id
     LEFT JOIN users a ON a.id = dr.approver_id
     LEFT JOIN assets ast ON ast.id = dr.asset_id
     WHERE dr.document_id = ?
     ORDER BY dr.created_at DESC`,
    [docId],
  );

  res.json(rows);
});

export default router;
