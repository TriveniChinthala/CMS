import { Router, type IRouter, type Request, type Response } from "express";
import bcrypt from "bcryptjs";
import { BCRYPT_COST, createUser, isEmail } from "../../services/userProvisioning";
import { db as rawDb, withTransaction } from "../../db/pg/index";
import { fieldChangesFrom, writeAudit } from "../../services/audit";

const router: IRouter = Router();

const TENANT_ADMIN_SLUG = "tenant-admin";

// ---------------------------------------------------------------------------
// Audit — Roadmap #84 ("Object-level audit (users, roles, config changes).
// Field-level tracking. Audit reporting.")
//
// Account administration was the largest un-audited surface in this
// application: system_audit_log, the hash-chained append-only table from
// migration 061, was already written by 22 admin route files, but NOT by this
// one — so creating an account, changing its email, disabling it, resetting its
// password and granting or revoking a role all left no trace anywhere. For a
// 21 CFR Part 11 system those are exactly the events an inspector asks to see,
// and "who was given the Tenant Admin role, by whom, and when" had no answer.
//
// The call shape below is copied verbatim from the existing convention (see
// admin/controlled-vocabularies.ts, admin/mlr-items.ts, admin/regulatory-rules.ts
// and seven others): a local auditCtx(req) spread into a writeAudit call
// carrying action / entityType / entityId / entityLabel / targetType / targetId
// and before+after snapshots. Nothing new is invented here.
//
// FIELD-LEVEL TRACKING. writeAudit already computes a per-field diff at write
// time whenever a caller passes object-shaped `before` AND `after` (see
// services/audit.ts — it calls fieldChangesFrom and fills field_changes and
// changed_fields). So the diff capability was present and unused. The update
// paths below compute it EXPLICITLY with the same fieldChangesFrom, rather than
// leaning on that fallback, for one reason: having the array in hand is what
// lets them detect a no-op (see NO-OP UPDATES below). Single-fact events
// (grant, revoke, password reset) pass a hand-built one-entry fieldChanges,
// matching how routes/assets.ts and routes/documents.ts already record theirs.
//
// NO-OP UPDATES. A PUT that changes nothing writes NO ROW. The audit log is an
// evidentiary record of changes; a row whose diff is empty asserts that
// something happened when nothing did, and at scale it buries the real entries.
// The decision is implemented once, in auditUpdate() below, so both no-op paths
// (this file's and roles.ts's) behave identically.
//
// NO user.delete ACTION. This API has no endpoint that deletes a user —
// deactivation is PUT /:id with status: 'disabled', which the update audit
// covers and reports as a status field change. Recorded here because the
// absence of a delete audit is otherwise indistinguishable from an omission.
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

/** The user fields worth diffing. password_hash is never among them. */
type AuditableUser = Record<string, unknown>;

function userSnapshot(u: UserRow): AuditableUser {
  return {
    email: u.email,
    name: u.name,
    status: u.status,
    designer_type: u.designer_type ?? null,
  };
}

/**
 * Write an update audit row, or nothing at all when no field actually changed.
 *
 * Returns whether a row was written, so callers (and the tests) can assert the
 * no-op behaviour rather than infer it.
 */
async function auditUpdate(
  req: Request,
  entry: {
    action: string;
    entityType: string;
    entityId: number;
    entityLabel: string;
    targetType: string;
    before: Record<string, unknown>;
    after: Record<string, unknown>;
  },
): Promise<boolean> {
  const { changedFields, fieldChanges } = fieldChangesFrom(entry.before, entry.after);
  if (fieldChanges.length === 0) return false;
  await writeAudit(rawDb, {
    ...auditCtx(req),
    action: entry.action,
    entityType: entry.entityType,
    entityId: String(entry.entityId),
    entityLabel: entry.entityLabel,
    targetType: entry.targetType,
    targetId: entry.entityId,
    before: entry.before,
    after: entry.after,
    changedFields,
    fieldChanges,
  });
  return true;
}

interface UserRow {
  id: number;
  tenant_id: number;
  email: string;
  name: string | null;
  status: string;
  last_login_at: string | null;
  created_at: string;
  // Already selected by USER_SELECT below; declared so the audit snapshot can
  // diff it without widening the type at every call site.
  designer_type: string | null;
}

interface UserWithRoles extends UserRow {
  roles: Array<{ id: number; name: string; slug: string; scope_json: unknown }>;
}

const USER_SELECT =
  "SELECT id, tenant_id, email, name, status, last_login_at, created_at, designer_type FROM users";

async function getDivisionsForUser(req: Request, userId: number): Promise<number[]> {
  const rows = await req.tenantDb!.all<{ division_id: number }>(
    "SELECT division_id FROM user_divisions WHERE user_id = ? ORDER BY division_id",
    [userId],
  );
  return rows.map((r) => r.division_id);
}

async function getRolesForUser(req: Request, userId: number) {
  const rows = await req.tenantDb!.all<{
    id: number;
    name: string;
    slug: string;
    scope_json: string | null;
    user_role_id: number;
  }>(
    `SELECT ur.id AS user_role_id, r.id AS id, r.name AS name, r.slug AS slug, ur.scope_json AS scope_json
     FROM user_roles ur
     JOIN roles r ON r.id = ur.role_id
     WHERE ur.user_id = ?
     ORDER BY r.name`,
    [userId],
  );
  return rows.map((row) => ({
    user_role_id: row.user_role_id,
    id: row.id,
    name: row.name,
    slug: row.slug,
    scope_json: row.scope_json ? safeJson(row.scope_json) : {},
  }));
}

function safeJson(s: string): unknown {
  try { return JSON.parse(s); } catch { return {}; }
}

async function withRoles(req: Request, user: UserRow): Promise<UserWithRoles & { division_ids: number[] }> {
  const [roles, division_ids] = await Promise.all([
    getRolesForUser(req, user.id),
    getDivisionsForUser(req, user.id),
  ]);
  return { ...user, roles, division_ids };
}

/* ------------------------------------------------------------------ */
/* Tenant Admin gate                                                  */
/* ------------------------------------------------------------------ */
router.use(async (req: Request, res: Response, next) => {
  const userId = req.session?.userId;
  if (!userId) {
    res.status(401).json({ error: "unauthenticated" });
    return;
  }
  const hasAdmin = await req.tenantDb!.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM user_roles ur
     JOIN roles r ON r.id = ur.role_id
     WHERE ur.user_id = ? AND r.slug = ?`,
    [userId, TENANT_ADMIN_SLUG],
  );
  if (!hasAdmin || hasAdmin.n === 0) {
    res.status(403).json({ error: "Tenant Admin role required to manage users." });
    return;
  }
  next();
});

/* ------------------------------------------------------------------ */
/* GET /admin/users                                                   */
/* ------------------------------------------------------------------ */
router.get("/", async (req: Request, res: Response) => {
  const users = await req.tenantDb!.all<UserRow>(`${USER_SELECT} ORDER BY created_at DESC`);
  res.json(await Promise.all(users.map((u) => withRoles(req, u))));
});

/* ------------------------------------------------------------------ */
/* GET /admin/users/:id                                               */
/* ------------------------------------------------------------------ */
router.get("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const u = await req.tenantDb!.get<UserRow>(`${USER_SELECT} WHERE id = ?`, [id]);
  if (!u) { res.status(404).json({ error: "not_found" }); return; }
  res.json(await withRoles(req, u));
});

/* ------------------------------------------------------------------ */
/* POST /admin/users                                                  */
/* ------------------------------------------------------------------ */
router.post("/", async (req: Request, res: Response) => {
  const { email, name, password, initial_role_ids, division_ids, designer_type } = req.body ?? {};

  if (!isEmail(email)) { res.status(400).json({ error: "invalid_email" }); return; }
  if (typeof name !== "string" || !name.trim()) {
    res.status(400).json({ error: "name_required" }); return;
  }
  if (typeof password !== "string" || password.length < 8) {
    res.status(400).json({ error: "password_too_short" }); return;
  }
  if (initial_role_ids !== undefined) {
    if (!Array.isArray(initial_role_ids) || initial_role_ids.some((x) => !Number.isFinite(Number(x)))) {
      res.status(400).json({ error: "invalid_role_ids" }); return;
    }
  }
  // Division is mandatory at creation: at least one ACTIVE division must be
  // assigned (every tenant has at least the auto-provisioned Common division).
  if (!Array.isArray(division_ids) || division_ids.length === 0 ||
      division_ids.some((x) => !Number.isFinite(Number(x)))) {
    res.status(400).json({ error: "division_required" }); return;
  }
  const validDivisionIds: number[] = [];
  for (const divId of division_ids) {
    const div = await req.tenantDb!.get<{ id: number }>(
      "SELECT id FROM divisions WHERE id = ? AND status = 'active'", [Number(divId)],
    );
    if (div) validDivisionIds.push(div.id);
  }
  if (validDivisionIds.length === 0) {
    res.status(400).json({ error: "division_required" }); return;
  }
  if (designer_type !== undefined && designer_type !== null &&
      designer_type !== "internal" && designer_type !== "external") {
    res.status(400).json({ error: "invalid_designer_type" }); return;
  }

  // The account itself is created by services/userProvisioning.ts's createUser,
  // which is also what the SSO just-in-time path calls (Roadmap #11). The
  // request-shape validation above stays here, where the 400 codes belong; the
  // creation rules that must hold no matter who is creating the account — the
  // CMS-101 seat cap, email normalisation, the duplicate/23505 pair, division
  // membership and the CMS-132 landing-page rule — live in that one function.
  const outcome = await createUser(req.tenantDb!, rawDb, req.tenantId!, {
    email,
    name,
    password,
    divisionIds: validDivisionIds,
    roleIds: Array.isArray(initial_role_ids) ? initial_role_ids.map((r) => Number(r)) : [],
    designerType: designer_type ?? null,
  });

  if (!outcome.ok) {
    switch (outcome.error) {
      case "invalid_email":
      case "name_required":
        res.status(400).json({ error: outcome.error });
        return;
      case "tenant_user_limit_reached":
        res.status(409).json({ error: outcome.error, max_users: outcome.maxUsers });
        return;
      case "email_already_exists":
        res.status(409).json({ error: outcome.error });
        return;
      case "no_division_available":
        // Unreachable from this route — validDivisionIds is non-empty by the
        // check above — but handled rather than silently falling through.
        res.status(400).json({ error: "division_required" });
        return;
    }
  }

  const created = (await req.tenantDb!.get<UserRow>(`${USER_SELECT} WHERE id = ?`, [outcome.userId]))!;
  const withRolesAndDivisions = await withRoles(req, created);

  // No `before` — the account did not exist. The roles granted at creation are
  // part of the after snapshot because "created WITH Tenant Admin" and "created,
  // then granted Tenant Admin" are different events and the log should not
  // flatten them into the same shape.
  await writeAudit(rawDb, {
    ...auditCtx(req),
    action: "user.create",
    entityType: "user",
    entityId: String(created.id),
    entityLabel: created.email,
    targetType: "users",
    targetId: created.id,
    after: {
      ...userSnapshot(created),
      role_ids: withRolesAndDivisions.roles.map((r) => r.id),
      role_slugs: withRolesAndDivisions.roles.map((r) => r.slug),
      division_ids: withRolesAndDivisions.division_ids,
    },
  });

  res.status(201).json(withRolesAndDivisions);
});

/* ------------------------------------------------------------------ */
/* PUT /admin/users/:id   (email, name, status, divisions, designer)  */
/* ------------------------------------------------------------------ */
router.put("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }

  const existing = await req.tenantDb!.get<UserRow>(`${USER_SELECT} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const { email, name, status, division_ids, designer_type } = req.body ?? {};
  const updates: string[] = [];
  const params: unknown[] = [];

  if (designer_type !== undefined) {
    if (designer_type !== null && designer_type !== "internal" && designer_type !== "external") {
      res.status(400).json({ error: "invalid_designer_type" }); return;
    }
    updates.push("designer_type = ?"); params.push(designer_type);
  }

  if (email !== undefined) {
    if (!isEmail(email)) { res.status(400).json({ error: "invalid_email" }); return; }
    const normEmail = String(email).trim().toLowerCase();
    if (normEmail !== existing.email.toLowerCase()) {
      const conflict = await req.tenantDb!.get<{ id: number }>(
        "SELECT id FROM users WHERE LOWER(email) = ? AND id != ?",
        [normEmail, id],
      );
      if (conflict) { res.status(409).json({ error: "email_already_exists" }); return; }
      updates.push("email = ?"); params.push(normEmail);
    }
  }

  if (name !== undefined) {
    if (typeof name !== "string" || !name.trim()) {
      res.status(400).json({ error: "name_required" }); return;
    }
    updates.push("name = ?"); params.push(name.trim());
  }
  if (status !== undefined) {
    if (status !== "active" && status !== "disabled") {
      res.status(400).json({ error: "invalid_status" }); return;
    }
    // Disabling self-protection: disabling yourself would let you log out and never log back in.
    if (status === "disabled" && id === req.session?.userId) {
      res.status(409).json({ error: "Cannot disable your own account." }); return;
    }
    // Re-enabling takes a seat back, so it is held to the same cap as creating.
    if (status === "active" && existing.status !== "active") {
      const tenantRow = await rawDb.get<{ max_users: number | null }>(
        "SELECT max_users FROM tenants WHERE id = ?", [req.tenantId!],
      );
      if (tenantRow?.max_users != null) {
        const countRow = await req.tenantDb!.get<{ c: number }>("SELECT COUNT(*) AS c FROM users WHERE status = 'active'");
        if ((countRow?.c ?? 0) >= tenantRow.max_users) {
          res.status(409).json({ error: "tenant_user_limit_reached", max_users: tenantRow.max_users }); return;
        }
      }
    }
    updates.push("status = ?"); params.push(status);
  }

  if (updates.length > 0) {
    params.push(id);
    try {
      await req.tenantDb!.run(`UPDATE users SET ${updates.join(", ")} WHERE id = ?`, params);
    } catch (err) {
      const e = err as { code?: string };
      if (e.code === "23505") {
        res.status(409).json({ error: "email_already_exists" });
        return;
      }
      throw err;
    }
  }

  // Captured before the division rewrite below so the diff covers it too —
  // division membership is an access-control fact, not a cosmetic one.
  const divisionsBefore = await getDivisionsForUser(req, id);

  // Replace division assignments when division_ids is provided.
  if (Array.isArray(division_ids)) {
    const validIds = division_ids
      .map((x: unknown) => Number(x))
      .filter((n) => Number.isFinite(n));
    await req.tenantDb!.run("DELETE FROM user_divisions WHERE user_id = ?", [id]);
    for (const divId of validIds) {
      const div = await req.tenantDb!.get<{ id: number }>("SELECT id FROM divisions WHERE id = ? AND status = 'active'", [divId]);
      if (!div) continue;
      try {
        await req.tenantDb!.run(
          "INSERT INTO user_divisions (user_id, division_id) VALUES (?, ?) ON CONFLICT DO NOTHING",
          [id, divId],
        );
      } catch { /* ignore duplicate */ }
    }
  }

  const updated = (await req.tenantDb!.get<UserRow>(`${USER_SELECT} WHERE id = ?`, [id]))!;
  const divisionsAfter = await getDivisionsForUser(req, id);

  // Writes nothing when nothing changed — see NO-OP UPDATES in the header.
  await auditUpdate(req, {
    action: "user.update",
    entityType: "user",
    entityId: id,
    entityLabel: updated.email,
    targetType: "users",
    before: { ...userSnapshot(existing), division_ids: divisionsBefore },
    after: { ...userSnapshot(updated), division_ids: divisionsAfter },
  });

  res.json(await withRoles(req, updated));
});

/* ------------------------------------------------------------------ */
/* POST /admin/users/:id/reset-password                               */
/* CMS-106: the tenant admin now chooses the new password directly --  */
/* no more random generation to relay through a side channel.          */
/* ------------------------------------------------------------------ */
router.post("/:id/reset-password", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }

  const { password } = req.body ?? {};
  if (typeof password !== "string" || password.length < 8) {
    res.status(400).json({ error: "password_too_short" }); return;
  }

  const existing = await req.tenantDb!.get<UserRow>(`${USER_SELECT} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const hash = await bcrypt.hash(password, BCRYPT_COST);
  // Step 22b: bump password_changed_at so any live sessions for this
  // user are invalidated by requireUser's stale-session check on their
  // next request (parallel to self-service change-password).
  await req.tenantDb!.run(
    "UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ?",
    [hash, new Date().toISOString(), id],
  );

  // The event is audited; the secret is not. No before/after snapshot is passed
  // at all, rather than passing hashes and relying on writeAudit's redaction —
  // an admin-chosen password's hash has no audit value and every reason not to
  // be in a table people are given read access to. The one-entry fieldChanges
  // uses the "(previous)" / "(reset)" placeholder shape routes/documents.ts
  // already uses for changes whose values must not be recorded.
  await writeAudit(rawDb, {
    ...auditCtx(req),
    action: "user.password_reset",
    entityType: "user",
    entityId: String(id),
    entityLabel: existing.email,
    targetType: "users",
    targetId: id,
    after: { user_id: id, email: existing.email, reset_by_admin: true },
    changedFields: ["password_hash"],
    fieldChanges: [{ field: "password_hash", old: "(previous)", new: "(reset)" }],
    reason: "Password reset by tenant administrator",
  });

  res.json({ ok: true });
});

/* ------------------------------------------------------------------ */
/* POST /admin/users/:id/roles                                        */
/* ------------------------------------------------------------------ */
router.post("/:id/roles", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }

  const user = await req.tenantDb!.get<UserRow>(`${USER_SELECT} WHERE id = ?`, [id]);
  if (!user) { res.status(404).json({ error: "not_found" }); return; }

  const { role_id, scope_json } = req.body ?? {};
  const rid = Number(role_id);
  if (!Number.isFinite(rid)) { res.status(400).json({ error: "invalid_role_id" }); return; }

  const role = await req.tenantDb!.get<{ id: number; name: string; slug: string }>(
    "SELECT id, name, slug FROM roles WHERE id = ?", [rid],
  );
  if (!role) { res.status(404).json({ error: "role_not_found" }); return; }

  let scopeStr = "{}";
  if (scope_json !== undefined) {
    if (typeof scope_json !== "object" || scope_json === null || Array.isArray(scope_json)) {
      res.status(400).json({ error: "scope_json_must_be_object" }); return;
    }
    scopeStr = JSON.stringify(scope_json);
  }

  const dup = await req.tenantDb!.get<{ id: number }>(
    "SELECT id FROM user_roles WHERE user_id = ? AND role_id = ?",
    [id, rid],
  );
  if (dup) { res.status(409).json({ error: "role_already_assigned" }); return; }

  const result = await req.tenantDb!.run(
    "INSERT INTO user_roles (user_id, role_id, scope_json) VALUES (?, ?, ?)",
    [id, rid, scopeStr],
  );

  // The single most consequential event on this surface: this is how someone
  // becomes a Tenant Admin. The role is named as well as numbered, so the log
  // still says what was granted after the role row is renamed or deleted.
  await writeAudit(rawDb, {
    ...auditCtx(req),
    action: "user.role.grant",
    entityType: "user",
    entityId: String(id),
    entityLabel: user.email,
    targetType: "users",
    targetId: id,
    after: {
      user_id: id, user_email: user.email,
      role_id: rid, role_name: role.name, role_slug: role.slug,
      scope_json: JSON.parse(scopeStr),
    },
    changedFields: ["role"],
    fieldChanges: [{ field: "role", old: null, new: `${role.name} (${role.slug})` }],
  });

  res.status(201).json({
    id: Number(result.lastInsertRowid),
    user_id: id,
    role_id: rid,
    scope_json: JSON.parse(scopeStr),
  });
});

/* ------------------------------------------------------------------ */
/* DELETE /admin/users/:id/roles/:roleId                              */
/*   Atomic last-admin protection via a PostgreSQL transaction.       */
/* ------------------------------------------------------------------ */
router.delete("/:id/roles/:roleId", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const roleId = Number(req.params.roleId);
  if (!Number.isFinite(id) || !Number.isFinite(roleId)) {
    res.status(400).json({ error: "invalid_id" }); return;
  }

  const tenantId = req.tenantId!;

  type TxResult =
    | { ok: true; changes: number; email: string; roleName: string; roleSlug: string }
    | { ok: false; status: 404 | 409; error: string };

  const result = await withTransaction(async (tx): Promise<TxResult> => {
    // Confirm user is in tenant
    const user = await tx.get<{ id: number; email: string }>(
      "SELECT id, email FROM users WHERE id = ? AND tenant_id = ?",
      [id, tenantId],
    );
    if (!user) return { ok: false, status: 404, error: "user_not_found" };

    // Confirm assignment exists (tenant-scoped). name is selected alongside
    // slug so the audit row below can say WHICH role was revoked in the words
    // an administrator would recognise, and keep saying it after the role is
    // renamed or deleted.
    const assignment = await tx.get<{ id: number; slug: string; name: string }>(
      `SELECT ur.id, r.slug, r.name FROM user_roles ur
         JOIN roles r ON r.id = ur.role_id
         WHERE ur.user_id = ? AND ur.role_id = ? AND ur.tenant_id = ?`,
      [id, roleId, tenantId],
    );
    if (!assignment) return { ok: false, status: 404, error: "assignment_not_found" };

    // Last-admin protection
    if (assignment.slug === TENANT_ADMIN_SLUG) {
      const remaining = (await tx.get<{ n: number }>(
        `SELECT COUNT(DISTINCT u.id) AS n
           FROM users u
           JOIN user_roles ur ON ur.user_id = u.id AND ur.tenant_id = u.tenant_id
           JOIN roles r ON r.id = ur.role_id AND r.tenant_id = u.tenant_id
           WHERE u.tenant_id = ?
             AND u.status = 'active'
             AND r.slug = ?
             AND NOT (u.id = ? AND ur.role_id = ?)`,
        [tenantId, TENANT_ADMIN_SLUG, id, roleId],
      ))!;
      if (remaining.n === 0) {
        return { ok: false, status: 409, error: "Cannot remove last Tenant Admin." };
      }
    }

    const r = await tx.run("DELETE FROM user_roles WHERE id = ? AND tenant_id = ?", [
      assignment.id,
      tenantId,
    ]);
    return {
      ok: true, changes: r.changes,
      email: user.email, roleName: assignment.name, roleSlug: assignment.slug,
    };
  });

  if (!result.ok) {
    res.status(result.status).json({ error: result.error });
    return;
  }

  // Audited AFTER the transaction commits, not inside it. The audit write is
  // fail-open (services/audit.ts swallows its own errors) and this transaction
  // carries the last-admin protection — putting the write inside would mean a
  // revoke that the tx rolled back could still have appended a chained row to
  // an append-only table, which is the one thing that table must never contain.
  await writeAudit(rawDb, {
    ...auditCtx(req),
    action: "user.role.revoke",
    entityType: "user",
    entityId: String(id),
    entityLabel: result.email,
    targetType: "users",
    targetId: id,
    before: {
      user_id: id, user_email: result.email,
      role_id: roleId, role_name: result.roleName, role_slug: result.roleSlug,
    },
    changedFields: ["role"],
    fieldChanges: [{ field: "role", old: `${result.roleName} (${result.roleSlug})`, new: null }],
  });

  res.status(204).end();
});

/* ------------------------------------------------------------------ */
/* PATCH /admin/users/:id/roles/:roleId — update scope_json (DAC)     */
/*   Body: { scope_json: { brand_ids?: number[],                      */
/*                         category_ids?: number[] } | {} }           */
/*                                                                    */
/*   The two scopes are independent and both are stored in this one   */
/*   column, so the handler rebuilds scope_json from BOTH keys. A     */
/*   body naming only one of them clears the other — the same         */
/*   whole-object replacement semantics this endpoint always had, now */
/*   with two keys instead of one. Callers that mean "leave brands    */
/*   alone" send the brand ids back.                                  */
/* ------------------------------------------------------------------ */
router.patch("/:id/roles/:roleId", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const roleId = Number(req.params.roleId);
  if (!Number.isFinite(id) || !Number.isFinite(roleId)) {
    res.status(400).json({ error: "invalid_id" }); return;
  }

  const assignment = await req.tenantDb!.get<{ id: number; scope_json: string | null }>(
    "SELECT id, scope_json FROM user_roles WHERE user_id = ? AND role_id = ?",
    [id, roleId],
  );
  if (!assignment) { res.status(404).json({ error: "assignment_not_found" }); return; }

  const { scope_json } = req.body ?? {};
  if (typeof scope_json !== "object" || scope_json === null || Array.isArray(scope_json)) {
    res.status(400).json({ error: "scope_json_must_be_object" }); return;
  }
  // Validate brand_ids when present: array of numbers referencing this tenant's brands.
  if (scope_json.brand_ids !== undefined) {
    if (!Array.isArray(scope_json.brand_ids) || scope_json.brand_ids.some((b: unknown) => typeof b !== "number" || !Number.isFinite(b))) {
      res.status(400).json({ error: "brand_ids_must_be_number_array" }); return;
    }
    if (scope_json.brand_ids.length > 0) {
      const ph = scope_json.brand_ids.map(() => "?").join(",");
      const found = await req.tenantDb!.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM brands WHERE id IN (${ph})`,
        scope_json.brand_ids,
      );
      if ((found?.n ?? 0) !== scope_json.brand_ids.length) {
        res.status(400).json({ error: "invalid_brand_id" }); return;
      }
    }
  }

  // Roadmap #12 — category_ids, validated exactly as brand_ids is.
  if (scope_json.category_ids !== undefined) {
    if (!Array.isArray(scope_json.category_ids) || scope_json.category_ids.some((c: unknown) => typeof c !== "number" || !Number.isFinite(c))) {
      res.status(400).json({ error: "category_ids_must_be_number_array" }); return;
    }
    if (scope_json.category_ids.length > 0) {
      const ph = scope_json.category_ids.map(() => "?").join(",");
      const found = await req.tenantDb!.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM document_categories WHERE id IN (${ph})`,
        scope_json.category_ids,
      );
      if ((found?.n ?? 0) !== scope_json.category_ids.length) {
        res.status(400).json({ error: "invalid_category_id" }); return;
      }
    }
  }

  // An EMPTY array is treated as "no scope" rather than "scoped to nothing".
  // The distinction is not academic: getBrandScopeForUser / getCategoryScopeForUser
  // report a user as SCOPED whenever the key is present, so persisting
  // {"category_ids":[]} would leave them able to read nothing at all — which
  // is never what clearing a scope in the UI is meant to do.
  const brandIds = Array.isArray(scope_json.brand_ids) && scope_json.brand_ids.length > 0
    ? (scope_json.brand_ids as number[])
    : null;
  const categoryIds = Array.isArray(scope_json.category_ids) && scope_json.category_ids.length > 0
    ? (scope_json.category_ids as number[])
    : null;

  const nextScope: { brand_ids?: number[]; category_ids?: number[] } = {};
  if (brandIds) nextScope.brand_ids = brandIds;
  if (categoryIds) nextScope.category_ids = categoryIds;

  // Fully unrestricted → NULL, so the column keeps meaning "no scope at all"
  // rather than holding an empty object the scope readers would have to parse.
  const hasScope = brandIds !== null || categoryIds !== null;
  const scopeStr = hasScope ? JSON.stringify(nextScope) : null;

  await req.tenantDb!.run("UPDATE user_roles SET scope_json = ? WHERE id = ?", [scopeStr, assignment.id]);

  // A scope change is an access-control change — widening a reviewer from two
  // brands to all of them is exactly as consequential as granting a role, and
  // was equally invisible before this. Same no-op rule as everywhere else: a
  // PATCH that lands on the identical scope writes nothing.
  const user = await req.tenantDb!.get<UserRow>(`${USER_SELECT} WHERE id = ?`, [id]);
  await auditUpdate(req, {
    action: "user.role.scope_update",
    entityType: "user",
    entityId: id,
    entityLabel: user?.email ?? String(id),
    targetType: "users",
    before: { role_id: roleId, scope_json: assignment.scope_json ? safeJson(assignment.scope_json) : null },
    after: { role_id: roleId, scope_json: scopeStr ? JSON.parse(scopeStr) : null },
  });

  res.json({ user_id: id, role_id: roleId, scope_json: nextScope });
});

export default router;
