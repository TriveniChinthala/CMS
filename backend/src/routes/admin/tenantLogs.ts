import { neutraliseRowForCsv } from "../../lib/csvSafe.js";
import { Router, type IRouter, type Request, type Response } from "express";
import * as XLSX from "xlsx";
import { db } from "../../db/pg/index";
import { requireUser } from "../../middleware/auth";
import { writeAudit } from "../../services/audit";
import {
  getTenantLogAccess,
  AUDIT_UPLOAD_METADATA_COLUMNS,
  userHasPermission,
  projectTenantAuditRow,
  projectTenantErrorRow,
  tenantScopedWhere,
  TENANT_HIDE_SUPERADMIN_AUDIT,
  TENANT_HIDE_SUPERADMIN_ERROR,
  PERM_AUDIT_VIEW,
  PERM_AUDIT_EXPORT,
  PERM_ERROR_VIEW,
} from "../../services/logAccess";

const router: IRouter = Router();
router.use(requireUser);

const TENANT_AUDIT_SELECT = (includeUploadMetadata = false) => `SELECT
  id, occurred_at, created_at,
  actor_id, actor_type, actor_username, actor_display_name, actor_role,
  action, module, entity_type, entity_id, entity_label,
  changed_fields, field_changes, reason, source,
  http_method, http_path, http_status, result, error_message,
  ip_address, user_agent, request_id${includeUploadMetadata ? `, ${AUDIT_UPLOAD_METADATA_COLUMNS}` : ""}
 FROM system_audit_log`;

const TENANT_ERROR_SELECT = `SELECT
  id, occurred_at, severity, error_code, message,
  http_status, http_method, http_path, request_id,
  actor_id, actor_type, source
 FROM system_error_log`;

async function gate(
  req: Request,
  res: Response,
  kind: "audit" | "error" | "audit_export",
): Promise<{ tenantId: number; userId: number; fields: string[] } | null> {
  const tenantId = Number(req.session.tenantId);
  const userId = req.session.userId!;
  if (!Number.isInteger(tenantId) || tenantId <= 0) {
    res.status(401).json({ error: "no_tenant" });
    return null;
  }
  const access = await getTenantLogAccess(db, tenantId);
  const tdb = req.tenantDb!;
  // Same check as requireTenantAdmin — tenantDb injects tenant_id.
  const adminRow = await tdb.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM user_roles ur
     JOIN roles r ON r.id = ur.role_id
     WHERE ur.user_id = ? AND r.slug = 'tenant-admin'`,
    [userId],
  );
  const isAdmin = Number(adminRow?.n ?? 0) > 0;
  if (kind === "audit" || kind === "audit_export") {
    if (!access.audit_log_enabled) {
      res.status(404).json({ error: "not_found" });
      return null;
    }
    const need = kind === "audit_export" ? PERM_AUDIT_EXPORT : PERM_AUDIT_VIEW;
    if (kind === "audit_export" && !access.audit_log_export_enabled) {
      res.status(404).json({ error: "not_found" });
      return null;
    }
    if (!isAdmin && !(await userHasPermission(db, tenantId, userId, need))) {
      res.status(403).json({ error: "forbidden" });
      return null;
    }
    return { tenantId, userId, fields: access.audit_log_fields };
  }
  if (!access.error_log_enabled) {
    res.status(404).json({ error: "not_found" });
    return null;
  }
  if (!isAdmin && !(await userHasPermission(db, tenantId, userId, PERM_ERROR_VIEW))) {
    res.status(403).json({ error: "forbidden" });
    return null;
  }
  return { tenantId, userId, fields: access.error_log_fields };
}

function s(req: Request, k: string): string | null {
  const v = req.query[k];
  return typeof v === "string" && v.trim() ? v.trim() : null;
}
function n(req: Request, k: string): number | null {
  const v = Number(req.query[k]);
  return Number.isFinite(v) && v > 0 ? v : null;
}

router.get("/audit-log/export", async (req: Request, res: Response) => {
  const g = await gate(req, res, "audit_export");
  if (!g) return;
  const { sql, params } = tenantAuditWhere(g.tenantId, req);
  const rows = await db.all(
    `${TENANT_AUDIT_SELECT()} ${sql} ORDER BY occurred_at DESC, id DESC LIMIT 5000`,
    params,
  );
  const projected = (rows as Record<string, unknown>[]).map((r) => projectTenantAuditRow(r, g.fields));
  void writeAudit(db, {
    actorId: g.userId,
    actorType: "user",
    action: "audit.export",
    tenantId: g.tenantId,
    module: "audit",
    source: "ui",
    after: { format: String(req.query.format || "csv"), count: projected.length },
  });
  sendCsvOrXlsx(res, projected, String(req.query.format || "csv"), "audit-log");
});

router.get("/audit-log/:id", async (req: Request, res: Response) => {
  const g = await gate(req, res, "audit");
  if (!g) return;
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const row = await db.get(
    `${TENANT_AUDIT_SELECT(true)} WHERE id = ? AND tenant_id = ? AND tenant_id IS NOT NULL AND ${TENANT_HIDE_SUPERADMIN_AUDIT}`,
    [id, g.tenantId],
  ) as Record<string, unknown> | undefined;
  if (!row) { res.status(404).json({ error: "not_found" }); return; }
  res.json(projectTenantAuditRow(row, g.fields));
});

router.get("/audit-log", async (req: Request, res: Response) => {
  const g = await gate(req, res, "audit");
  if (!g) return;
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  const { sql, params } = tenantAuditWhere(g.tenantId, req);
  const rows = await db.all(
    `${TENANT_AUDIT_SELECT(true)} ${sql} ORDER BY occurred_at DESC NULLS LAST, id DESC LIMIT ${limit + 1}`,
    params,
  ) as Array<Record<string, unknown> & { id: number }>;
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  res.json({
    rows: page.map((r) => projectTenantAuditRow(r, g.fields)),
    next_before_id: hasMore ? page[page.length - 1]?.id ?? null : null,
    fields: g.fields,
  });
});

router.get("/error-log/:id", async (req: Request, res: Response) => {
  const g = await gate(req, res, "error");
  if (!g) return;
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const row = await db.get(
    `${TENANT_ERROR_SELECT} WHERE id = ? AND tenant_id = ? AND tenant_id IS NOT NULL AND ${TENANT_HIDE_SUPERADMIN_ERROR}`,
    [id, g.tenantId],
  ) as Record<string, unknown> | undefined;
  if (!row) { res.status(404).json({ error: "not_found" }); return; }
  res.json(projectTenantErrorRow(row, g.fields));
});

router.get("/error-log", async (req: Request, res: Response) => {
  const g = await gate(req, res, "error");
  if (!g) return;
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  const extra: string[] = [TENANT_HIDE_SUPERADMIN_ERROR];
  const extraParams: unknown[] = [];
  const from = s(req, "from");
  const to = s(req, "to");
  const severity = s(req, "severity");
  const q = s(req, "q");
  const beforeId = n(req, "before_id");
  if (from) { extra.push("occurred_at >= ?::timestamptz"); extraParams.push(from); }
  if (to) { extra.push("occurred_at <= ?::timestamptz"); extraParams.push(to); }
  if (severity) { extra.push("severity = ?"); extraParams.push(severity); }
  if (beforeId) { extra.push("id < ?"); extraParams.push(beforeId); }
  if (q) {
    extra.push(`(COALESCE(message,'') ILIKE ? OR COALESCE(error_code,'') ILIKE ?)`);
    const like = `%${q.replace(/[%_]/g, "\\$&")}%`;
    extraParams.push(like, like);
  }
  const { sql, params } = tenantScopedWhere(g.tenantId, extra, extraParams);
  const rows = await db.all(
    `${TENANT_ERROR_SELECT} ${sql}
      ORDER BY occurred_at DESC NULLS LAST, id DESC LIMIT ${limit + 1}`,
    params,
  ) as Array<Record<string, unknown> & { id: number }>;
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  res.json({
    rows: page.map((r) => projectTenantErrorRow(r, g.fields)),
    next_before_id: hasMore ? page[page.length - 1]?.id ?? null : null,
    fields: g.fields,
  });
});

function tenantAuditWhere(tenantId: number, req: Request): { sql: string; params: unknown[] } {
  const extra: string[] = [TENANT_HIDE_SUPERADMIN_AUDIT];
  const extraParams: unknown[] = [];
  const from = s(req, "from");
  const to = s(req, "to");
  const action = s(req, "action");
  const module = s(req, "module");
  const result = s(req, "result");
  const q = s(req, "q");
  const beforeId = n(req, "before_id");
  if (from) { extra.push("occurred_at >= ?::timestamptz"); extraParams.push(from); }
  if (to) { extra.push("occurred_at <= ?::timestamptz"); extraParams.push(to); }
  if (action) { extra.push("action = ?"); extraParams.push(action); }
  if (module) { extra.push("module = ?"); extraParams.push(module); }
  if (result) { extra.push("result = ?"); extraParams.push(result); }
  if (beforeId) { extra.push("id < ?"); extraParams.push(beforeId); }
  if (q) {
    extra.push(`(
      COALESCE(action,'') ILIKE ? OR COALESCE(actor_display_name,'') ILIKE ? OR
      COALESCE(entity_label,'') ILIKE ? OR COALESCE(reason,'') ILIKE ?
    )`);
    const like = `%${q.replace(/[%_]/g, "\\$&")}%`;
    extraParams.push(like, like, like, like);
  }
  return tenantScopedWhere(tenantId, extra, extraParams);
}

function sendCsvOrXlsx(
  res: Response,
  rows: Record<string, unknown>[],
  format: string,
  basename: string,
): void {
  const flat = rows.map((r) => {
    const o: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r)) {
      o[k] = v && typeof v === "object" ? JSON.stringify(v) : v;
    }
    return o;
  });
  const stamp = new Date().toISOString().slice(0, 10);
  if (format === "xlsx") {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(flat), "Logs");
    const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${basename}-${stamp}.xlsx"`);
    res.send(buf);
    return;
  }
  // Log fields (actor names, user agents, details) are attacker-influenced:
  // neutralise formula-like strings before SheetJS quotes them.
  const csv = XLSX.utils.sheet_to_csv(XLSX.utils.json_to_sheet(flat.map(neutraliseRowForCsv)));
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${basename}-${stamp}.csv"`);
  res.send(csv);
}

export default router;


