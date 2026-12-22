import type { Request, Response, NextFunction } from "express";
import { db } from "../db/pg/index";
import {
  writeAudit,
  auditRequestStore,
  hashSessionId,
  type AuditEntry,
} from "../services/audit";
import { writeError } from "../services/errorLog";

const SKIP_PREFIXES = [
  "/api/health",
  "/api/auth/me",
];

const SKIP_PATH_RE = /\/(audit-log|error-log)(\/|$)/;

const SENSITIVE_GET_RE = /\/(download|original|impersonate)(\/|$)/i;

function pathOf(req: Request): string {
  const raw = req.originalUrl || req.url || req.path || "";
  return raw.split("?")[0];
}

export function deriveAuditMeta(method: string, path: string): { action: string; module: string; entityType: string | null } {
  const p = path.replace(/^\/api/, "") || "/";
  const segs = p.split("/").filter(Boolean);
  const m = method.toUpperCase();
  const verb =
    m === "POST" ? "create" :
    m === "PUT" || m === "PATCH" ? "update" :
    m === "DELETE" ? "delete" :
    m.toLowerCase();

  let module = segs[0] || "http";
  if (segs[0] === "admin" && segs[1]) module = segs[1];
  else if (segs[0] === "platform" && segs[1]) module = segs[1];
  else if (segs[0] === "auth") module = "auth";

  let entityType: string | null = segs[0] === "admin" || segs[0] === "platform"
    ? segs[1] ?? segs[0]
    : segs[0] ?? null;
  if (entityType === "lifecycles" || entityType === "workflows") entityType = "workflow";

  const idSeg = segs.find((s, i) => i > 0 && /^\d+$/.test(s));
  const action = `${(entityType || "http").replace(/-/g, "_")}.${idSeg && m === "POST" && segs[segs.length - 1] !== idSeg ? segs[segs.length - 1] : verb}`;
  return { action, module, entityType };
}

function shouldCapture(req: Request, res: Response): boolean {
  const path = pathOf(req);
  if (!path.startsWith("/api")) return false;
  if (SKIP_PREFIXES.some((p) => path === p || path.startsWith(p + "/"))) return false;
  if (SKIP_PATH_RE.test(path)) return false;
  const method = req.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return SENSITIVE_GET_RE.test(path);
  }
  return method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
}

async function actorSnapshots(req: Request): Promise<Pick<AuditEntry, "actorUsername" | "actorDisplayName" | "actorRole">> {
  try {
    if (req.session?.userType === "admin" && req.session.adminId) {
      const admin = (await db.get(
        "SELECT email, name FROM super_admins WHERE id = ?",
        [req.session.adminId],
      )) as { email: string; name: string } | undefined;
      return {
        actorUsername: admin?.email ?? null,
        actorDisplayName: admin?.name ?? null,
        actorRole: "super-admin",
      };
    }
    if (req.session?.userType === "user" && req.session.userId && req.session.tenantId) {
      const user = (await db.get(
        "SELECT email, name, display_name FROM users WHERE id = ?",
        [req.session.userId],
      )) as { email: string; name: string; display_name: string | null } | undefined;
      const role = (await db.get(
        `SELECT r.slug FROM user_roles ur JOIN roles r ON r.id = ur.role_id
          WHERE ur.user_id = ? AND ur.tenant_id = ?
          ORDER BY r.is_system DESC, r.slug LIMIT 1`,
        [req.session.userId, req.session.tenantId],
      )) as { slug: string } | undefined;
      return {
        actorUsername: user?.email ?? null,
        actorDisplayName: user?.display_name?.trim() || user?.name || null,
        actorRole: role?.slug ?? null,
      };
    }
  } catch {
    /* snapshots are best-effort */
  }
  return { actorUsername: null, actorDisplayName: null, actorRole: null };
}

function entityIdFrom(req: Request): string | null {
  const params = req.params as Record<string, string | undefined>;
  for (const k of ["id", "docId", "userId", "assetId"]) {
    if (params[k] && /^\d+$/.test(params[k]!)) return params[k]!;
  }
  const m = pathOf(req).match(/\/(\d+)(?:\/|$)/);
  return m ? m[1] : null;
}

async function emitHttpAudit(req: Request, res: Response): Promise<void> {
  const path = pathOf(req);
  const { action, module, entityType } = deriveAuditMeta(req.method, path);
  const snaps = await actorSnapshots(req);
  const status = res.statusCode;
  const actorType =
    req.session?.userType === "admin" ? "admin" :
    req.session?.userType === "user" ? "user" :
    "anonymous";
  const body = req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)
    ? req.body
    : undefined;
  await writeAudit(db, {
    actorId: req.session?.userId ?? req.session?.adminId ?? null,
    actorType,
    action,
    tenantId: req.session?.tenantId ?? req.tenantId ?? null,
    module,
    entityType,
    entityId: entityIdFrom(req),
    targetType: entityType,
    targetId: entityIdFrom(req) ? Number(entityIdFrom(req)) : null,
    after: body,
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    sessionId: hashSessionId(req.sessionID),
    requestId: typeof req.id === "string" || typeof req.id === "number" ? String(req.id) : null,
    source: "ui",
    httpMethod: req.method,
    httpPath: path,
    httpStatus: status,
    result: status >= 400 ? "failed" : "success",
    errorMessage: status >= 400 ? (typeof (res as unknown as { statusMessage?: string }).statusMessage === "string"
      ? (res as unknown as { statusMessage?: string }).statusMessage : null) : null,
    ...snaps,
  });
}

/**
 * Automatic coverage net: every mutating /api request (and sensitive GETs)
 * is audited on response finish unless a route already called writeAudit.
 * Never delays the response; never throws into Express.
 */
export function auditCaptureMiddleware(req: Request, res: Response, next: NextFunction): void {
  const tenantRaw = req.session?.tenantId ?? req.tenantId ?? null;
  const tenantId = typeof tenantRaw === "number" && tenantRaw > 0 ? tenantRaw : Number(tenantRaw);
  const store = {
    captured: false,
    tenantId: Number.isInteger(tenantId) && tenantId > 0 ? tenantId : null,
  };
  auditRequestStore.run(store, () => {
    res.on("finish", () => {
      const status = res.statusCode;
      if (status >= 500 && !(req as Request & { errorLogWritten?: boolean }).errorLogWritten) {
        (req as Request & { errorLogWritten?: boolean }).errorLogWritten = true;
        void writeError({
          tenantId: req.session?.tenantId ?? req.tenantId ?? null,
          severity: "error",
          errorCode: `http_${status}`,
          message: `${req.method} ${pathOf(req)} returned ${status}`,
          httpStatus: status,
          httpMethod: req.method,
          httpPath: pathOf(req),
          requestId: req.id != null ? String(req.id) : null,
          actorId: req.session?.userId ?? req.session?.adminId ?? null,
          actorType: req.session?.userType ?? "anonymous",
          source: "http",
        }).catch(() => undefined);
      }
      if (store.captured) return;
      if (!shouldCapture(req, res)) return;
      void emitHttpAudit(req, res).catch(() => undefined);
    });
    next();
  });
}
