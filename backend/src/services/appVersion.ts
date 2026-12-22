// Platform application version registry.
// Format: YYRQ.N (e.g. 26R3.1). Stored at platform scope — never tenant-scoped.
// Writable by Super Admin (manual) or auto-sync from APP_VERSION / VERSION file.

import fs from "node:fs";
import path from "node:path";
import { db, withTransaction, type Db } from "../db/pg/index";
import { config } from "../config/env";
import { writeAudit } from "./audit.js";
import { logger } from "../lib/logger";
import { VERSION_FILE } from "../lib/appPaths";

/** Canonical version without leading "v": 26R3.1 */
export const APP_VERSION_RE = /^\d{2}R[1-4]\.\d+$/;

export type AppVersionSource = "manual" | "auto" | "seed";

export interface AppVersionRow {
  version: string;
  display_label: string;
  source: AppVersionSource;
  notes: string | null;
  updated_by: number | null;
  updated_at: string;
}

export interface AppVersionHistoryRow {
  id: number;
  version: string;
  display_label: string;
  source: AppVersionSource;
  notes: string | null;
  changed_by: number | null;
  changed_at: string;
}

export function normalizeVersionInput(raw: string): string {
  return raw.trim().replace(/^v/i, "");
}

export function toDisplayLabel(version: string): string {
  return version.startsWith("v") ? version : `v${version}`;
}

export function isValidAppVersion(version: string): boolean {
  return APP_VERSION_RE.test(version);
}

export async function getCurrentVersion(dbh: Db = db): Promise<AppVersionRow | null> {
  return (await dbh.get(
    `SELECT version, display_label, source, notes, updated_by, updated_at
       FROM platform_app_version WHERE id = 1`,
  )) as AppVersionRow | null;
}

export async function listHistory(
  limit = 50,
  dbh: Db = db,
): Promise<AppVersionHistoryRow[]> {
  const safeLimit = Math.min(Math.max(1, limit), 200);
  return (await dbh.all(
    `SELECT id, version, display_label, source, notes, changed_by, changed_at
       FROM platform_app_version_history
      ORDER BY changed_at DESC, id DESC
      LIMIT ?`,
    [safeLimit],
  )) as AppVersionHistoryRow[];
}

export interface SetVersionInput {
  version: string;
  notes?: string | null;
  source: AppVersionSource;
  actorId?: number | null;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export async function setVersion(input: SetVersionInput): Promise<AppVersionRow> {
  const version = normalizeVersionInput(input.version);
  if (!isValidAppVersion(version)) {
    throw Object.assign(new Error("invalid_version_format"), {
      code: "invalid_version_format",
    });
  }
  const displayLabel = toDisplayLabel(version);
  const notes =
    typeof input.notes === "string" && input.notes.trim()
      ? input.notes.trim().slice(0, 500)
      : null;
  const actorId = input.actorId ?? null;
  const now = new Date().toISOString();

  return withTransaction(async (tx) => {
    const before = await getCurrentVersion(tx);

    // No-op if nothing material changed — avoid noisy history on boot restarts.
    if (
      before &&
      before.version === version &&
      before.source === input.source &&
      (before.notes ?? null) === notes
    ) {
      return before;
    }

    await tx.run(
      `INSERT INTO platform_app_version
         (id, version, display_label, source, notes, updated_by, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         version = EXCLUDED.version,
         display_label = EXCLUDED.display_label,
         source = EXCLUDED.source,
         notes = EXCLUDED.notes,
         updated_by = EXCLUDED.updated_by,
         updated_at = EXCLUDED.updated_at`,
      [version, displayLabel, input.source, notes, actorId, now],
    );

    await tx.run(
      `INSERT INTO platform_app_version_history
         (version, display_label, source, notes, changed_by, changed_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [version, displayLabel, input.source, notes, actorId, now],
    );

    await writeAudit(tx, {
      actorId,
      actorType: actorId != null ? "admin" : "anonymous",
      action: "app_version.set",
      targetType: "platform_app_version",
      targetId: 1,
      before: before
        ? { version: before.version, source: before.source, notes: before.notes }
        : null,
      after: { version, source: input.source, notes },
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
    });

    const current = await getCurrentVersion(tx);
    if (!current) throw new Error("app_version_missing_after_set");
    return current;
  });
}

/** Resolve deploy version: APP_VERSION env wins, else root VERSION file. */
export function resolveDeployVersion(): string | null {
  if (config.appVersion) {
    const v = normalizeVersionInput(config.appVersion);
    return isValidAppVersion(v) ? v : null;
  }
  const candidates = [
    path.resolve(process.cwd(), "VERSION"),
    path.resolve(process.cwd(), "../VERSION"),
    // Independent of the working directory and of tsx vs bundle (L3).
    VERSION_FILE,
  ];
  for (const p of candidates) {
    try {
      if (!fs.existsSync(p)) continue;
      const raw = fs.readFileSync(p, "utf8").trim().split(/\r?\n/)[0] ?? "";
      const v = normalizeVersionInput(raw);
      if (isValidAppVersion(v)) return v;
    } catch {
      // ignore unreadable path
    }
  }
  return null;
}

/**
 * On boot: if auto-sync is enabled and deploy version differs from DB, write it.
 * Defaults: enabled in production, disabled in development/test.
 */
export async function autoSyncFromEnv(): Promise<AppVersionRow | null> {
  if (!config.appVersionAutoSync) {
    logger.debug("app-version: auto-sync disabled");
    return null;
  }
  const deploy = resolveDeployVersion();
  if (!deploy) {
    logger.debug("app-version: no APP_VERSION / VERSION file to sync");
    return null;
  }
  const current = await getCurrentVersion();
  if (current?.version === deploy) {
    logger.debug({ version: deploy }, "app-version: already in sync");
    return current;
  }
  logger.info(
    { from: current?.version ?? null, to: deploy },
    "app-version: auto-syncing from deploy",
  );
  return setVersion({
    version: deploy,
    source: "auto",
    notes: "Auto-synced from APP_VERSION / VERSION on startup",
    actorId: null,
  });
}

// ---------------------------------------------------------------------------
// Per-tenant version assignment (Super Admin only)
// ---------------------------------------------------------------------------

export type TenantAssignmentMode = "manual" | "system";

export interface TenantAppVersionRow {
  tenant_id: number;
  version: string;
  display_label: string;
  assignment_mode: TenantAssignmentMode;
  system_history_id: number | null;
  notes: string | null;
  updated_by: number | null;
  updated_at: string;
}

export interface TenantVersionListItem {
  tenant_id: number;
  tenant_name: string;
  tenant_slug: string;
  tenant_status: string;
  version: string | null;
  display_label: string | null;
  assignment_mode: TenantAssignmentMode | null;
  notes: string | null;
  updated_at: string | null;
  /** Effective values include the inherited platform version when no explicit
   * tenant assignment exists. Raw assignment fields stay nullable so callers
   * can distinguish inherited from explicitly assigned. */
  effective_version: string;
  effective_display_label: string;
  effective_assignment_mode: TenantAssignmentMode | "platform";
  effective_updated_at: string;
}

export async function getTenantVersion(
  tenantId: number,
  dbh: Db = db,
): Promise<TenantAppVersionRow | null> {
  return (await dbh.get(
    `SELECT tenant_id, version, display_label, assignment_mode, system_history_id,
            notes, updated_by, updated_at
       FROM tenant_app_version WHERE tenant_id = ?`,
    [tenantId],
  )) as TenantAppVersionRow | null;
}

/** Effective version for UI: tenant assignment if present, else platform. */
export async function getEffectiveVersionForTenant(
  tenantId: number | null | undefined,
  dbh: Db = db,
): Promise<{
  version: string;
  display_label: string;
  source: string;
  scope: "tenant" | "platform";
  assignment_mode?: TenantAssignmentMode;
  updated_at: string;
} | null> {
  if (tenantId != null) {
    const tv = await getTenantVersion(tenantId, dbh);
    if (tv) {
      return {
        version: tv.version,
        display_label: tv.display_label,
        source: tv.assignment_mode,
        scope: "tenant",
        assignment_mode: tv.assignment_mode,
        updated_at: tv.updated_at,
      };
    }
  }
  const platform = await getCurrentVersion(dbh);
  if (!platform) return null;
  return {
    version: platform.version,
    display_label: platform.display_label,
    source: platform.source,
    scope: "platform",
    updated_at: platform.updated_at,
  };
}

export async function listTenantVersions(dbh: Db = db): Promise<TenantVersionListItem[]> {
  return (await dbh.all(
    `SELECT t.id AS tenant_id,
            t.name AS tenant_name,
            t.slug AS tenant_slug,
            t.status AS tenant_status,
            v.version,
            v.display_label,
            v.assignment_mode,
            v.notes,
            v.updated_at,
            COALESCE(v.version, p.version) AS effective_version,
            COALESCE(v.display_label, p.display_label) AS effective_display_label,
            CASE WHEN v.tenant_id IS NULL THEN 'platform' ELSE v.assignment_mode END AS effective_assignment_mode,
            COALESCE(v.updated_at, p.updated_at) AS effective_updated_at
       FROM tenants t
       LEFT JOIN tenant_app_version v ON v.tenant_id = t.id
 CROSS JOIN platform_app_version p
      ORDER BY t.name ASC`,
  )) as TenantVersionListItem[];
}

export interface AssignTenantVersionInput {
  tenantId: number;
  mode: TenantAssignmentMode;
  /** Required when mode = manual */
  version?: string;
  /** Required when mode = system — id from platform_app_version_history */
  systemHistoryId?: number;
  notes?: string | null;
  actorId: number;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export async function assignTenantVersion(
  input: AssignTenantVersionInput,
): Promise<TenantAppVersionRow> {
  const tenant = (await db.get(
    "SELECT id FROM tenants WHERE id = ?",
    [input.tenantId],
  )) as { id: number } | undefined;
  if (!tenant) {
    throw Object.assign(new Error("tenant_not_found"), { code: "tenant_not_found" });
  }

  let version: string;
  let systemHistoryId: number | null = null;
  let notes =
    typeof input.notes === "string" && input.notes.trim()
      ? input.notes.trim().slice(0, 500)
      : null;

  if (input.mode === "manual") {
    version = normalizeVersionInput(input.version ?? "");
    if (!isValidAppVersion(version)) {
      throw Object.assign(new Error("invalid_version_format"), {
        code: "invalid_version_format",
      });
    }
  } else if (input.mode === "system") {
    const histId = Number(input.systemHistoryId);
    if (!Number.isFinite(histId) || histId <= 0) {
      throw Object.assign(new Error("system_history_required"), {
        code: "system_history_required",
      });
    }
    const hist = (await db.get(
      `SELECT id, version, notes FROM platform_app_version_history WHERE id = ?`,
      [histId],
    )) as { id: number; version: string; notes: string | null } | undefined;
    if (!hist) {
      throw Object.assign(new Error("system_version_not_found"), {
        code: "system_version_not_found",
      });
    }
    version = hist.version;
    systemHistoryId = hist.id;
    if (!notes) notes = hist.notes;
  } else {
    throw Object.assign(new Error("invalid_assignment_mode"), {
      code: "invalid_assignment_mode",
    });
  }

  const displayLabel = toDisplayLabel(version);
  const now = new Date().toISOString();

  return withTransaction(async (tx) => {
    const before = await getTenantVersion(input.tenantId, tx);

    await tx.run(
      `INSERT INTO tenant_app_version
         (tenant_id, version, display_label, assignment_mode, system_history_id,
          notes, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id) DO UPDATE SET
         version = EXCLUDED.version,
         display_label = EXCLUDED.display_label,
         assignment_mode = EXCLUDED.assignment_mode,
         system_history_id = EXCLUDED.system_history_id,
         notes = EXCLUDED.notes,
         updated_by = EXCLUDED.updated_by,
         updated_at = EXCLUDED.updated_at`,
      [
        input.tenantId,
        version,
        displayLabel,
        input.mode,
        systemHistoryId,
        notes,
        input.actorId,
        now,
      ],
    );

    await tx.run(
      `INSERT INTO tenant_app_version_history
         (tenant_id, version, display_label, assignment_mode, system_history_id,
          notes, changed_by, changed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.tenantId,
        version,
        displayLabel,
        input.mode,
        systemHistoryId,
        notes,
        input.actorId,
        now,
      ],
    );

    await writeAudit(tx, {
      actorId: input.actorId,
      actorType: "admin",
      action: "tenant_app_version.set",
      targetType: "tenant",
      targetId: input.tenantId,
      before: before
        ? {
            version: before.version,
            assignment_mode: before.assignment_mode,
            notes: before.notes,
          }
        : null,
      after: {
        version,
        assignment_mode: input.mode,
        system_history_id: systemHistoryId,
        notes,
      },
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
    });

    const current = await getTenantVersion(input.tenantId, tx);
    if (!current) throw new Error("tenant_app_version_missing_after_set");
    return current;
  });
}

export async function clearTenantVersion(
  tenantId: number,
  actorId: number,
  meta?: { ipAddress?: string | null; userAgent?: string | null },
): Promise<void> {
  return withTransaction(async (tx) => {
    const before = await getTenantVersion(tenantId, tx);
    if (!before) return;
    await tx.run("DELETE FROM tenant_app_version WHERE tenant_id = ?", [tenantId]);
    await writeAudit(tx, {
      actorId,
      actorType: "admin",
      action: "tenant_app_version.clear",
      targetType: "tenant",
      targetId: tenantId,
      before: {
        version: before.version,
        assignment_mode: before.assignment_mode,
        notes: before.notes,
      },
      after: null,
      ipAddress: meta?.ipAddress ?? null,
      userAgent: meta?.userAgent ?? null,
    });
  });
}

// ---------------------------------------------------------------------------
// History: platform (all tenants visible) vs tenant-isolated
// ---------------------------------------------------------------------------

export interface TenantVersionHistoryRow {
  id: number;
  tenant_id: number;
  version: string;
  display_label: string;
  assignment_mode: TenantAssignmentMode;
  system_history_id: number | null;
  notes: string | null;
  changed_by: number | null;
  changed_at: string;
}

export interface AssignedTenantRef {
  tenant_id: number;
  tenant_name: string;
  tenant_slug: string;
  assignment_mode: TenantAssignmentMode;
}

/** Unified row for Super Admin version history (platform + every tenant). */
export interface CombinedVersionHistoryRow {
  /** Stable UI key: platform:<id> | tenant:<id> */
  key: string;
  scope: "platform" | "tenant";
  version: string;
  display_label: string;
  /** Platform: manual|auto|seed. Tenant: manual|system. */
  source: string;
  notes: string | null;
  changed_at: string;
  tenant_id: number | null;
  tenant_name: string | null;
  tenant_slug: string | null;
  /** Tenants currently assigned to this version (platform rows only). */
  assigned_tenants: AssignedTenantRef[];
}

/** Isolated history for one tenant — never returns other tenants' rows. */
export async function listTenantVersionHistory(
  tenantId: number,
  limit = 50,
  dbh: Db = db,
): Promise<TenantVersionHistoryRow[]> {
  const safeLimit = Math.min(Math.max(1, limit), 200);
  return (await dbh.all(
    `SELECT id, tenant_id, version, display_label, assignment_mode,
            system_history_id, notes, changed_by, changed_at
       FROM tenant_app_version_history
      WHERE tenant_id = ?
      ORDER BY changed_at DESC, id DESC
      LIMIT ?`,
    [tenantId, safeLimit],
  )) as TenantVersionHistoryRow[];
}

/**
 * Super Admin timeline: platform system changes + every tenant assignment
 * (Create new / Fetch system), newest first. Tenant rows carry name/slug;
 * platform rows include which tenants currently sit on that version.
 */
export async function listCombinedVersionHistory(
  limit = 100,
  dbh: Db = db,
): Promise<CombinedVersionHistoryRow[]> {
  const safeLimit = Math.min(Math.max(1, limit), 300);

  const [platformRows, tenantRows, currentAssignments] = await Promise.all([
    dbh.all(
      `SELECT id, version, display_label, source, notes, changed_at
         FROM platform_app_version_history
        ORDER BY changed_at DESC, id DESC
        LIMIT ?`,
      [safeLimit],
    ) as Promise<
      {
        id: number;
        version: string;
        display_label: string;
        source: string;
        notes: string | null;
        changed_at: string;
      }[]
    >,
    dbh.all(
      `SELECT h.id, h.tenant_id, h.version, h.display_label, h.assignment_mode,
              h.notes, h.changed_at,
              t.name AS tenant_name, t.slug AS tenant_slug
         FROM tenant_app_version_history h
         JOIN tenants t ON t.id = h.tenant_id
        ORDER BY h.changed_at DESC, h.id DESC
        LIMIT ?`,
      [safeLimit],
    ) as Promise<
      {
        id: number;
        tenant_id: number;
        version: string;
        display_label: string;
        assignment_mode: TenantAssignmentMode;
        notes: string | null;
        changed_at: string;
        tenant_name: string;
        tenant_slug: string;
      }[]
    >,
    dbh.all(
      `SELECT v.tenant_id, v.version, v.assignment_mode,
              t.name AS tenant_name, t.slug AS tenant_slug
         FROM tenant_app_version v
         JOIN tenants t ON t.id = v.tenant_id`,
    ) as Promise<
      {
        tenant_id: number;
        version: string;
        assignment_mode: TenantAssignmentMode;
        tenant_name: string;
        tenant_slug: string;
      }[]
    >,
  ]);

  const byVersion = new Map<string, AssignedTenantRef[]>();
  for (const a of currentAssignments) {
    const list = byVersion.get(a.version) ?? [];
    list.push({
      tenant_id: a.tenant_id,
      tenant_name: a.tenant_name,
      tenant_slug: a.tenant_slug,
      assignment_mode: a.assignment_mode,
    });
    byVersion.set(a.version, list);
  }

  const combined: CombinedVersionHistoryRow[] = [
    ...platformRows.map((r) => ({
      key: `platform:${r.id}`,
      scope: "platform" as const,
      version: r.version,
      display_label: r.display_label,
      source: r.source,
      notes: r.notes,
      changed_at: r.changed_at,
      tenant_id: null,
      tenant_name: null,
      tenant_slug: null,
      assigned_tenants: byVersion.get(r.version) ?? [],
    })),
    ...tenantRows.map((r) => ({
      key: `tenant:${r.id}`,
      scope: "tenant" as const,
      version: r.version,
      display_label: r.display_label,
      source: r.assignment_mode,
      notes: r.notes,
      changed_at: r.changed_at,
      tenant_id: r.tenant_id,
      tenant_name: r.tenant_name,
      tenant_slug: r.tenant_slug,
      assigned_tenants: [] as AssignedTenantRef[],
    })),
  ];

  combined.sort((a, b) => {
    const ta = new Date(a.changed_at).getTime();
    const tb = new Date(b.changed_at).getTime();
    if (tb !== ta) return tb - ta;
    return a.key < b.key ? 1 : -1;
  });

  return combined.slice(0, safeLimit);
}

