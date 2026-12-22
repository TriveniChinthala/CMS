// ---------------------------------------------------------------------------
// Roadmap #84 — "Object-level audit (users, roles, config changes). Field-level
// tracking. Audit reporting."
//
// What was actually missing, before this: system_audit_log (migration 061,
// append-only and hash-chained) was already written by 22 admin route files and
// already had a viewing UI at /app/admin/audit-log — but admin/users.ts and
// admin/roles.ts, the two surfaces the roadmap item names, contained ZERO
// writeAudit calls. Creating an account, disabling one, resetting a password
// and granting or revoking the Tenant Admin role all happened silently.
//
// So the assertions here are about COVERAGE and about the CONTENT of the diff,
// and they are made by DISPATCHING REAL HTTP REQUESTS at the real routers and
// then reading system_audit_log back out of the database. Re-issuing the
// routers' SQL would prove nothing about whether the handlers write the rows.
//
// Harness copied from tests/contentSubtypeAdmin.test.ts, which does the same
// thing for the content-subtype admin surface.
// ---------------------------------------------------------------------------

import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { ensurePgMigrations } from "./helpers/pgTestDb.js";
import { pool } from "../src/db/pg/index.js";
import { requireUser } from "../src/middleware/auth.js";
import { requireTenantAdmin } from "../src/middleware/requireTenantAdmin.js";
import usersAdminRouter from "../src/routes/admin/users.js";
import rolesAdminRouter from "../src/routes/admin/roles.js";

interface Actor { userId: number; tenantId: number }
let actor: Actor;

function buildApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: unknown }).session = {
      userType: "user",
      userId: actor.userId,
      tenantId: actor.tenantId,
      passwordChangedAt: null,
      destroy: (cb: () => void) => cb(),
    };
    (req as unknown as { log: unknown }).log = { info() {}, warn() {}, error() {}, debug() {} };
    next();
  });
  // Mirrors admin/index.ts: requireUser (which populates req.tenantDb) first;
  // /users carries its own tenant-admin gate, /roles gets requireTenantAdmin.
  app.use("/api/admin/users", requireUser, usersAdminRouter);
  app.use("/api/admin/roles", requireUser, requireTenantAdmin, rolesAdminRouter);
  return app;
}

let server: http.Server;
let baseUrl: string;

/* eslint-disable @typescript-eslint/no-explicit-any */
async function api(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed };
}

interface AuditRow {
  id: number;
  action: string;
  actor_id: number | null;
  tenant_id: number | null;
  target_type: string | null;
  target_id: number | null;
  entity_type: string | null;
  entity_id: string | null;
  entity_label: string | null;
  before_json: string | null;
  after_json: string | null;
  changed_fields: string[] | null;
  field_changes: Array<{ field: string; old: unknown; new: unknown }> | null;
  row_hash: string | null;
}

/** Every audit row written since `sinceId`, newest last. */
async function auditSince(sinceId: number, tenantId?: number): Promise<AuditRow[]> {
  const r = await pool.query(
    `SELECT id, action, actor_id, tenant_id, target_type, target_id, entity_type, entity_id,
            entity_label, before_json, after_json, changed_fields, field_changes, row_hash
       FROM system_audit_log
      WHERE id > $1 ${tenantId === undefined ? "" : "AND tenant_id = $2"}
      ORDER BY id`,
    tenantId === undefined ? [sinceId] : [sinceId, tenantId],
  );
  return r.rows as AuditRow[];
}

async function latestAuditId(): Promise<number> {
  const r = await pool.query("SELECT COALESCE(MAX(id), 0) AS n FROM system_audit_log");
  return Number(r.rows[0].n);
}

function parseJson(v: string | null): Record<string, unknown> | null {
  if (v == null) return null;
  return typeof v === "string" ? JSON.parse(v) : (v as Record<string, unknown>);
}

function changeFor(row: AuditRow, field: string) {
  return (row.field_changes ?? []).find((c) => c.field === field);
}

let tenantId: number;
let otherTenantId: number;
let adminUserId: number;
let otherAdminUserId: number;
let viewerRoleId: number;
let divisionId: number;
let otherDivisionId: number;

async function seedTenant(slug: string) {
  const t = await pool.query("INSERT INTO tenants (name, slug) VALUES ($1,$1) RETURNING id", [slug]);
  const tid = t.rows[0].id as number;
  const u = await pool.query(
    `INSERT INTO users (tenant_id, email, password_hash, name, status, password_changed_at)
     VALUES ($1, $2, 'x', 'Ada Admin', 'active', NULL) RETURNING id`,
    [tid, `admin@${slug}.test`],
  );
  const uid = u.rows[0].id as number;
  const r = await pool.query(
    `INSERT INTO roles (tenant_id, name, slug, content_type_access, is_system)
     VALUES ($1, 'Tenant Admin', 'tenant-admin', 'both', 1) RETURNING id`,
    [tid],
  );
  await pool.query(
    "INSERT INTO user_roles (tenant_id, user_id, role_id) VALUES ($1,$2,$3)",
    [tid, uid, r.rows[0].id],
  );
  const viewer = await pool.query(
    `INSERT INTO roles (tenant_id, name, slug, content_type_access, is_system)
     VALUES ($1, 'Viewer', 'viewer', 'both', 0) RETURNING id`,
    [tid],
  );
  const div = await pool.query(
    "INSERT INTO divisions (tenant_id, name, slug, status) VALUES ($1,'Common','common','active') RETURNING id",
    [tid],
  );
  await pool.query(
    "INSERT INTO user_divisions (tenant_id, user_id, division_id) VALUES ($1,$2,$3)",
    [tid, uid, div.rows[0].id],
  );
  return {
    tenantId: tid, userId: uid,
    viewerRoleId: viewer.rows[0].id as number,
    divisionId: div.rows[0].id as number,
  };
}

before(async () => {
  await ensurePgMigrations(pool);
  const rid = Math.random().toString(36).slice(2, 10);
  const a = await seedTenant(`acct-audit-a-${rid}`);
  const b = await seedTenant(`acct-audit-b-${rid}`);
  tenantId = a.tenantId; adminUserId = a.userId; viewerRoleId = a.viewerRoleId; divisionId = a.divisionId;
  otherTenantId = b.tenantId; otherAdminUserId = b.userId; otherDivisionId = b.divisionId;
  actor = { userId: adminUserId, tenantId };

  server = buildApp().listen(0);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

// ---------------------------------------------------------------------------

describe("admin user management — audit coverage", () => {
  it("records a real row when an account is created", async () => {
    const since = await latestAuditId();
    const res = await api("POST", "/api/admin/users", {
      email: "newhire@example.test",
      name: "Nina Newhire",
      password: "correct-horse-battery",
      initial_role_ids: [viewerRoleId],
      division_ids: [divisionId],
    });
    assert.equal(res.status, 201);

    const rows = await auditSince(since, tenantId);
    const row = rows.find((r) => r.action === "user.create");
    assert.ok(row, "creating a user must write a user.create audit row");
    assert.equal(row!.actor_id, adminUserId, "the acting administrator, not the created user");
    assert.equal(row!.tenant_id, tenantId);
    assert.equal(row!.target_type, "users");
    assert.equal(row!.target_id, res.body.id);
    assert.equal(row!.entity_label, "newhire@example.test");

    const after = parseJson(row!.after_json)!;
    assert.equal(after.email, "newhire@example.test");
    assert.equal(after.name, "Nina Newhire");
    assert.equal(after.status, "active");
    // Created WITH a role is a different event from created-then-granted, and
    // the row says which happened.
    assert.deepEqual(after.role_ids, [viewerRoleId]);
    assert.deepEqual(after.role_slugs, ["viewer"]);
    assert.deepEqual(after.division_ids, [divisionId]);

    // Never the password, in any form, anywhere in the row.
    const blob = JSON.stringify(row);
    assert.ok(!blob.includes("correct-horse-battery"), "the password must not reach the audit log");
    assert.ok(!/\$2[aby]\$/.test(blob), "nor its bcrypt hash");
  });

  it("records the field-level diff when an account is changed", async () => {
    const created = await api("POST", "/api/admin/users", {
      email: "edit-me@example.test", name: "Ed Itme",
      password: "correct-horse-battery", division_ids: [divisionId],
    });
    const userId = created.body.id as number;

    const since = await latestAuditId();
    const res = await api("PUT", `/api/admin/users/${userId}`, {
      name: "Edwina Itme",
      status: "disabled",
    });
    assert.equal(res.status, 200);

    const row = (await auditSince(since, tenantId)).find((r) => r.action === "user.update");
    assert.ok(row, "updating a user must write a user.update audit row");

    const before = parseJson(row!.before_json)!;
    const after = parseJson(row!.after_json)!;
    assert.equal(before.name, "Ed Itme");
    assert.equal(after.name, "Edwina Itme");
    assert.equal(before.status, "active");
    assert.equal(after.status, "disabled");

    // FIELD-LEVEL: only the fields that really changed, with old and new.
    assert.deepEqual(
      [...(row!.changed_fields ?? [])].sort(),
      ["name", "status"],
      "email and designer_type did not change and must not be listed",
    );
    assert.equal(changeFor(row!, "name")!.old, "Ed Itme");
    assert.equal(changeFor(row!, "name")!.new, "Edwina Itme");
    assert.equal(changeFor(row!, "status")!.old, "active");
    assert.equal(changeFor(row!, "status")!.new, "disabled");
  });

  it("writes NO row for an update that changes nothing", async () => {
    // Documented decision (see admin/users.ts's header): the audit log is a
    // record of changes, so a no-op PUT produces no row rather than a row with
    // an empty diff. A row with an empty diff would assert that something
    // happened when nothing did, and at scale buries the real entries.
    const created = await api("POST", "/api/admin/users", {
      email: "noop@example.test", name: "Noah Op",
      password: "correct-horse-battery", division_ids: [divisionId],
    });
    const userId = created.body.id as number;

    const since = await latestAuditId();
    const res = await api("PUT", `/api/admin/users/${userId}`, {
      // Exactly the values it already has.
      email: "noop@example.test", name: "Noah Op", status: "active",
      division_ids: [divisionId],
    });
    assert.equal(res.status, 200, "the request itself still succeeds");

    const rows = await auditSince(since, tenantId);
    assert.equal(
      rows.filter((r) => r.action === "user.update").length, 0,
      "a no-op update must not write an audit row",
    );
  });

  it("records a password reset without recording the password", async () => {
    const created = await api("POST", "/api/admin/users", {
      email: "reset@example.test", name: "Rita Reset",
      password: "correct-horse-battery", division_ids: [divisionId],
    });
    const userId = created.body.id as number;

    const since = await latestAuditId();
    const res = await api("POST", `/api/admin/users/${userId}/reset-password`, {
      password: "tr0ub4dor-and-three",
    });
    assert.equal(res.status, 200);

    const row = (await auditSince(since, tenantId)).find((r) => r.action === "user.password_reset");
    assert.ok(row, "an admin password reset must be audited");
    assert.equal(row!.target_id, userId);
    assert.deepEqual(row!.changed_fields, ["password_hash"]);
    assert.equal(changeFor(row!, "password_hash")!.old, "(previous)");
    assert.equal(changeFor(row!, "password_hash")!.new, "(reset)");

    const blob = JSON.stringify(row);
    assert.ok(!blob.includes("tr0ub4dor-and-three"), "the new password must not reach the audit log");
    assert.ok(!/\$2[aby]\$/.test(blob), "nor its bcrypt hash");
  });

  it("records granting and revoking a role, naming the role", async () => {
    const created = await api("POST", "/api/admin/users", {
      email: "rolechange@example.test", name: "Roland Change",
      password: "correct-horse-battery", division_ids: [divisionId],
    });
    const userId = created.body.id as number;

    const sinceGrant = await latestAuditId();
    assert.equal((await api("POST", `/api/admin/users/${userId}/roles`, { role_id: viewerRoleId })).status, 201);

    const grant = (await auditSince(sinceGrant, tenantId)).find((r) => r.action === "user.role.grant");
    assert.ok(grant, "granting a role must be audited — this is how someone becomes an admin");
    assert.equal(grant!.target_id, userId);
    const grantAfter = parseJson(grant!.after_json)!;
    assert.equal(grantAfter.role_id, viewerRoleId);
    assert.equal(grantAfter.role_name, "Viewer", "the role by NAME, so the row survives a rename");
    assert.equal(grantAfter.role_slug, "viewer");
    assert.equal(changeFor(grant!, "role")!.old, null);
    assert.equal(changeFor(grant!, "role")!.new, "Viewer (viewer)");

    const sinceRevoke = await latestAuditId();
    assert.equal((await api("DELETE", `/api/admin/users/${userId}/roles/${viewerRoleId}`)).status, 204);

    const revoke = (await auditSince(sinceRevoke, tenantId)).find((r) => r.action === "user.role.revoke");
    assert.ok(revoke, "revoking a role must be audited");
    assert.equal(revoke!.target_id, userId);
    assert.equal(changeFor(revoke!, "role")!.old, "Viewer (viewer)");
    assert.equal(changeFor(revoke!, "role")!.new, null);
    // The before snapshot is the only remaining record of the assignment.
    assert.equal(parseJson(revoke!.before_json)!.role_name, "Viewer");
  });

  it("records a scope change, which is an access-control change", async () => {
    const created = await api("POST", "/api/admin/users", {
      email: "scoped@example.test", name: "Skip Scoped",
      password: "correct-horse-battery", division_ids: [divisionId],
    });
    const userId = created.body.id as number;
    await api("POST", `/api/admin/users/${userId}/roles`, { role_id: viewerRoleId });

    const brand = await pool.query(
      "INSERT INTO brands (tenant_id, name, status, registered_countries) VALUES ($1,'Scoped Brand','active','[]') RETURNING id",
      [tenantId],
    );
    const brandId = brand.rows[0].id as number;

    const since = await latestAuditId();
    const res = await api("PATCH", `/api/admin/users/${userId}/roles/${viewerRoleId}`, {
      scope_json: { brand_ids: [brandId] },
    });
    assert.equal(res.status, 200);

    const row = (await auditSince(since, tenantId)).find((r) => r.action === "user.role.scope_update");
    assert.ok(row, "narrowing or widening a role's scope must be audited");
    assert.deepEqual(parseJson(row!.after_json)!.scope_json, { brand_ids: [brandId] });
    assert.ok((row!.changed_fields ?? []).includes("scope_json"));
  });
});

// ---------------------------------------------------------------------------

describe("admin role management — audit coverage", () => {
  it("records creating, renaming and deleting a role", async () => {
    const sinceCreate = await latestAuditId();
    const created = await api("POST", "/api/admin/roles", {
      name: "Local Compliance", description: "Market compliance reviewer",
    });
    assert.equal(created.status, 201);
    const roleId = created.body.id as number;

    const createRow = (await auditSince(sinceCreate, tenantId)).find((r) => r.action === "role.create");
    assert.ok(createRow, "creating a role must be audited — a role IS a permission set");
    assert.equal(createRow!.target_id, roleId);
    assert.equal(createRow!.entity_label, "Local Compliance");
    assert.equal(parseJson(createRow!.after_json)!.slug, "local-compliance");

    const sinceUpdate = await latestAuditId();
    const updated = await api("PUT", `/api/admin/roles/${roleId}`, {
      name: "Local Compliance (APAC)",
      description: "Market compliance reviewer",
      content_type_access: "promotional",
    });
    assert.equal(updated.status, 200);

    const updateRow = (await auditSince(sinceUpdate, tenantId)).find((r) => r.action === "role.update");
    assert.ok(updateRow, "renaming a role must be audited");
    assert.deepEqual(
      [...(updateRow!.changed_fields ?? [])].sort(),
      ["content_type_access", "name"],
      "description and slug did not change and must not be listed",
    );
    assert.equal(changeFor(updateRow!, "name")!.old, "Local Compliance");
    assert.equal(changeFor(updateRow!, "name")!.new, "Local Compliance (APAC)");
    assert.equal(changeFor(updateRow!, "content_type_access")!.old, "both");
    assert.equal(changeFor(updateRow!, "content_type_access")!.new, "promotional");

    const sinceDelete = await latestAuditId();
    assert.equal((await api("DELETE", `/api/admin/roles/${roleId}`)).status, 200);

    const deleteRow = (await auditSince(sinceDelete, tenantId)).find((r) => r.action === "role.delete");
    assert.ok(deleteRow, "deleting a role must be audited");
    const before = parseJson(deleteRow!.before_json)!;
    assert.equal(before.name, "Local Compliance (APAC)");
    assert.equal(before.content_type_access, "promotional");
    // The permission list travels with the delete, because role_permissions is
    // gone the moment the role is.
    assert.ok(Array.isArray(before.permission_keys));
  });

  it("writes NO row for a role update that changes nothing", async () => {
    const created = await api("POST", "/api/admin/roles", { name: "Untouched Role" });
    const roleId = created.body.id as number;

    const since = await latestAuditId();
    const res = await api("PUT", `/api/admin/roles/${roleId}`, {
      name: "Untouched Role", slug: "untouched-role", description: null,
    });
    assert.equal(res.status, 200);
    assert.equal(
      (await auditSince(since, tenantId)).filter((r) => r.action === "role.update").length, 0,
      "same no-op rule as users: no change, no row",
    );
  });

  it("records a permission grant and revoke, but not a no-op toggle", async () => {
    const created = await api("POST", "/api/admin/roles", { name: "Permissioned Role" });
    const roleId = created.body.id as number;

    const sinceGrant = await latestAuditId();
    assert.equal(
      (await api("PATCH", `/api/admin/roles/${roleId}/permissions`,
        { permission_key: "documents.bulk_export", granted: true })).status, 200,
    );
    const grant = (await auditSince(sinceGrant, tenantId)).find((r) => r.action === "role.permission.grant");
    assert.ok(grant, "granting a permission key must be audited");
    assert.equal(parseJson(grant!.after_json)!.permission_key, "documents.bulk_export");
    assert.equal(changeFor(grant!, "permission")!.old, null);
    assert.equal(changeFor(grant!, "permission")!.new, "documents.bulk_export");

    // Re-granting something the role already has changes nothing — the INSERT
    // is ON CONFLICT DO NOTHING — so it must not be logged as an event.
    const sinceNoop = await latestAuditId();
    await api("PATCH", `/api/admin/roles/${roleId}/permissions`,
      { permission_key: "documents.bulk_export", granted: true });
    assert.equal(
      (await auditSince(sinceNoop, tenantId)).filter((r) => r.action.startsWith("role.permission.")).length, 0,
      "an idempotent re-grant is not an event",
    );

    const sinceRevoke = await latestAuditId();
    assert.equal(
      (await api("PATCH", `/api/admin/roles/${roleId}/permissions`,
        { permission_key: "documents.bulk_export", granted: false })).status, 200,
    );
    const revoke = (await auditSince(sinceRevoke, tenantId)).find((r) => r.action === "role.permission.revoke");
    assert.ok(revoke, "revoking a permission key must be audited");
    assert.equal(changeFor(revoke!, "permission")!.old, "documents.bulk_export");
    assert.equal(changeFor(revoke!, "permission")!.new, null);

    // Revoking one it never had is likewise not an event.
    const sinceNoop2 = await latestAuditId();
    await api("PATCH", `/api/admin/roles/${roleId}/permissions`,
      { permission_key: "documents.bulk_export", granted: false });
    assert.equal(
      (await auditSince(sinceNoop2, tenantId)).filter((r) => r.action.startsWith("role.permission.")).length, 0,
    );
  });
});

// ---------------------------------------------------------------------------

describe("account audit — tenant isolation and tamper evidence", () => {
  it("stamps every row with the acting tenant, and never another one", async () => {
    const since = await latestAuditId();

    // Tenant A acts.
    actor = { userId: adminUserId, tenantId };
    const a = await api("POST", "/api/admin/users", {
      email: "iso-a@example.test", name: "Iso A",
      password: "correct-horse-battery", division_ids: [divisionId],
    });
    assert.equal(a.status, 201);

    // Then tenant B acts, through the same routers.
    actor = { userId: otherAdminUserId, tenantId: otherTenantId };
    const b = await api("POST", "/api/admin/users", {
      email: "iso-b@example.test", name: "Iso B",
      password: "correct-horse-battery", division_ids: [otherDivisionId],
    });
    assert.equal(b.status, 201);
    actor = { userId: adminUserId, tenantId };

    const aRows = (await auditSince(since, tenantId)).filter((r) => r.action === "user.create");
    const bRows = (await auditSince(since, otherTenantId)).filter((r) => r.action === "user.create");

    assert.equal(aRows.length, 1);
    assert.equal(bRows.length, 1);
    assert.equal(parseJson(aRows[0]!.after_json)!.email, "iso-a@example.test");
    assert.equal(parseJson(bRows[0]!.after_json)!.email, "iso-b@example.test");
    assert.equal(aRows[0]!.actor_id, adminUserId);
    assert.equal(bRows[0]!.actor_id, otherAdminUserId);
    // Neither tenant's row is visible under the other's tenant_id filter, which
    // is what routes/admin/tenantLogs.ts scopes the audit-log screen by.
    assert.ok(!aRows.some((r) => r.tenant_id === otherTenantId));
    assert.ok(!bRows.some((r) => r.tenant_id === tenantId));
  });

  it("hash-chains the new rows like every other audit row", async () => {
    // These rows go into the same append-only, hash-chained table as everything
    // else (migration 061 + CMS-83). A new call site that produced unchained
    // rows would leave a gap in the tamper-evidence chain.
    const since = await latestAuditId();
    await api("POST", "/api/admin/roles", { name: "Chained Role" });

    // writeAudit chains inline, but the chain write is a follow-up statement;
    // poll briefly rather than assuming it has landed by the time fetch resolves.
    let row: AuditRow | undefined;
    for (let i = 0; i < 40; i += 1) {
      row = (await auditSince(since, tenantId)).find((r) => r.action === "role.create");
      if (row?.row_hash) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(row, "the row exists");
    assert.ok(row!.row_hash, "and carries a tamper-evidence hash");
    assert.match(row!.row_hash!, /^[0-9a-f]{64}$/);
  });
});
