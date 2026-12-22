import type { Db } from "../db/pg/index";
import { db } from "../db/pg/index";

export const PERM_AUDIT_VIEW = "audit.view";
export const PERM_AUDIT_EXPORT = "audit.export";
export const PERM_ERROR_VIEW = "error.view";

export const DEFAULT_AUDIT_FIELDS = [
  "id",
  "occurred_at",
  "created_at",
  "actor_display_name",
  "actor_role",
  "action",
  "module",
  "entity_type",
  "entity_id",
  "entity_label",
  "result",
  "reason",
  "field_changes",
  "changed_fields",
  "source",
  "error_message",
] as const;

export const DEFAULT_ERROR_FIELDS = [
  "id",
  "occurred_at",
  "severity",
  "error_code",
  "message",
  "http_status",
  "http_method",
  "http_path",
  "source",
] as const;

/** Fields tenants must never receive, even if a super-admin ticks them. */
export const NEVER_TENANT_AUDIT_FIELDS = new Set([
  "prev_hash",
  "row_hash",
  "session_id",
  "before_json",
  "after_json",
]);

export const NEVER_TENANT_ERROR_FIELDS = new Set(["stack"]);

export const ALL_AUDIT_FIELD_OPTIONS: Array<{ key: string; label: string; sensitive?: boolean }> = [
  { key: "occurred_at", label: "Timestamp" },
  { key: "actor_display_name", label: "User name" },
  { key: "actor_username", label: "Username / email", sensitive: true },
  { key: "actor_role", label: "Role" },
  { key: "action", label: "Action" },
  { key: "module", label: "Module" },
  { key: "entity_type", label: "Entity type" },
  { key: "entity_id", label: "Entity ID" },
  { key: "entity_label", label: "Entity label" },
  { key: "mime_type", label: "File Type" },
  { key: "file_size", label: "File Size" },
  { key: "result", label: "Result" },
  { key: "reason", label: "Reason / comment" },
  { key: "field_changes", label: "Field changes (old vs new)" },
  { key: "source", label: "Source" },
  { key: "ip_address", label: "IP address", sensitive: true },
  { key: "user_agent", label: "Browser / device", sensitive: true },
  { key: "request_id", label: "Request ID", sensitive: true },
  { key: "http_method", label: "HTTP method" },
  { key: "http_path", label: "HTTP path", sensitive: true },
  { key: "http_status", label: "HTTP status" },
  { key: "error_message", label: "Error message (failed actions)" },
];

// Only expose the two upload fields. Tenant log queries do not return the raw audit payload.
export const AUDIT_UPLOAD_METADATA_COLUMNS = `
  CASE WHEN action = 'asset.upload' THEN after_json::jsonb ->> 'mime_type' END AS mime_type,
  CASE WHEN action = 'asset.upload' THEN after_json::jsonb -> 'file_size' END AS file_size`;

export const ALL_ERROR_FIELD_OPTIONS: Array<{ key: string; label: string; sensitive?: boolean }> = [
  { key: "occurred_at", label: "Timestamp" },
  { key: "severity", label: "Severity" },
  { key: "error_code", label: "Error code" },
  { key: "message", label: "Message" },
  { key: "http_status", label: "HTTP status" },
  { key: "http_method", label: "HTTP method" },
  { key: "http_path", label: "HTTP path" },
  { key: "source", label: "Source" },
];

export interface TenantLogAccess {
  audit_log_enabled: boolean;
  error_log_enabled: boolean;
  audit_log_export_enabled: boolean;
  audit_log_fields: string[];
  error_log_fields: string[];
}

function parseFields(raw: unknown, fallback: readonly string[], never: Set<string>): string[] {
  let list: string[] = [];
  if (Array.isArray(raw)) list = raw.filter((x): x is string => typeof x === "string");
  else if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) list = parsed.filter((x): x is string => typeof x === "string");
    } catch {
      list = [];
    }
  }
  if (list.length === 0) list = [...fallback];
  const out = list.filter((k) => !never.has(k));
  if (!out.includes("id")) out.unshift("id");
  return out;
}

export async function getTenantLogAccess(
  rawDb: Db = db,
  tenantId: number,
): Promise<TenantLogAccess> {
  const row = (await rawDb.get(
    `SELECT audit_log_enabled, error_log_enabled, audit_log_export_enabled,
            audit_log_fields, error_log_fields
       FROM tenant_settings WHERE tenant_id = ?`,
    [tenantId],
  )) as {
    audit_log_enabled: number;
    error_log_enabled: number;
    audit_log_export_enabled: number;
    audit_log_fields: unknown;
    error_log_fields: unknown;
  } | undefined;

  if (!row) {
    return {
      audit_log_enabled: false,
      error_log_enabled: false,
      audit_log_export_enabled: false,
      audit_log_fields: [...DEFAULT_AUDIT_FIELDS],
      error_log_fields: [...DEFAULT_ERROR_FIELDS],
    };
  }

  return {
    audit_log_enabled: flagOn(row.audit_log_enabled),
    error_log_enabled: flagOn(row.error_log_enabled),
    audit_log_export_enabled: flagOn(row.audit_log_export_enabled),
    audit_log_fields: parseFields(row.audit_log_fields, DEFAULT_AUDIT_FIELDS, NEVER_TENANT_AUDIT_FIELDS),
    error_log_fields: parseFields(row.error_log_fields, DEFAULT_ERROR_FIELDS, NEVER_TENANT_ERROR_FIELDS),
  };
}

export async function ensureTenantSettings(rawDb: Db, tenantId: number): Promise<void> {
  await rawDb.run(
    "INSERT INTO tenant_settings (tenant_id) VALUES (?) ON CONFLICT DO NOTHING",
    [tenantId],
  );
}

export async function setTenantLogAccess(
  rawDb: Db,
  tenantId: number,
  patch: Partial<TenantLogAccess>,
): Promise<TenantLogAccess> {
  await ensureTenantSettings(rawDb, tenantId);
  const current = await getTenantLogAccess(rawDb, tenantId);
  const next: TenantLogAccess = {
    audit_log_enabled: patch.audit_log_enabled ?? current.audit_log_enabled,
    error_log_enabled: patch.error_log_enabled ?? current.error_log_enabled,
    audit_log_export_enabled: patch.audit_log_export_enabled ?? current.audit_log_export_enabled,
    audit_log_fields: parseFields(
      patch.audit_log_fields ?? current.audit_log_fields,
      DEFAULT_AUDIT_FIELDS,
      NEVER_TENANT_AUDIT_FIELDS,
    ),
    error_log_fields: parseFields(
      patch.error_log_fields ?? current.error_log_fields,
      DEFAULT_ERROR_FIELDS,
      NEVER_TENANT_ERROR_FIELDS,
    ),
  };
  await rawDb.run(
    `UPDATE tenant_settings
        SET audit_log_enabled = ?,
            error_log_enabled = ?,
            audit_log_export_enabled = ?,
            audit_log_fields = ?::jsonb,
            error_log_fields = ?::jsonb,
            updated_at = ?
      WHERE tenant_id = ?`,
    [
      next.audit_log_enabled ? 1 : 0,
      next.error_log_enabled ? 1 : 0,
      next.audit_log_export_enabled ? 1 : 0,
      JSON.stringify(next.audit_log_fields),
      JSON.stringify(next.error_log_fields),
      new Date().toISOString(),
      tenantId,
    ],
  );
  await syncTenantAdminLogPermissions(rawDb, tenantId, next);
  return next;
}

export async function userHasPermission(
  rawDb: Db,
  tenantId: number,
  userId: number,
  key: string,
): Promise<boolean> {
  const row = (await rawDb.get<{ n: number }>(
    `SELECT COUNT(*) AS n
       FROM role_permissions rp
       JOIN user_roles ur ON ur.role_id = rp.role_id
      WHERE ur.user_id = ? AND ur.tenant_id = ? AND rp.permission_key = ?`,
    [userId, tenantId, key],
  )) as { n: number } | undefined;
  return Number(row?.n ?? 0) > 0;
}

export function projectRow(
  row: Record<string, unknown>,
  allowed: string[] | null,
): Record<string, unknown> {
  if (!allowed) return row;
  const out: Record<string, unknown> = {};
  const set = new Set(allowed);
  set.add("id");
  for (const k of set) {
    if (k in row) out[k] = row[k];
  }
  return out;
}

/** Old → new diffs and comments must always reach the Audit Log UI. */
export const TENANT_AUDIT_ALWAYS_FIELDS = ["field_changes", "reason", "changed_fields"] as const;

export function projectTenantAuditRow(
  row: Record<string, unknown>,
  allowed: string[],
): Record<string, unknown> {
  return projectRow(row, [...allowed, ...TENANT_AUDIT_ALWAYS_FIELDS]);
}

/** Core error columns tenants always receive so the Error Log is readable. */
export const TENANT_ERROR_ALWAYS_FIELDS = [
  "occurred_at",
  "severity",
  "error_code",
  "message",
  "http_path",
  "http_status",
] as const;

export function projectTenantErrorRow(
  row: Record<string, unknown>,
  allowed: string[],
): Record<string, unknown> {
  return projectRow(row, [...allowed, ...TENANT_ERROR_ALWAYS_FIELDS]);
}

/** PG integer/boolean/string flags all collapse to a real on/off. */
export function flagOn(v: unknown): boolean {
  return v === true || v === 1 || v === "1" || Number(v) === 1;
}

export async function userIsTenantAdmin(
  rawDb: Db,
  tenantId: number,
  userId: number,
): Promise<boolean> {
  // Same join as GET /auth/me roles — do not require roles.tenant_id = user_roles.tenant_id.
  const row = (await rawDb.get<{ n: number }>(
    `SELECT COUNT(*) AS n
       FROM user_roles ur
       JOIN roles r ON r.id = ur.role_id
      WHERE ur.user_id = ? AND ur.tenant_id = ? AND r.slug = 'tenant-admin'`,
    [userId, tenantId],
  )) as { n: number } | undefined;
  return Number(row?.n ?? 0) > 0;
}

async function grantTenantAdminPerm(rawDb: Db, tenantId: number, key: string): Promise<void> {
  await rawDb.run(
    `INSERT INTO role_permissions (tenant_id, role_id, permission_key)
     SELECT r.tenant_id, r.id, ?
       FROM roles r
      WHERE r.tenant_id = ? AND r.slug = 'tenant-admin'
     ON CONFLICT (tenant_id, role_id, permission_key) DO NOTHING`,
    [key, tenantId],
  );
}

/** When super-admin turns a log on, tenant-admin can open it immediately. */
export async function syncTenantAdminLogPermissions(
  rawDb: Db,
  tenantId: number,
  access: TenantLogAccess,
): Promise<void> {
  if (access.audit_log_enabled) await grantTenantAdminPerm(rawDb, tenantId, PERM_AUDIT_VIEW);
  if (access.audit_log_enabled && access.audit_log_export_enabled) {
    await grantTenantAdminPerm(rawDb, tenantId, PERM_AUDIT_EXPORT);
  }
  if (access.error_log_enabled) await grantTenantAdminPerm(rawDb, tenantId, PERM_ERROR_VIEW);
}

export function tenantScopedWhere(
  tenantId: unknown,
  extra: string[] = [],
  extraParams: unknown[] = [],
): { sql: string; params: unknown[] } {
  const id = Number(tenantId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error("invalid_tenant_scope");
  }
  return {
    sql: `WHERE tenant_id = ? AND tenant_id IS NOT NULL${extra.length ? ` AND ${extra.join(" AND ")}` : ""}`,
    params: [id, ...extraParams],
  };
}

/** Super Admin / platform events must never appear in a tenant’s log UI. */
export function tenantHideSuperadminAuditSql(alias?: string): string {
  const p = alias ? `${alias}.` : "";
  return `COALESCE(${p}actor_type, '') <> 'admin' AND COALESCE(${p}actor_role, '') <> 'super-admin' AND COALESCE(${p}module, '') <> 'platform'`;
}

export const TENANT_HIDE_SUPERADMIN_AUDIT = tenantHideSuperadminAuditSql();

export const TENANT_HIDE_SUPERADMIN_ERROR =
  `COALESCE(actor_type, '') <> 'admin'`;

export interface TenantLogsMePayload {
  audit: {
    enabled: boolean;
    can_view: boolean;
    can_export: boolean;
    export_enabled: boolean;
    fields: string[];
  };
  error: {
    enabled: boolean;
    can_view: boolean;
    fields: string[];
  };
}

export async function tenantLogsForMe(
  tenantId: number,
  userId: number,
): Promise<TenantLogsMePayload> {
  const access = await getTenantLogAccess(db, tenantId);
  const isAdmin = await userIsTenantAdmin(db, tenantId, userId);
  if (isAdmin && (access.audit_log_enabled || access.error_log_enabled)) {
    await syncTenantAdminLogPermissions(db, tenantId, access);
  }
  const [canAudit, canExport, canError] = await Promise.all([
    access.audit_log_enabled
      ? isAdmin || userHasPermission(db, tenantId, userId, PERM_AUDIT_VIEW)
      : Promise.resolve(false),
    access.audit_log_enabled && access.audit_log_export_enabled
      ? isAdmin || userHasPermission(db, tenantId, userId, PERM_AUDIT_EXPORT)
      : Promise.resolve(false),
    access.error_log_enabled
      ? isAdmin || userHasPermission(db, tenantId, userId, PERM_ERROR_VIEW)
      : Promise.resolve(false),
  ]);
  return {
    audit: {
      enabled: access.audit_log_enabled,
      can_view: canAudit,
      can_export: canExport,
      export_enabled: access.audit_log_enabled && access.audit_log_export_enabled,
      fields: access.audit_log_enabled ? access.audit_log_fields : [],
    },
    error: {
      enabled: access.error_log_enabled,
      can_view: canError,
      fields: access.error_log_enabled ? access.error_log_fields : [],
    },
  };
}
