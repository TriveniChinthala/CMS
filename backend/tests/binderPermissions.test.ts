import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import {
  appDb, api, as, makeDoc, startHarness, stopHarness, withBinderFixture, type BinderFixture,
} from "./helpers/binderFixture.js";
import documentBindersRouter from "../src/routes/document-binders.js";
import compliancePackagesRouter from "../src/routes/compliance-packages.js";
import { createBinder } from "../src/services/documentBinder.js";
import { PERM_BINDERS_MANAGE } from "../src/services/binderPermissions.js";

// ---------------------------------------------------------------------------
// Binder MANAGE / UNLOCK authorization (services/binderPermissions.ts).
//
// Seeing a binder is not enough to change it: only the owner of the binder
// tree, a tenant admin, or a role granted `binders.manage` may manage it;
// unlock is the locker or a tenant admin. Filing stays open to anyone who can
// see the binder and read the document.
// ---------------------------------------------------------------------------

const PASSWORD = "Binder-Perm-Pass-1";

before(async () => {
  await startHarness([
    ["/api/document-binders", documentBindersRouter],
    ["/api/compliance-packages", compliancePackagesRouter],
  ]);
});
after(async () => { await stopHarness(); });

interface Cast {
  /** View-only: can see tenant binders, holds no binder permission. */
  viewer: number;
  /** Holds a role granted binders.manage (role name is irrelevant). */
  curator: number;
  roleCurator: number;
}

async function cast(fx: BinderFixture): Promise<Cast> {
  const id = async (sql: string, p: unknown[] = []) => Number((await fx.tdb.run(sql, p)).lastInsertRowid);
  const roleViewer = await id("INSERT INTO roles (name, slug, description, is_system) VALUES ('Stakeholder', 'stakeholder', '', 0)");
  const roleCurator = await id("INSERT INTO roles (name, slug, description, is_system) VALUES ('Curator', 'curator-x', '', 0)");
  const user = async (email: string, role: number) => {
    const u = await id("INSERT INTO users (email, password_hash, name, status) VALUES (?, ?, ?, 'active')", [email, bcrypt.hashSync(PASSWORD, 4), email]);
    await fx.tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [u, role]);
    return u;
  };
  const viewer = await user("viewer@h.com", roleViewer);
  const curator = await user("curator@h.com", roleCurator);
  await fx.tdb.run("INSERT INTO role_permissions (role_id, permission_key) VALUES (?, ?)", [roleCurator, PERM_BINDERS_MANAGE]);
  for (const u of [fx.admin, fx.spoc]) {
    await appDb.run("UPDATE users SET password_hash = ? WHERE id = ?", [bcrypt.hashSync(PASSWORD, 4), u]);
  }
  return { viewer, curator, roleCurator };
}

/** An ACTIVE tenant-wide binder owned by the SPOC, with a section and one document filed by the SPOC. */
async function spocBinder(fx: BinderFixture) {
  const root = await createBinder(fx.tdb, { name: "Owned by SPOC", parentBinderId: null, createdBy: fx.spoc });
  await fx.tdb.run("UPDATE document_binders SET lifecycle_status = ? WHERE id = ?", ["active", root.id]);
  const sec = await createBinder(fx.tdb, { name: "Part A", parentBinderId: root.id, createdBy: fx.spoc });
  const sec2 = await createBinder(fx.tdb, { name: "Part B", parentBinderId: root.id, createdBy: fx.spoc });
  const doc = await makeDoc(fx, { createdBy: fx.spoc });
  const doc2 = await makeDoc(fx, { createdBy: fx.spoc });
  as(fx.spoc);
  assert.equal((await api("POST", `/api/document-binders/${sec.id}/documents`, { document_id: doc })).status, 201);
  assert.equal((await api("POST", `/api/document-binders/${sec.id}/documents`, { document_id: doc2 })).status, 201);
  const planned = await api("POST", `/api/document-binders/${sec.id}/planned`, { title: "Leaflet slot" });
  assert.equal(planned.status, 201, JSON.stringify(planned.body));
  return { root, sec, sec2, doc, doc2, plannedId: Number(planned.body.planned.id) };
}

/** An ACTIVE, empty top-level binder (a lock needs every member bound; none here). */
async function lockable(fx: BinderFixture, owner: number) {
  const b = await createBinder(fx.tdb, { name: `Lockable ${owner}`, parentBinderId: null, createdBy: owner });
  await fx.tdb.run("UPDATE document_binders SET lifecycle_status = ? WHERE id = ?", ["active", b.id]);
  return b;
}

async function nameOf(fx: BinderFixture, id: number): Promise<string> {
  return (await fx.tdb.get<{ name: string }>("SELECT name FROM document_binders WHERE id = ?", [id]))!.name;
}

function forbidden(r: { status: number; body: { error?: string } }, label: string, code = "binder_forbidden") {
  assert.equal(r.status, 403, `${label}: expected 403, got ${r.status} ${JSON.stringify(r.body)}`);
  assert.equal(r.body.error, code, label);
}

describe("binder permissions — view-only user", () => {
  it("can see a tenant binder but gets 403 on every manage endpoint, and nothing changes", async () => {
    await withBinderFixture(async (fx) => {
      const c = await cast(fx);
      const { root, sec, sec2, doc, doc2, plannedId } = await spocBinder(fx);
      const other = await createBinder(fx.tdb, { name: "Viewer's own", parentBinderId: null, createdBy: c.viewer });
      await fx.tdb.run("UPDATE document_binders SET lifecycle_status = ? WHERE id = ?", ["active", other.id]);

      as(c.viewer);
      const seen = await api("GET", `/api/document-binders/${root.id}`);
      assert.equal(seen.status, 200, "the binder is visible");
      assert.deepEqual(seen.body.permissions, { can_manage: false, can_unlock: false, can_file: true });

      const B = `/api/document-binders/${root.id}`;
      const S = `/api/document-binders/${sec.id}`;
      const calls: Array<[string, string, unknown, string?]> = [
        ["PATCH", B, { name: "Hijacked" }],
        ["PATCH", B, { section_number: "9" }],
        ["PATCH", S, { parent_binder_id: null }],
        ["PATCH", `/api/document-binders/${other.id}`, { parent_binder_id: root.id }],
        ["PATCH", B, { visibility_scope: "private" }, "visibility_change_forbidden"],
        ["DELETE", `/api/document-binders/${sec2.id}`, undefined],
        ["POST", `${B}/lock`, { password: PASSWORD, reason: "freeze" }],
        ["PATCH", `${B}/archive`, { reason: "gone" }],
        ["PATCH", `${B}/restore`, {}],
        ["PATCH", `${B}/activate`, {}],
        ["PUT", `${S}/filing-rule`, { criteria: { brand_id: [fx.brandA] } }],
        ["DELETE", `${S}/filing-rule`, undefined],
        ["POST", `${S}/auto-file`, {}],
        ["POST", `${S}/planned`, { title: "Mine" }],
        ["DELETE", `/api/document-binders/planned/${plannedId}`, undefined],
        ["PATCH", `${S}/documents/order`, { document_ids: [doc2, doc] }],
        ["PATCH", "/api/document-binders/order", { parent_binder_id: root.id, binder_ids: [sec2.id, sec.id] }],
        ["PATCH", "/api/document-binders/order", { parent_binder_id: null, binder_ids: [other.id, root.id] }],
        ["POST", `${S}/binding`, { scope: "section", mode: "unbind" }],
        ["POST", "/api/document-binders", { name: "Intruder section", parent_binder_id: root.id }],
        ["DELETE", `${S}/documents/${doc}`, undefined],
        ["POST", `${S}/documents/${doc}/move`, { to_binder_id: sec2.id }],
      ];
      for (const [method, path, body, code] of calls) {
        forbidden(await api(method, path, body), `${method} ${path} ${JSON.stringify(body ?? "")}`, code);
      }

      assert.equal(await nameOf(fx, root.id), "Owned by SPOC");
      const st = await fx.tdb.get<{ lifecycle_status: string; locked_at: string | null; visibility_scope: string }>(
        "SELECT lifecycle_status, locked_at, visibility_scope FROM document_binders WHERE id = ?", [root.id]);
      assert.deepEqual({ ...st }, { lifecycle_status: "active", locked_at: null, visibility_scope: "tenant" });
      assert.ok(await fx.tdb.get("SELECT id FROM document_binders WHERE id = ?", [sec2.id]), "not deleted");
      assert.ok(await fx.tdb.get("SELECT id FROM binder_planned_documents WHERE id = ?", [plannedId]), "slot kept");
      const members = await fx.tdb.all<{ document_id: number }>("SELECT document_id FROM document_binder_members WHERE binder_id = ? ORDER BY position", [sec.id]);
      assert.deepEqual(members.map((m) => Number(m.document_id)), [doc, doc2], "membership and order untouched");
      const sections = await fx.tdb.all<{ id: number }>("SELECT id FROM document_binders WHERE parent_binder_id = ?", [root.id]);
      assert.equal(sections.length, 2, "no section added");

      // The list / tree rows carry the same answer for the UI.
      const tree = await api("GET", "/api/document-binders");
      assert.equal(tree.body.can_manage_all, false);
      const row = tree.body.binders.find((b: { id: number }) => b.id === root.id);
      assert.equal(row.can_manage, false);
      assert.equal(tree.body.binders.find((b: { id: number }) => b.id === other.id).can_manage, true, "their own binder");
      const list = await api("GET", "/api/document-binders/list");
      assert.equal(list.body.binders.find((b: { id: number }) => b.id === root.id).can_manage, false);
    });
  });

  it("cannot unlock a locked binder (before any password check); the locker and a tenant admin can", async () => {
    await withBinderFixture(async (fx) => {
      const c = await cast(fx);
      const root = await lockable(fx, fx.spoc);
      as(fx.spoc);
      const locked = await api("POST", `/api/document-binders/${root.id}/lock`, { password: PASSWORD, reason: "Approved set" });
      assert.equal(locked.status, 201, JSON.stringify(locked.body));

      as(c.viewer);
      assert.deepEqual((await api("GET", `/api/document-binders/${root.id}`)).body.permissions.can_unlock, false);
      forbidden(await api("POST", `/api/document-binders/${root.id}/unlock`, { password: PASSWORD, reason: "x" }), "viewer unlock");
      forbidden(await api("POST", `/api/document-binders/${root.id}/unlock`, { password: "wrong", reason: "x" }), "viewer unlock, wrong password");

      // binders.manage does NOT extend to unlocking someone else's lock.
      as(c.curator);
      forbidden(await api("POST", `/api/document-binders/${root.id}/unlock`, { password: PASSWORD, reason: "x" }), "curator unlock");

      as(fx.spoc);
      assert.equal((await api("GET", `/api/document-binders/${root.id}`)).body.permissions.can_unlock, true);
      const own = await api("POST", `/api/document-binders/${root.id}/unlock`, { password: PASSWORD, reason: "Next round" });
      assert.equal(own.status, 200, JSON.stringify(own.body));

      // Re-lock as the SPOC, unlock as the tenant admin; the reason is audited.
      assert.equal((await api("POST", `/api/document-binders/${root.id}/lock`, { password: PASSWORD, reason: "Again" })).status, 201);
      as(fx.admin);
      const adminUnlock = await api("POST", `/api/document-binders/${root.id}/unlock`, { password: PASSWORD, reason: "Admin override" });
      assert.equal(adminUnlock.status, 200, JSON.stringify(adminUnlock.body));
      await new Promise((r) => setTimeout(r, 150));
      const audit = await appDb.get<{ reason: string; actor_id: number }>(
        "SELECT reason, actor_id FROM system_audit_log WHERE action = 'document.binder.unlock' AND target_id = ? ORDER BY id DESC LIMIT 1",
        [String(root.id)],
      );
      assert.equal(audit?.reason, "Admin override");
      assert.equal(Number(audit?.actor_id), fx.admin);
    });
  });

  it("can still file a document they can read, remove what they filed, but not file what they cannot read", async () => {
    await withBinderFixture(async (fx) => {
      const c = await cast(fx);
      const { sec, sec2 } = await spocBinder(fx);
      const mine = await makeDoc(fx, { createdBy: c.viewer, stage: fx.stageReview });
      const hidden = await makeDoc(fx, { createdBy: fx.admin, stage: fx.stageReview });

      as(c.viewer);
      const add = await api("POST", `/api/document-binders/${sec.id}/documents`, { document_id: mine });
      assert.equal(add.status, 201, JSON.stringify(add.body));
      const bulk = await api("POST", `/api/document-binders/${sec2.id}/documents`, { document_ids: [mine, hidden] });
      assert.equal(bulk.status, 200);
      assert.deepEqual(bulk.body, { added: 1, alreadyPresent: 0, skipped: 1 }, "the unreadable one is skipped");
      const denied = await api("POST", `/api/document-binders/${sec.id}/documents`, { document_id: hidden });
      assert.equal(denied.status, 403);
      assert.equal(denied.body.error, "document_not_readable");

      // The filer may take their own document back out, or move it on.
      const forDoc = await api("GET", `/api/document-binders/for-document/${mine}`);
      assert.ok(forDoc.body.binders.every((b: { can_remove: boolean }) => b.can_remove === true));
      assert.equal((await api("POST", `/api/document-binders/${sec2.id}/documents/${mine}/move`, { to_binder_id: sec.id })).status, 200);
      assert.equal((await api("DELETE", `/api/document-binders/${sec.id}/documents/${mine}`)).status, 204);
    });
  });
});

describe("binder permissions — who may manage", () => {
  it("the creator manages their binder tree end to end", async () => {
    await withBinderFixture(async (fx) => {
      await cast(fx);
      const { root, sec, sec2, doc, doc2, plannedId } = await spocBinder(fx);
      as(fx.spoc);
      assert.deepEqual((await api("GET", `/api/document-binders/${sec.id}`)).body.permissions, { can_manage: true, can_unlock: false, can_file: true });
      const ok = async (method: string, path: string, body?: unknown, status = 200) => {
        const r = await api(method, path, body);
        assert.equal(r.status, status, `${method} ${path}: ${JSON.stringify(r.body)}`);
        return r;
      };
      await ok("PATCH", `/api/document-binders/${root.id}`, { name: "Renamed by owner" });
      await ok("PUT", `/api/document-binders/${sec.id}/filing-rule`, { criteria: { brand_id: [fx.brandA] } });
      await ok("DELETE", `/api/document-binders/${sec.id}/filing-rule`, undefined, 204);
      await ok("PATCH", `/api/document-binders/${sec.id}/documents/order`, { document_ids: [doc2, doc] });
      await ok("PATCH", "/api/document-binders/order", { parent_binder_id: root.id, binder_ids: [sec2.id, sec.id] });
      await ok("DELETE", `/api/document-binders/planned/${plannedId}`, undefined, 204);
      await ok("POST", "/api/document-binders", { name: "Part C", parent_binder_id: root.id }, 201);
      await ok("PATCH", `/api/document-binders/${root.id}`, { visibility_scope: "private" });
      await ok("PATCH", `/api/document-binders/${root.id}`, { visibility_scope: "tenant" });
      await ok("DELETE", `/api/document-binders/${sec2.id}`, undefined, 204);
      await ok("PATCH", `/api/document-binders/${root.id}/archive`, { reason: "Campaign over" });
      await ok("PATCH", `/api/document-binders/${root.id}/restore`, {});
      // Top-level ordering belongs to no one binder: not the owner's to change.
      forbidden(await api("PATCH", "/api/document-binders/order", { parent_binder_id: null, binder_ids: [root.id] }), "top-level reorder");
    });
  });

  it("a tenant admin manages any binder", async () => {
    await withBinderFixture(async (fx) => {
      await cast(fx);
      const { root, sec, doc } = await spocBinder(fx);
      as(fx.admin);
      const detail = await api("GET", `/api/document-binders/${root.id}`);
      assert.deepEqual(detail.body.permissions, { can_manage: true, can_unlock: true, can_file: true });
      assert.equal((await api("PATCH", `/api/document-binders/${root.id}`, { name: "Admin renamed" })).status, 200);
      assert.equal((await api("DELETE", `/api/document-binders/${sec.id}/documents/${doc}`)).status, 204, "removes someone else's filing");
      assert.equal((await api("PATCH", "/api/document-binders/order", { parent_binder_id: null, binder_ids: [root.id] })).status, 200);
      assert.equal((await api("PATCH", `/api/document-binders/${root.id}/archive`, { reason: "Admin archive" })).status, 200);
      assert.equal((await api("GET", "/api/document-binders")).body.can_manage_all, true);
    });
  });

  it("a role granted binders.manage manages binders it can see, without a hardcoded role name", async () => {
    await withBinderFixture(async (fx) => {
      const c = await cast(fx);
      const { root, sec, sec2, doc } = await spocBinder(fx);
      as(c.curator);
      assert.deepEqual((await api("GET", `/api/document-binders/${root.id}`)).body.permissions, { can_manage: true, can_unlock: false, can_file: true });
      assert.equal((await api("PATCH", `/api/document-binders/${root.id}`, { name: "Curated" })).status, 200);
      // Visibility is a manage action too (without the permission: visibility_change_forbidden).
      assert.equal((await api("PATCH", `/api/document-binders/${root.id}`, { visibility_scope: "tenant" })).status, 200);
      // Managing a binder never grants access to its documents: moving one the
      // curator cannot read is refused, and nothing moves.
      forbidden(await api("POST", `/api/document-binders/${sec.id}/documents/${doc}/move`, { to_binder_id: sec2.id }), "move unreadable", "document_not_readable");
      // Once their role can view draft documents, the move goes through.
      await fx.tdb.run("INSERT INTO stage_permissions (stage_id, role_id, action, allowed) VALUES (?, ?, 'view', 1)", [fx.stageDraft, c.roleCurator]);
      assert.equal((await api("POST", `/api/document-binders/${sec.id}/documents/${doc}/move`, { to_binder_id: sec2.id })).status, 200);
      assert.equal((await api("DELETE", `/api/document-binders/${sec2.id}/documents/${doc}`)).status, 204);
      assert.equal((await api("PUT", `/api/document-binders/${sec.id}/filing-rule`, { criteria: { brand_id: [fx.brandA] } })).status, 200);
      const spocsEmpty = await lockable(fx, fx.spoc);
      const lock = await api("POST", `/api/document-binders/${spocsEmpty.id}/lock`, { password: PASSWORD, reason: "Curator lock" });
      assert.equal(lock.status, 201, JSON.stringify(lock.body));
      // They locked it, so they may unlock it.
      assert.equal((await api("POST", `/api/document-binders/${spocsEmpty.id}/unlock`, { password: PASSWORD, reason: "Curator unlock" })).status, 200);
      assert.equal((await api("PATCH", `/api/document-binders/${root.id}/archive`, { reason: "Curated out" })).status, 200);

      // Revoking the permission takes the rights away again.
      await fx.tdb.run("DELETE FROM role_permissions WHERE role_id = ? AND permission_key = ?", [c.roleCurator, PERM_BINDERS_MANAGE]);
      forbidden(await api("PATCH", `/api/document-binders/${root.id}/restore`, {}), "after revoke");
    });
  });
});

describe("binder permissions — compliance package on someone else's binder", () => {
  it("a view-only user cannot turn a binder into a package or edit its package", async () => {
    await withBinderFixture(async (fx) => {
      const c = await cast(fx);
      await fx.tdb.run("INSERT INTO tenant_settings (compliance_package_enabled) VALUES (true)");
      const { root } = await spocBinder(fx);
      as(c.viewer);
      forbidden(await api("POST", "/api/compliance-packages", { binder_id: root.id }), "make package");
      as(fx.spoc);
      const made = await api("POST", "/api/compliance-packages", { binder_id: root.id });
      assert.equal(made.status, 201, JSON.stringify(made.body));
      as(c.viewer);
      forbidden(await api("PATCH", `/api/compliance-packages/${made.body.package.id}`, { application_number: "NDA 1" }), "edit package");
    });
  });
});
