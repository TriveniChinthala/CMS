import { neutraliseRowForCsv } from "../lib/csvSafe.js";
import { Router, type IRouter, type Request, type Response } from "express";
import * as XLSX from "xlsx";
import { db } from "../db/pg/index";
import { requireSuperAdmin } from "../middleware/auth";
import { writeAudit, verifyChain, hashSessionId } from "../services/audit";
import {
  getTenantLogAccess,
  AUDIT_UPLOAD_METADATA_COLUMNS,
  setTenantLogAccess,
  ALL_AUDIT_FIELD_OPTIONS,
  ALL_ERROR_FIELD_OPTIONS,
  DEFAULT_AUDIT_FIELDS,
  DEFAULT_ERROR_FIELDS,
  type TenantLogAccess,
} from "../services/logAccess";

const router: IRouter = Router();
router.use(requireSuperAdmin);

const AUDIT_SELECT = (includeUploadMetadata = false) => `SELECT
  id, tenant_id, occurred_at, created_at,
  actor_id, actor_type, actor_username, actor_display_name, actor_role,
  action, module, entity_type, entity_id, entity_label,
  target_type, target_id, before_json, after_json,
  changed_fields, field_changes, reason,
  ip_address, user_agent, session_id, request_id, source,
  http_method, http_path, http_status, result, error_message,
  prev_hash, row_hash${includeUploadMetadata ? `, ${AUDIT_UPLOAD_METADATA_COLUMNS}` : ""}
 FROM system_audit_log`;

const ERROR_SELECT = `SELECT
  id, tenant_id, occurred_at, severity, error_code, message, stack,
  http_status, http_method, http_path, request_id,
  actor_id, actor_type, source
 FROM system_error_log`;

interface ListFilters {
  tenantId: number | null;
  from: string | null;
  to: string | null;
  actorId: number | null;
  role: string | null;
  module: string | null;
  action: string | null;
  entityType: string | null;
  entityId: string | null;
  result: string | null;
  source: string | null;
  q: string | null;
  severity: string | null;
  beforeId: number | null;
  limit: number;
}

function parseFilters(req: Request): ListFilters {
  const n = (k: string) => {
    const v = Number(req.query[k]);
    return Number.isFinite(v) && v > 0 ? v : null;
  };
  const s = (k: string) => {
    const v = req.query[k];
    return typeof v === "string" && v.trim() ? v.trim() : null;
  };
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  return {
    tenantId: n("tenant_id"),
    from: s("from"),
    to: s("to"),
    actorId: n("actor_id"),
    role: s("role"),
    module: s("module"),
    action: s("action"),
    entityType: s("entity_type"),
    entityId: s("entity_id"),
    result: s("result"),
    source: s("source"),
    q: s("q"),
    severity: s("severity"),
    beforeId: n("before_id"),
    limit,
  };
}

function auditWhere(f: ListFilters): { sql: string; params: unknown[] } {
  const w: string[] = [];
  const params: unknown[] = [];
  if (f.tenantId) { w.push("tenant_id = ?"); params.push(f.tenantId); }
  if (f.from) { w.push("occurred_at >= ?::timestamptz"); params.push(f.from); }
  if (f.to) { w.push("occurred_at <= ?::timestamptz"); params.push(f.to); }
  if (f.actorId) { w.push("actor_id = ?"); params.push(f.actorId); }
  if (f.role) { w.push("actor_role = ?"); params.push(f.role); }
  if (f.module) { w.push("module = ?"); params.push(f.module); }
  if (f.action) { w.push("action = ?"); params.push(f.action); }
  if (f.entityType) { w.push("entity_type = ?"); params.push(f.entityType); }
  if (f.entityId) { w.push("entity_id = ?"); params.push(f.entityId); }
  if (f.result) { w.push("result = ?"); params.push(f.result); }
  if (f.source) { w.push("source = ?"); params.push(f.source); }
  if (f.beforeId) { w.push("id < ?"); params.push(f.beforeId); }
  if (f.q) {
    w.push(`(
      COALESCE(action,'') ILIKE ? OR COALESCE(actor_display_name,'') ILIKE ? OR
      COALESCE(entity_label,'') ILIKE ? OR COALESCE(module,'') ILIKE ? OR
      COALESCE(reason,'') ILIKE ? OR COALESCE(http_path,'') ILIKE ?
    )`);
    const like = `%${f.q.replace(/[%_]/g, "\\$&")}%`;
    params.push(like, like, like, like, like, like);
  }
  return { sql: w.length ? `WHERE ${w.join(" AND ")}` : "", params };
}

function errorWhere(f: ListFilters): { sql: string; params: unknown[] } {
  const w: string[] = [];
  const params: unknown[] = [];
  if (f.tenantId) { w.push("tenant_id = ?"); params.push(f.tenantId); }
  if (f.from) { w.push("occurred_at >= ?::timestamptz"); params.push(f.from); }
  if (f.to) { w.push("occurred_at <= ?::timestamptz"); params.push(f.to); }
  if (f.severity) { w.push("severity = ?"); params.push(f.severity); }
  if (f.beforeId) { w.push("id < ?"); params.push(f.beforeId); }
  if (f.q) {
    w.push(`(COALESCE(message,'') ILIKE ? OR COALESCE(error_code,'') ILIKE ? OR COALESCE(http_path,'') ILIKE ?)`);
    const like = `%${f.q.replace(/[%_]/g, "\\$&")}%`;
    params.push(like, like, like);
  }
  return { sql: w.length ? `WHERE ${w.join(" AND ")}` : "", params };
}

const viewThrottle = new Map<string, number>();
function noteView(req: Request, kind: string): void {
  const key = `${req.session.adminId}:${kind}`;
  const now = Date.now();
  const last = viewThrottle.get(key) ?? 0;
  if (now - last < 60_000) return;
  viewThrottle.set(key, now);
  void writeAudit(db, {
    actorId: req.session.adminId,
    actorType: "admin",
    action: kind === "audit" ? "audit.view" : "error.view",
    module: "platform",
    source: "ui",
    requestId: req.id != null ? String(req.id) : null,
    sessionId: hashSessionId(req.sessionID),
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  });
}

router.get("/audit-log/catalog", async (_req: Request, res: Response) => {
  const rows = await db.all(
    "SELECT action, module, enabled, severity, description FROM audit_event_catalog ORDER BY module, action",
  );
  res.json({ events: rows, audit_fields: ALL_AUDIT_FIELD_OPTIONS, error_fields: ALL_ERROR_FIELD_OPTIONS });
});

router.get("/audit-log/export", async (req: Request, res: Response) => {
  const f = parseFilters(req);
  f.limit = 5000;
  f.beforeId = null;
  const { sql, params } = auditWhere(f);
  const rows = await db.all(`${AUDIT_SELECT()} ${sql} ORDER BY occurred_at DESC, id DESC LIMIT ${f.limit}`, params);
  void writeAudit(db, {
    actorId: req.session.adminId,
    actorType: "admin",
    action: "audit.export",
    module: "platform",
    source: "ui",
    after: { format: String(req.query.format || "csv"), filters: f, count: rows.length },
    ipAddress: req.ip ?? null,
  });
  sendExport(res, rows as Record<string, unknown>[], String(req.query.format || "csv"), "audit-log");
});

router.get("/audit-log/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const row = await db.get(`${AUDIT_SELECT(true)} WHERE id = ?`, [id]);
  if (!row) { res.status(404).json({ error: "not_found" }); return; }
  noteView(req, "audit");
  res.json(row);
});

router.get("/audit-log", async (req: Request, res: Response) => {
  const f = parseFilters(req);
  const { sql, params } = auditWhere(f);
  const rows = await db.all(
    `${AUDIT_SELECT(true)} ${sql} ORDER BY occurred_at DESC NULLS LAST, id DESC LIMIT ${f.limit + 1}`,
    params,
  );
  const list = rows as Array<{ id: number }>;
  const hasMore = list.length > f.limit;
  const page = hasMore ? list.slice(0, f.limit) : list;
  noteView(req, "audit");
  res.json({
    rows: page,
    next_before_id: hasMore ? page[page.length - 1]?.id ?? null : null,
  });
});

router.get("/error-log/export", async (req: Request, res: Response) => {
  const f = parseFilters(req);
  f.limit = 5000;
  const { sql, params } = errorWhere(f);
  const rows = await db.all(`${ERROR_SELECT} ${sql} ORDER BY occurred_at DESC, id DESC LIMIT ${f.limit}`, params);
  void writeAudit(db, {
    actorId: req.session.adminId,
    actorType: "admin",
    action: "audit.export",
    module: "platform",
    source: "ui",
    after: { format: String(req.query.format || "csv"), kind: "error", count: (rows as unknown[]).length },
  });
  const safe = (rows as Record<string, unknown>[]).map(({ stack: _s, ...rest }) => rest);
  sendExport(res, safe, String(req.query.format || "csv"), "error-log");
});

router.get("/error-log/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const row = await db.get(`${ERROR_SELECT} WHERE id = ?`, [id]);
  if (!row) { res.status(404).json({ error: "not_found" }); return; }
  noteView(req, "error");
  res.json(row);
});

router.get("/error-log", async (req: Request, res: Response) => {
  const f = parseFilters(req);
  const { sql, params } = errorWhere(f);
  const rows = await db.all(
    `${ERROR_SELECT} ${sql} ORDER BY occurred_at DESC NULLS LAST, id DESC LIMIT ${f.limit + 1}`,
    params,
  );
  const list = rows as Array<{ id: number }>;
  const hasMore = list.length > f.limit;
  const page = hasMore ? list.slice(0, f.limit) : list;
  noteView(req, "error");
  res.json({ rows: page, next_before_id: hasMore ? page[page.length - 1]?.id ?? null : null });
});

router.get("/audit-log-verify", async (req: Request, res: Response) => {
  const tenantId = Number(req.query.tenant_id);
  const bad = await verifyChain(db, "system_audit_log", Number.isFinite(tenantId) ? tenantId : undefined);
  res.json({ ok: bad.length === 0, bad_ids: bad.slice(0, 50), bad_count: bad.length });
});

router.get("/tenants/:id/log-access", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) { res.status(400).json({ error: "invalid_id" }); return; }
  const tenant = await db.get("SELECT id FROM tenants WHERE id = ?", [id]);
  if (!tenant) { res.status(404).json({ error: "not_found" }); return; }
  const access = await getTenantLogAccess(db, id);
  res.json({
    ...access,
    audit_field_options: ALL_AUDIT_FIELD_OPTIONS,
    error_field_options: ALL_ERROR_FIELD_OPTIONS,
    default_audit_fields: DEFAULT_AUDIT_FIELDS,
    default_error_fields: DEFAULT_ERROR_FIELDS,
  });
});

router.put("/tenants/:id/log-access", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) { res.status(400).json({ error: "invalid_id" }); return; }
  const tenant = await db.get("SELECT id FROM tenants WHERE id = ?", [id]);
  if (!tenant) { res.status(404).json({ error: "not_found" }); return; }
  const body = req.body ?? {};
  const before = await getTenantLogAccess(db, id);
  const patch: Partial<TenantLogAccess> = {};
  if (typeof body.audit_log_enabled === "boolean") patch.audit_log_enabled = body.audit_log_enabled;
  if (typeof body.error_log_enabled === "boolean") patch.error_log_enabled = body.error_log_enabled;
  if (typeof body.audit_log_export_enabled === "boolean") patch.audit_log_export_enabled = body.audit_log_export_enabled;
  if (Array.isArray(body.audit_log_fields)) patch.audit_log_fields = body.audit_log_fields;
  if (Array.isArray(body.error_log_fields)) patch.error_log_fields = body.error_log_fields;
  const after = await setTenantLogAccess(db, id, patch);
  await writeAudit(db, {
    actorId: req.session.adminId,
    actorType: "admin",
    action: "tenant.audit_access_changed",
    module: "platform",
    entityType: "tenant",
    entityId: String(id),
    entityLabel: `tenant ${id}`,
    targetType: "tenant",
    targetId: id,
    // Platform-only: do not stamp tenant_id so this never appears in the tenant UI.
    tenantId: null,
    before,
    after: { ...after, tenant_id: id },
    source: "ui",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  });
  res.json({
    ...after,
    audit_field_options: ALL_AUDIT_FIELD_OPTIONS,
    error_field_options: ALL_ERROR_FIELD_OPTIONS,
  });
});

function sendExport(
  res: Response,
  rows: Record<string, unknown>[],
  format: string,
  basename: string,
): void {
  const flat = rows.map((r) => {
    const o: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r)) {
      if (v && typeof v === "object") o[k] = JSON.stringify(v);
      else o[k] = v;
    }
    return o;
  });
  const stamp = new Date().toISOString().slice(0, 10);
  if (format === "xlsx") {
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(flat);
    XLSX.utils.book_append_sheet(wb, ws, "Logs");
    const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${basename}-${stamp}.xlsx"`);
    res.send(buf);
    return;
  }
  // Log fields (actor names, user agents, details) are attacker-influenced:
  // neutralise formula-like strings before SheetJS quotes them.
  const ws = XLSX.utils.json_to_sheet(flat.map(neutraliseRowForCsv));
  const csv = XLSX.utils.sheet_to_csv(ws);
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${basename}-${stamp}.csv"`);
  res.send(csv);
}

export default router;
