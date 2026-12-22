import { Router, type IRouter, type Request, type Response } from "express";
import { db } from "../../db/pg/index";
import { getTenantLogAccess } from "../../services/logAccess";
import { fieldChangesFrom, writeAudit } from "../../services/audit";

import { crmFunctionsForTenant, getCrmOAuthSettings } from "../../services/crmOAuth.js";

const router: IRouter = Router();

// ---------------------------------------------------------------------------
// Audit — Roadmap #84. See admin/users.ts's header for the full rationale; this
// file is its other half. A role IS the permission set, so creating one,
// renaming one, widening its content-type access, granting it a permission key
// or deleting it are all changes to who can do what — and none of them was
// recorded anywhere before this.
//
// Same conventions: a local auditCtx(req) spread into writeAudit, explicit
// write-time field diffs via fieldChangesFrom, and NO ROW for a no-op update.
// ---------------------------------------------------------------------------

function auditCtx(req: Request) {
  return {
    actorId: req.session.userId ?? null,
    actorType: "user" as const,
    tenantId: req.tenantId ?? null,
    module: "admin",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    source: "ui" as const,
  };
}

/** The role fields worth diffing. */
function roleSnapshot(r: RoleRow): Record<string, unknown> {
  return {
    name: r.name,
    slug: r.slug,
    description: r.description,
    content_type_access: r.content_type_access,
    is_system: r.is_system,
  };
}

function kebab(s: string): string {
  return s.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

interface RoleRow {
  id: number;
  tenant_id: number;
  name: string;
  slug: string;
  description: string | null;
  is_system: number;
  content_type_access: string;
  created_at: string;
}

interface RoleUser {
  id: number;
  name: string | null;
  email: string;
  status: string;
}

const VALID_CONTENT_ACCESS = ["promotional", "non_promotional", "both"];

const ROLE_SELECT = "SELECT id, tenant_id, name, slug, description, is_system, content_type_access, created_at FROM roles";

async function usersByRoleIds(
  tdb: NonNullable<Request["tenantDb"]>,
  roleIds: number[],
): Promise<Map<number, RoleUser[]>> {
  const map = new Map<number, RoleUser[]>();
  for (const id of roleIds) map.set(Number(id), []);
  if (roleIds.length === 0) return map;
  const rows = await tdb.all<RoleUser & { role_id: number }>(
    `SELECT ur.role_id AS role_id, u.id AS id, u.name AS name, u.email AS email, u.status AS status
     FROM user_roles ur
     JOIN users u ON u.id = ur.user_id
     ORDER BY u.name, u.email`,
  );
  const wanted = new Set(roleIds.map(Number));
  for (const row of rows) {
    const rid = Number(row.role_id);
    if (!wanted.has(rid)) continue;
    map.get(rid)?.push({
      id: Number(row.id),
      name: row.name,
      email: row.email,
      status: row.status,
    });
  }
  return map;
}

function withUsers(row: RoleRow, users: RoleUser[]) {
  return { ...row, users };
}

function pgConstraint(err: unknown): { code?: string; constraint?: string; message: string } {
  const e = err as { code?: string; constraint?: string; message?: string };
  return { code: e.code, constraint: e.constraint, message: e.message ?? String(err) };
}

function friendlyRoleDeleteError(err: unknown): string {
  const { code, constraint, message } = pgConstraint(err);
  const blob = `${constraint ?? ""} ${message}`;
  if (code === "23503" || /foreign key|violates foreign key/i.test(message)) {
    if (/stages_owner_role_id|on table "stages"/i.test(blob)) {
      return "Cannot delete this role because it is still the owner of one or more workflow stages. Reassign those stages first.";
    }
    if (/transitions_required_role_id|on table "transitions"/i.test(blob)) {
      return "Cannot delete this role because it is still required on one or more workflow transitions. Reassign those transitions first.";
    }
    if (/user_roles/i.test(blob)) {
      return "Cannot delete this role because users are still assigned to it. Remove those users first.";
    }
    if (/\bpermissions\b/i.test(blob)) {
      return "Cannot delete this role because it still has workflow permissions assigned.";
    }
    return "Cannot delete this role because it is still in use. Remove its workflow and user assignments first.";
  }
  return "Cannot delete this role right now. Please try again.";
}

router.get("/", async (req: Request, res: Response) => {
  const all = await req.tenantDb!.all<RoleRow>(`${ROLE_SELECT} ORDER BY is_system DESC, name`);
  // The built-in CRM Approver role is not shown to a tenant with no CRM function switched on.
  const crm = crmFunctionsForTenant(await getCrmOAuthSettings(req.tenantDb!));
  const rows = crm.distribution || crm.email_template ? all : all.filter((r) => r.slug !== "crm-approver");
  const byRole = await usersByRoleIds(req.tenantDb!, rows.map((r) => r.id));
  res.json(rows.map((r) => withUsers(r, byRole.get(r.id) ?? [])));
});

router.get("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const row = await req.tenantDb!.get<RoleRow>(`${ROLE_SELECT} WHERE id = ?`, [id]);
  if (!row) { res.status(404).json({ error: "not_found" }); return; }
  const byRole = await usersByRoleIds(req.tenantDb!, [id]);
  res.json(withUsers(row, byRole.get(id) ?? []));
});

router.post("/", async (req: Request, res: Response) => {
  const { name, slug, description } = req.body ?? {};
  if (!name || typeof name !== "string" || !name.trim()) {
    res.status(400).json({ error: "name is required" }); return;
  }
  const finalSlug = (typeof slug === "string" && slug.trim()) ? kebab(slug) : kebab(name);
  if (!finalSlug) { res.status(400).json({ error: "slug could not be generated" }); return; }

  const conflict = await req.tenantDb!.get<{ id: number }>(`${ROLE_SELECT} WHERE slug = ?`, [finalSlug]);
  if (conflict) { res.status(409).json({ error: "slug already exists for this tenant" }); return; }

  const result = await req.tenantDb!.run(
    "INSERT INTO roles (name, slug, description, is_system) VALUES (?, ?, ?, 0)",
    [name.trim(), finalSlug, description ?? null],
  );
  const row = (await req.tenantDb!.get<RoleRow>(`${ROLE_SELECT} WHERE id = ?`, [result.lastInsertRowid]))!;

  await writeAudit(db, {
    ...auditCtx(req),
    action: "role.create",
    entityType: "role",
    entityId: String(row.id),
    entityLabel: row.name,
    targetType: "roles",
    targetId: row.id,
    after: roleSnapshot(row),
  });

  res.status(201).json(row);
});

router.put("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<RoleRow>(`${ROLE_SELECT} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const { name, slug, description } = req.body ?? {};
  if (!name || typeof name !== "string" || !name.trim()) {
    res.status(400).json({ error: "name is required" }); return;
  }
  const newSlug = (typeof slug === "string" && slug.trim()) ? kebab(slug) : existing.slug;
  if (newSlug !== existing.slug) {
    const conflict = await req.tenantDb!.get<{ id: number }>(`${ROLE_SELECT} WHERE slug = ? AND id != ?`, [newSlug, id]);
    if (conflict) { res.status(409).json({ error: "slug already exists for this tenant" }); return; }
  }

  // Content-type access. Omitted field leaves the current value untouched.
  const { content_type_access } = req.body ?? {};
  let access = existing.content_type_access;
  if (content_type_access !== undefined) {
    if (typeof content_type_access !== "string" || !VALID_CONTENT_ACCESS.includes(content_type_access)) {
      res.status(400).json({ error: "invalid_content_type_access" }); return;
    }
    access = content_type_access;
  }

  await req.tenantDb!.run(
    "UPDATE roles SET name = ?, slug = ?, description = ?, content_type_access = ? WHERE id = ?",
    [name.trim(), newSlug, description ?? null, access, id],
  );
  const row = (await req.tenantDb!.get<RoleRow>(`${ROLE_SELECT} WHERE id = ?`, [id]))!;

  // No row when nothing actually changed — an audit log is a record of changes,
  // and a PUT that re-submits the same values is not one. Same rule as
  // admin/users.ts's auditUpdate; see that file's header.
  const { changedFields, fieldChanges } = fieldChangesFrom(roleSnapshot(existing), roleSnapshot(row));
  if (fieldChanges.length > 0) {
    await writeAudit(db, {
      ...auditCtx(req),
      action: "role.update",
      entityType: "role",
      entityId: String(id),
      entityLabel: row.name,
      targetType: "roles",
      targetId: id,
      before: roleSnapshot(existing),
      after: roleSnapshot(row),
      changedFields,
      fieldChanges,
    });
  }

  res.json(row);
});

// GET /:id/permissions — list granted permission keys for a role
router.get("/:id/permissions", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const role = await req.tenantDb!.get<{ id: number }>(`${ROLE_SELECT} WHERE id = ?`, [id]);
  if (!role) { res.status(404).json({ error: "not_found" }); return; }
  const rows = await req.tenantDb!.all<{ permission_key: string }>(
    "SELECT permission_key FROM role_permissions WHERE role_id = ? ORDER BY permission_key",
    [id],
  );
  res.json(rows.map((r) => r.permission_key));
});

// PATCH /:id/permissions — grant or revoke a single permission key
// Body: { permission_key: string, granted: boolean }
router.patch("/:id/permissions", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const role = await req.tenantDb!.get<RoleRow>(`${ROLE_SELECT} WHERE id = ?`, [id]);
  if (!role) { res.status(404).json({ error: "not_found" }); return; }

  const { permission_key, granted } = req.body ?? {};
  if (typeof permission_key !== "string" || !permission_key.trim()) {
    res.status(400).json({ error: "permission_key is required" }); return;
  }
  const key = permission_key.trim();
  if (key === "audit.view" || key === "audit.export" || key === "error.view") {
    const access = await getTenantLogAccess(db, req.session.tenantId!);
    if (
      ((key === "audit.view" || key === "audit.export") && !access.audit_log_enabled) ||
      (key === "error.view" && !access.error_log_enabled) ||
      (key === "audit.export" && !access.audit_log_export_enabled)
    ) {
      res.status(404).json({ error: "not_found" });
      return;
    }
  }

  // Read the prior state so the no-op rule applies here too: re-granting a
  // permission the role already has, or revoking one it never had, changes
  // nothing and is not an event. Both statements below are idempotent
  // (ON CONFLICT DO NOTHING / a DELETE matching no rows), so without this check
  // the log would fill with entries for clicks that did nothing.
  const heldBefore = await req.tenantDb!.get<{ permission_key: string }>(
    "SELECT permission_key FROM role_permissions WHERE role_id = ? AND permission_key = ?",
    [id, key],
  );
  const hadIt = !!heldBefore;
  const wantIt = !!granted;

  if (granted) {
    await req.tenantDb!.run(
      "INSERT INTO role_permissions (role_id, permission_key) VALUES (?, ?) ON CONFLICT DO NOTHING",
      [id, key],
    );
  } else {
    await req.tenantDb!.run(
      "DELETE FROM role_permissions WHERE role_id = ? AND permission_key = ?",
      [id, key],
    );
  }

  if (hadIt !== wantIt) {
    await writeAudit(db, {
      ...auditCtx(req),
      action: wantIt ? "role.permission.grant" : "role.permission.revoke",
      entityType: "role",
      entityId: String(id),
      entityLabel: role.name,
      targetType: "roles",
      targetId: id,
      after: { role_id: id, role_name: role.name, permission_key: key, granted: wantIt },
      changedFields: ["permission"],
      fieldChanges: [{ field: "permission", old: hadIt ? key : null, new: wantIt ? key : null }],
    });
  }

  const rows = await req.tenantDb!.all<{ permission_key: string }>(
    "SELECT permission_key FROM role_permissions WHERE role_id = ? ORDER BY permission_key",
    [id],
  );
  res.json(rows.map((r) => r.permission_key));
});

router.delete("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<RoleRow>(`${ROLE_SELECT} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }
  if (existing.is_system === 1) {
    res.status(409).json({ error: "Cannot delete a system role." });
    return;
  }

  const [stages, transitions, assignedUsers, legacyPerms] = await Promise.all([
    req.tenantDb!.get<{ n: number }>("SELECT COUNT(*) AS n FROM stages WHERE owner_role_id = ?", [id]),
    req.tenantDb!.get<{ n: number }>("SELECT COUNT(*) AS n FROM transitions WHERE required_role_id = ?", [id]),
    req.tenantDb!.get<{ n: number }>("SELECT COUNT(*) AS n FROM user_roles WHERE role_id = ?", [id]),
    req.tenantDb!.get<{ n: number }>("SELECT COUNT(*) AS n FROM permissions WHERE role_id = ?", [id]),
  ]);

  const reasons: string[] = [];
  if ((stages?.n ?? 0) > 0) reasons.push(`${stages!.n} workflow stage(s)`);
  if ((transitions?.n ?? 0) > 0) reasons.push(`${transitions!.n} workflow transition(s)`);
  if ((assignedUsers?.n ?? 0) > 0) reasons.push(`${assignedUsers!.n} assigned user(s)`);
  if ((legacyPerms?.n ?? 0) > 0) reasons.push("workflow permission records");
  if (reasons.length > 0) {
    res.status(409).json({
      error: `Cannot delete this role because it is still used by ${reasons.join(", ")}. Remove those links first.`,
    });
    return;
  }

  // The permission keys go into the before snapshot as well as the role's own
  // columns: once the role row is gone, role_permissions is gone with it, and
  // the audit entry is the only remaining record of what the deleted role could
  // actually do.
  const heldPermissions = await req.tenantDb!.all<{ permission_key: string }>(
    "SELECT permission_key FROM role_permissions WHERE role_id = ? ORDER BY permission_key", [id],
  );

  try {
    await req.tenantDb!.run("DELETE FROM roles WHERE id = ?", [id]);
  } catch (err) {
    res.status(409).json({ error: friendlyRoleDeleteError(err) });
    return;
  }

  await writeAudit(db, {
    ...auditCtx(req),
    action: "role.delete",
    entityType: "role",
    entityId: String(id),
    entityLabel: existing.name,
    targetType: "roles",
    targetId: id,
    before: {
      ...roleSnapshot(existing),
      permission_keys: heldPermissions.map((p) => p.permission_key),
    },
  });

  res.json({ ok: true });
});

export default router;
