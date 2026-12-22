import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import multer from "multer";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { fileTypeFromBuffer } from "file-type";
import { requireUser } from "../middleware/auth.js";
import { db } from "../db/pg/index.js";
import { config } from "../config/env.js";
import { UPLOADS_ROOT } from "../services/assetStorage.js";
import { sendRawEmail } from "../services/notifications.js";
import { logger } from "../lib/logger.js";

const router: IRouter = Router();

router.use(requireUser);

const ISSUE_TYPES = new Set(["bug", "feature", "other"]);

// Screenshot attachment: images only, 5 MB cap.
const SCREENSHOT_MAX_BYTES = 5 * 1024 * 1024;
const SCREENSHOT_MIMES: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: SCREENSHOT_MAX_BYTES, files: 1 },
});

const ISSUE_LABELS: Record<string, string> = {
  bug: "Bug",
  feature: "Feature Request",
  other: "Other",
};

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ---------------------------------------------------------------------------
// POST /api/support-requests
// multipart/form-data (or JSON when no screenshot):
//   fields: issue_type ('bug'|'feature'|'other'), message, subject?, page_url?
//   file:   screenshot? (png/jpeg/webp/gif, max 5 MB)
// Submitter identity (name/email/roles/tenant) is resolved server-side from
// the session — never trusted from the client. The row is stored FIRST so
// nothing is lost if the email send fails; email is best-effort.
// ---------------------------------------------------------------------------
router.post("/", upload.single("screenshot"), async (req: Request, res: Response) => {
  const body = req.body as Record<string, unknown>;

  const issueType = typeof body.issue_type === "string" ? body.issue_type : "";
  if (!ISSUE_TYPES.has(issueType)) {
    res.status(400).json({ error: "invalid_issue_type" }); return;
  }
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message) {
    res.status(400).json({ error: "message_required" }); return;
  }
  const subject =
    typeof body.subject === "string" && body.subject.trim()
      ? body.subject.trim().slice(0, 200)
      : null;
  const pageUrl =
    typeof body.page_url === "string" && body.page_url.trim()
      ? body.page_url.trim().slice(0, 500)
      : null;

  const tdb = req.tenantDb!;
  const tenantId = req.tenantId!;
  const userId = req.session.userId!;

  // Optional screenshot — images only.
  const file = req.file;
  let screenshotRelPath: string | null = null;
  let screenshotName: string | null = null;
  let screenshotMime: string | null = null;
  let screenshotAbsPath: string | null = null;
  if (file) {
    const ext = SCREENSHOT_MIMES[file.mimetype];
    if (!ext) {
      res.status(415).json({ error: "screenshot_must_be_image" }); return;
    }
    // Magic-byte sniff — the declared mimetype is client-controlled.
    const sniffed = await fileTypeFromBuffer(file.buffer);
    if (!sniffed || !SCREENSHOT_MIMES[sniffed.mime]) {
      res.status(415).json({ error: "screenshot_must_be_image" }); return;
    }
    const dir = path.join(UPLOADS_ROOT, "support", String(tenantId));
    fs.mkdirSync(dir, { recursive: true });
    const fname = `${Date.now()}-${crypto.randomBytes(6).toString("hex")}${SCREENSHOT_MIMES[sniffed.mime]}`;
    screenshotAbsPath = path.join(dir, fname);
    fs.writeFileSync(screenshotAbsPath, file.buffer);
    screenshotRelPath = path.join("support", String(tenantId), fname);
    screenshotName = (file.originalname || `screenshot${ext}`).slice(0, 200);
    screenshotMime = sniffed.mime;
  }

  // Server-side identity — session/DB, never the request body.
  const user = await tdb.get<{ name: string; email: string }>(
    "SELECT name, email FROM users WHERE id = ?",
    [userId],
  );
  if (!user) { res.status(401).json({ error: "unauthenticated" }); return; }
  const roles = await tdb.all<{ name: string }>(
    `SELECT r.name FROM user_roles ur JOIN roles r ON r.id = ur.role_id
      WHERE ur.user_id = ?`,
    [userId],
  );
  const tenant = (await db.get("SELECT name, slug FROM tenants WHERE id = ?", [tenantId])) as
    | { name: string; slug: string }
    | undefined;

  // 1. Store first — the record survives even if email fails.
  let result;
  try {
    result = await tdb.run(
      `INSERT INTO support_requests
         (user_id, issue_type, subject, message, page_url,
          screenshot_path, screenshot_name, screenshot_mime)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [userId, issueType, subject, message, pageUrl,
       screenshotRelPath, screenshotName, screenshotMime],
    );
  } catch (e) {
    // Don't leave an orphaned screenshot on disk if the row insert fails.
    if (screenshotAbsPath) {
      try { fs.unlinkSync(screenshotAbsPath); } catch { /* ignore */ }
    }
    throw e;
  }

  // 2. Resolve the central inbox: tenant setting, fallback to env var.
  const settings = await tdb.get<{ support_request_email: string | null }>(
    "SELECT support_request_email FROM tenant_settings",
    [],
  );
  
  const inbox =
    settings?.support_request_email?.trim() ||
    config.supportRequestEmail ||
    null;  
 
  let emailStatus: "sent" | "failed" | "no_inbox_configured" = "no_inbox_configured";
  if (inbox) {
    const typeLabel = ISSUE_LABELS[issueType] ?? issueType;
    const emailSubject = `[Sciagen CMS][${typeLabel}] ${subject ?? message.slice(0, 60)}`;
    const rows: Array<[string, string]> = [
      ["Submitted by", `${user.name} <${user.email}>`],
      ["Role(s)", roles.map((r) => r.name).join(", ") || "—"],
      ["Tenant", tenant ? `${tenant.name} (${tenant.slug})` : String(tenantId)],
      ["Issue type", typeLabel],
      ["Page URL", pageUrl ?? "—"],
      ["Screenshot", screenshotName ? `${screenshotName} (attached)` : "—"],
      ["Submitted at", new Date().toISOString()],
    ];
    const html = `
      <div style="font-family:Arial,sans-serif;font-size:14px;color:#1a1a2e;max-width:640px">
        <h2 style="font-size:16px;margin:0 0 12px">Support request${subject ? `: ${escapeHtml(subject)}` : ""}</h2>
        <table cellpadding="4" style="border-collapse:collapse;font-size:13px">
          ${rows
            .map(
              ([k, v]) =>
                `<tr><td style="color:#666;padding-right:12px;vertical-align:top">${k}</td><td>${escapeHtml(v)}</td></tr>`,
            )
            .join("")}
        </table>
        <h3 style="font-size:13px;margin:16px 0 6px">Message</h3>
        <div style="white-space:pre-wrap;border:1px solid #e2e2ea;border-radius:6px;padding:10px;background:#fafafc">${escapeHtml(message)}</div>
      </div>`;

    // Best-effort — the stored row is the source of truth.
    
    const sent = await sendRawEmail({
      to: inbox,
      tenantId: tenantId,
      eventKey: 'support_requests',
      subject: emailSubject,
      html,
      tdb,
      ...(file && screenshotName
        ? {
            attachments: [
              {
                filename: screenshotName,
                content: file.buffer,
                contentType: screenshotMime ?? undefined,
              },
            ],
          }
        : {}),
    });
    emailStatus = sent.sent ? "sent" : "failed";
    if (!sent.sent) {
      logger.error(
        { err: sent.error, supportRequestId: result.lastInsertRowid, inbox },
        "support-requests: email send failed (row stored)",
      );
    }
  }

  res.status(201).json({
    ok: true,
    id: Number(result.lastInsertRowid),
    email_status: emailStatus,
  });
});

// Surface multer errors (oversized screenshot) cleanly.
router.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (err instanceof multer.MulterError) {
    if (err.code === "LIMIT_FILE_SIZE") {
      res.status(413).json({ error: "screenshot_too_large", max_bytes: SCREENSHOT_MAX_BYTES });
      return;
    }
    res.status(400).json({ error: "upload_error", code: err.code });
    return;
  }
  next(err);
});

export default router;
