import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import {
  OTHER_TENANT_ID, TENANT_ID, appDb, api, as, makeDoc, startHarness, stopHarness, withBinderFixture,
  type BinderFixture,
} from "./helpers/binderFixture.js";
import documentBindersRouter from "../src/routes/document-binders.js";
import documentsRouter from "../src/routes/documents.js";
import documentsBulkRouter from "../src/routes/documents-bulk.js";
import searchRouter from "../src/routes/search.js";
import compliancePackagesRouter from "../src/routes/compliance-packages.js";
import { getDivisionScopeForUser, getUserRoleIds } from "../src/services/document.js";
import {
  addDocumentToBinder, binderHiddenFrom, createBinder as createBinderRaw, resolveBinderAccess,
} from "../src/services/documentBinder.js";
import type { TenantDb } from "../src/db/pg/tenantDb.js";

/**
 * These tests are about visibility scope, not lifecycle: a new top-level
 * binder starts as a draft (creator-only, migration 113), so fixtures here are
 * made active to isolate the visibility rule. Draft visibility is covered in
 * binderLifecycle.test.ts.
 */
async function activate(tdb: TenantDb, id: number): Promise<void> {
  await tdb.run("UPDATE document_binders SET lifecycle_status = ? WHERE id = ? AND lifecycle_status = ?", ["active", id, "draft"]);
}
const createBinder: typeof createBinderRaw = async (tdb, input) => {
  const b = await createBinderRaw(tdb, input);
  await activate(tdb, b.id);
  return { ...b, lifecycle_status: b.lifecycle_status === "draft" ? "active" : b.lifecycle_status };
};

// ---------------------------------------------------------------------------
// Division-based binder visibility (migration 112): tenant / division /
// private, reusing the document division-scope mechanism (user_divisions +
// Common, the direct tenant-admin bypass, division_brands for a binder's
// brand). It only ever narrows: contents stay governed by canRead.
// ---------------------------------------------------------------------------

before(async () => {
  await startHarness([
    ["/api/document-binders", documentBindersRouter],
    ["/api/documents", documentsBulkRouter],
    ["/api/documents", documentsRouter],
    ["/api/search", searchRouter],
    ["/api/compliance-packages", compliancePackagesRouter],
  ]);
});
after(async () => { await stopHarness(); });

interface Divs { north: number; south: number; common: number; uNorth: number; uSouth: number }

/** Two divisions; brandA belongs to North, brandB to Common. One SPOC-role user in each division. */
async function divisions(fx: BinderFixture): Promise<Divs> {
  const id = async (sql: string, p: unknown[] = []) => Number((await fx.tdb.run(sql, p)).lastInsertRowid);
  const north = await id("INSERT INTO divisions (name, slug, status) VALUES ('North', 'north', 'active')");
  const south = await id("INSERT INTO divisions (name, slug, status) VALUES ('South', 'south', 'active')");
  const common = await id("INSERT INTO divisions (name, slug, status) VALUES ('Common', 'common', 'active')");
  await fx.tdb.run("INSERT INTO division_brands (division_id, brand_id) VALUES (?, ?)", [north, fx.brandA]);
  await fx.tdb.run("INSERT INTO division_brands (division_id, brand_id) VALUES (?, ?)", [common, fx.brandB]);
  const user = async (email: string, division: number) => {
    const u = await id("INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')", [email, email]);
    await fx.tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [u, fx.roleSpoc]);
    await fx.tdb.run("INSERT INTO user_divisions (user_id, division_id) VALUES (?, ?)", [u, division]);
    return u;
  };
  return { north, south, common, uNorth: await user("north@h.com", north), uSouth: await user("south@h.com", south) };
}

const listIds = async () => (await api("GET", "/api/document-binders/list")).body.binders.map((b: { id: number }) => b.id).sort();
const treeIds = async () => (await api("GET", "/api/document-binders")).body.binders.map((b: { id: number }) => b.id).sort();
const searchIds = async (q: string) => (await api("GET", `/api/search?q=${encodeURIComponent(q)}`)).body.binders.map((b: { id: number }) => b.id).sort();

async function assertHidden(binderId: number, label: string) {
  for (const p of ["", "/outline", "/viewer?page=1", "/documents", "/versions", "/filing-rule"]) {
    const r = await api("GET", `/api/document-binders/${binderId}${p}`);
    assert.equal(r.status, 404, `${label}: GET /${binderId}${p} must answer 404, got ${r.status}`);
  }
  const patch = await api("PATCH", `/api/document-binders/${binderId}`, { name: "Renamed" });
  assert.equal(patch.status, 404, `${label}: PATCH`);
}

describe("binder visibility — division / private / tenant", () => {
  for (const flag of [0, 1]) {
    it(`a division binder is visible to its brand's division only (enforce_division_scope=${flag})`, async () => {
      await withBinderFixture(async (fx) => {
        const d = await divisions(fx);
        await fx.tdb.run("INSERT INTO tenant_settings (enforce_division_scope) VALUES (?)", [flag]);
        const div = await createBinder(fx.tdb, {
          name: "North launch", parentBinderId: null, createdBy: fx.admin,
          defaults: { brandId: fx.brandA }, visibilityScope: "division",
        });
        const open = await createBinder(fx.tdb, { name: "Everyone", parentBinderId: null, createdBy: fx.admin });

        as(d.uNorth);
        assert.deepEqual(await listIds(), [div.id, open.id].sort());
        assert.deepEqual(await treeIds(), [div.id, open.id].sort());
        assert.equal((await api("GET", `/api/document-binders/${div.id}`)).status, 200);
        assert.deepEqual(await searchIds("north"), [div.id]);

        as(d.uSouth);
        assert.deepEqual(await listIds(), [open.id]);
        assert.deepEqual(await treeIds(), [open.id]);
        assert.deepEqual(await searchIds("north"), [], "global search respects binder visibility");
        await assertHidden(div.id, "south user");

        as(fx.admin);
        assert.deepEqual(await listIds(), [div.id, open.id].sort(), "tenant admins see everything");

        if (flag === 1) {
          // With the flag on, the binder rule uses exactly the document division scope.
          const scope = await getDivisionScopeForUser(fx.tdb, d.uSouth);
          const access = await resolveBinderAccess(fx.tdb, d.uSouth);
          assert.deepEqual([...access.divisionIds].sort(), [...(scope ?? [])].sort());
        }
      });
    });
  }

  it("a brand in the Common division makes a division binder visible to every division", async () => {
    await withBinderFixture(async (fx) => {
      const d = await divisions(fx);
      const b = await createBinder(fx.tdb, {
        name: "Common brand", parentBinderId: null, createdBy: fx.admin, defaults: { brandId: fx.brandB }, visibilityScope: "division",
      });
      as(d.uSouth);
      assert.deepEqual(await listIds(), [b.id]);
      as(d.uNorth);
      assert.deepEqual(await listIds(), [b.id]);
    });
  });

  it("private is creator-only (and tenant admins)", async () => {
    await withBinderFixture(async (fx) => {
      const d = await divisions(fx);
      as(d.uNorth);
      const created = await api("POST", "/api/document-binders", { name: "My drafts", visibility_scope: "private" });
      assert.equal(created.status, 201);
      assert.equal(created.body.binder.visibility_scope, "private");
      const id = created.body.binder.id;
      assert.deepEqual(await listIds(), [id]);
      as(d.uSouth);
      assert.deepEqual(await listIds(), []);
      await assertHidden(id, "other user");
      as(fx.spoc);
      assert.deepEqual(await treeIds(), []);
      as(fx.admin);
      assert.deepEqual(await listIds(), [id]);
    });
  });

  it("a hidden section is left out of its binder's outline, counts and document filter", async () => {
    await withBinderFixture(async (fx) => {
      const d = await divisions(fx);
      const roles = await getUserRoleIds(fx.tdb, fx.admin);
      const root = await createBinder(fx.tdb, { name: "Shared", parentBinderId: null, createdBy: fx.admin });
      const priv = await createBinder(fx.tdb, { name: "Private notes", parentBinderId: root.id, createdBy: d.uNorth, visibilityScope: "private" });
      const inner = await createBinder(fx.tdb, { name: "Inner", parentBinderId: priv.id, createdBy: d.uNorth });
      const docShared = await makeDoc(fx, { title: "Shared doc" });
      const docPriv = await makeDoc(fx, { title: "Doc filed privately" });
      await addDocumentToBinder(fx.tdb, { binderId: root.id, documentId: docShared, addedBy: fx.admin, userRoleIds: roles });
      await addDocumentToBinder(fx.tdb, { binderId: inner.id, documentId: docPriv, addedBy: fx.admin, userRoleIds: roles });

      as(d.uSouth);
      const outline = await api("GET", `/api/document-binders/${root.id}/outline`);
      assert.deepEqual(outline.body.sections.map((s: { id: number }) => s.id), [root.id], "the private section and its child are not walked");
      assert.equal(outline.body.sections[0].recursive_count, 1);
      const tree = await api("GET", "/api/document-binders?counts=1");
      assert.deepEqual(tree.body.binders.map((b: { id: number }) => b.id), [root.id]);
      assert.equal(tree.body.binders[0].document_count_recursive, 1, "a hidden section's documents do not count towards its parent");
      const list = await api("GET", "/api/document-binders/list");
      assert.equal(list.body.binders[0].document_count, 1);
      assert.equal(list.body.binders[0].section_count, 0);
      const docs = await api("GET", `/api/documents?page=1&per_page=25&binder_id=${root.id}`);
      assert.deepEqual(docs.body.documents.map((x: { id: number }) => x.id), [docShared]);
      const hidden = await api("GET", `/api/documents?page=1&per_page=25&binder_id=${priv.id}`);
      assert.equal(hidden.body.total, 0, "filtering by a hidden binder matches nothing");
      await assertHidden(inner.id, "section under a private section");

      as(d.uNorth);
      const mine = await api("GET", `/api/document-binders/${root.id}/outline`);
      assert.deepEqual(mine.body.sections.map((s: { id: number }) => s.id), [root.id, priv.id, inner.id]);
    });
  });

  it("never makes a document readable: contents stay canRead-filtered inside a visible binder", async () => {
    await withBinderFixture(async (fx) => {
      const roles = await getUserRoleIds(fx.tdb, fx.admin);
      const b = await createBinder(fx.tdb, { name: "Mine", parentBinderId: null, createdBy: fx.spoc, visibilityScope: "private" });
      const hiddenDoc = await makeDoc(fx, { stage: fx.stageReview });
      await addDocumentToBinder(fx.tdb, { binderId: b.id, documentId: hiddenDoc, addedBy: fx.admin, userRoleIds: roles });
      as(fx.spoc);
      const docs = await api("GET", `/api/document-binders/${b.id}/documents`);
      assert.equal(docs.status, 200);
      assert.deepEqual(docs.body.documents, [], "the creator sees the binder, not a document they cannot read");
    });
  });

  it("division needs a brand; only the creator or a tenant admin may change visibility; the change is audited", async () => {
    await withBinderFixture(async (fx) => {
      const d = await divisions(fx);
      as(d.uNorth);
      const noBrand = await api("POST", "/api/document-binders", { name: "X", visibility_scope: "division" });
      assert.equal(noBrand.status, 400);
      assert.equal(noBrand.body.error, "brand_required");
      const bad = await api("POST", "/api/document-binders", { name: "Y", visibility_scope: "everyone" });
      assert.equal(bad.body.error, "invalid_visibility_scope");
      const b = (await api("POST", "/api/document-binders", { name: "Z" })).body.binder;
      assert.equal(b.visibility_scope, "tenant");
      await activate(fx.tdb, b.id);

      as(d.uSouth);
      const denied = await api("PATCH", `/api/document-binders/${b.id}`, { visibility_scope: "private" });
      assert.equal(denied.status, 403);
      assert.equal(denied.body.error, "visibility_change_forbidden");

      as(d.uNorth);
      const ok = await api("PATCH", `/api/document-binders/${b.id}`, { visibility_scope: "division", brand_id: fx.brandA });
      assert.equal(ok.status, 200);
      assert.equal(ok.body.binder.visibility_scope, "division");
      const clear = await api("PATCH", `/api/document-binders/${b.id}`, { brand_id: null });
      assert.equal(clear.body.error, "brand_required", "a division binder cannot lose its brand");
      await new Promise((r) => setTimeout(r, 150));
      const audit = await appDb.get<{ before_json: string; after_json: string }>(
        `SELECT before_json, after_json FROM system_audit_log
          WHERE tenant_id = ? AND action = 'document.binder.visibility_change' AND target_id = ? ORDER BY id DESC LIMIT 1`,
        [TENANT_ID, String(b.id)],
      );
      assert.ok(audit, "visibility change audited");
      assert.match(String(audit!.after_json), /division/);

      as(fx.admin);
      assert.equal((await api("PATCH", `/api/document-binders/${b.id}`, { visibility_scope: "tenant" })).status, 200, "a tenant admin may");
    });
  });

  it("hidden parent / target ids in request bodies answer 404", async () => {
    await withBinderFixture(async (fx) => {
      const d = await divisions(fx);
      const priv = await createBinder(fx.tdb, { name: "Priv", parentBinderId: null, createdBy: d.uNorth, visibilityScope: "private" });
      const mine = await createBinder(fx.tdb, { name: "South's", parentBinderId: null, createdBy: d.uSouth });
      const doc = await makeDoc(fx, { createdBy: d.uSouth });
      await addDocumentToBinder(fx.tdb, { binderId: mine.id, documentId: doc, addedBy: d.uSouth, userRoleIds: await getUserRoleIds(fx.tdb, d.uSouth) });
      as(d.uSouth);
      assert.equal((await api("POST", "/api/document-binders", { name: "Sneaky", parent_binder_id: priv.id })).status, 404);
      assert.equal((await api("PATCH", `/api/document-binders/${mine.id}`, { parent_binder_id: priv.id })).status, 404);
      assert.equal((await api("POST", `/api/document-binders/${mine.id}/documents/${doc}/move`, { to_binder_id: priv.id })).status, 404);
      assert.equal((await api("POST", "/api/documents/bulk/binder-add", { document_ids: [doc], binder_id: priv.id })).status, 404);
      assert.equal((await api("GET", `/api/document-binders/contents?binder_id=${priv.id}`)).status, 404);
    });
  });

  it("a user can reorder the siblings they see while a hidden sibling keeps its slot", async () => {
    await withBinderFixture(async (fx) => {
      const d = await divisions(fx);
      const a = await createBinder(fx.tdb, { name: "A", parentBinderId: null, createdBy: fx.admin });
      const h = await createBinder(fx.tdb, { name: "H", parentBinderId: null, createdBy: d.uNorth, visibilityScope: "private" });
      const c = await createBinder(fx.tdb, { name: "C", parentBinderId: null, createdBy: fx.admin });
      as(d.uSouth);
      // Top-level order is shared by everyone: only tenant admins and
      // binders.manage holders may change it (services/binderPermissions.ts).
      const refused = await api("PATCH", "/api/document-binders/order", { parent_binder_id: null, binder_ids: [c.id, a.id] });
      assert.equal(refused.status, 403);
      assert.equal(refused.body.error, "binder_forbidden");
      await fx.tdb.run("INSERT INTO role_permissions (role_id, permission_key) VALUES (?, 'binders.manage')", [fx.roleSpoc]);
      const r = await api("PATCH", "/api/document-binders/order", { parent_binder_id: null, binder_ids: [c.id, a.id] });
      assert.equal(r.status, 200);
      const pos = await fx.tdb.all<{ id: number; position: number }>("SELECT id, position FROM document_binders ORDER BY position");
      assert.deepEqual(pos.map((p) => Number(p.id)), [c.id, h.id, a.id], "hidden H keeps slot 2");
      const leak = await api("PATCH", "/api/document-binders/order", { parent_binder_id: null, binder_ids: [c.id, h.id, a.id] });
      assert.equal(leak.status, 400, "naming a hidden sibling is refused like any unknown id");
    });
  });

  it("the owner's notification never names a binder they cannot see", async () => {
    await withBinderFixture(async (fx) => {
      const d = await divisions(fx);
      const doc = await makeDoc(fx, { createdBy: d.uSouth, title: "South leaflet" });
      const priv = await createBinder(fx.tdb, { name: "Secret project", parentBinderId: null, createdBy: d.uNorth, visibilityScope: "private" });
      as(d.uNorth);
      assert.equal((await api("POST", `/api/document-binders/${priv.id}/documents`, { document_id: doc })).status, 201);
      const n = await fx.tdb.get<{ message: string; link_url: string | null }>(
        "SELECT message, link_url FROM in_app_notifications WHERE user_id = ? ORDER BY id DESC LIMIT 1", [d.uSouth],
      );
      assert.ok(n);
      assert.doesNotMatch(n!.message, /Secret project/);
      assert.match(n!.message, /a binder you do not have access to/);
      assert.equal(n!.link_url, null);
    });
  });

  it("tenant isolation: another tenant's binder is not found, and never listed", async () => {
    await withBinderFixture(async (fx) => {
      const foreign = await createBinder(fx.otherTdb, { name: "Foreign", parentBinderId: null, createdBy: fx.other });
      as(fx.admin);
      assert.equal((await api("GET", `/api/document-binders/${foreign.id}`)).status, 404);
      assert.deepEqual(await treeIds(), []);
      assert.equal(await binderHiddenFrom(fx.tdb, await resolveBinderAccess(fx.tdb, fx.spoc), foreign.id), false,
        "a binder of another tenant does not exist here (not 'hidden')");
      as(fx.other, OTHER_TENANT_ID);
      assert.equal((await api("GET", `/api/document-binders/${foreign.id}`)).status, 200);
    });
  });
  it("a compliance package of a hidden binder answers 404 on every package route", async () => {
    await withBinderFixture(async (fx) => {
      const d = await divisions(fx);
      await fx.tdb.run("INSERT INTO tenant_settings (restrict_source_download) VALUES (1) ON CONFLICT DO NOTHING");
      await fx.tdb.run("UPDATE tenant_settings SET compliance_package_enabled = ?", [true]);
      const b = await createBinder(fx.tdb, { name: "Private package", parentBinderId: null, createdBy: d.uNorth, visibilityScope: "private" });
      as(fx.admin);
      const created = await api("POST", "/api/compliance-packages", { binder_id: b.id, brand_id: fx.brandA });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const pkgId = created.body.package.id;
      as(d.uSouth);
      for (const p of ["", "/checklist", "/forms"]) {
        assert.equal((await api("GET", `/api/compliance-packages/${pkgId}${p}`)).status, 404, `GET /${pkgId}${p}`);
      }
      assert.equal((await api("GET", `/api/compliance-packages/by-binder/${b.id}`)).status, 404);
      assert.equal((await api("POST", `/api/compliance-packages/${pkgId}/generate`)).status, 404);
      as(d.uNorth);
      assert.equal((await api("GET", `/api/compliance-packages/${pkgId}`)).status, 200, "the creator still sees it");
    });
  });

  it("visibility may change while locked, but not the brand it depends on", async () => {
    await withBinderFixture(async (fx) => {
      const b = await createBinder(fx.tdb, { name: "Locked", parentBinderId: null, createdBy: fx.admin, defaults: { brandId: fx.brandA } });
      await fx.tdb.run("UPDATE document_binders SET locked_at = now(), locked_by = ? WHERE id = ?", [fx.admin, b.id]);
      as(fx.admin);
      const vis = await api("PATCH", `/api/document-binders/${b.id}`, { visibility_scope: "division" });
      assert.equal(vis.status, 200, JSON.stringify(vis.body));
      assert.equal(vis.body.binder.visibility_scope, "division");
      const brand = await api("PATCH", `/api/document-binders/${b.id}`, { visibility_scope: "division", brand_id: fx.brandB });
      assert.equal(brand.status, 409);
      assert.equal(brand.body.error, "binder_locked");
    });
  });
});

// ---------------------------------------------------------------------------
// Tracker M10: a section's STORED scope is never wider than the binders above
// it — inherited on create, materialised before a move.
// ---------------------------------------------------------------------------

const scopeOf = async (fx: BinderFixture, id: number) =>
  fx.tdb.get<{ visibility_scope: string; brand_id: number | null }>("SELECT visibility_scope, brand_id FROM document_binders WHERE id = ?", [id]);

describe("section scope inheritance (M10)", () => {
  it("a section created inside a division binder is stored division-scoped with the same brand", async () => {
    await withBinderFixture(async (fx) => {
      const d = await divisions(fx);
      const div = await createBinder(fx.tdb, {
        name: "North", parentBinderId: null, createdBy: d.uNorth, defaults: { brandId: fx.brandA }, visibilityScope: "division",
      });
      as(d.uNorth);
      const r = await api("POST", "/api/document-binders", { name: "Section 1", parent_binder_id: div.id });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      assert.equal(r.body.binder.visibility_scope, "division");
      assert.equal(Number(r.body.binder.brand_id), fx.brandA);
      // Asking for division without a brand fills the parent's brand.
      const r2 = await api("POST", "/api/document-binders", { name: "Section 2", parent_binder_id: div.id, visibility_scope: "division" });
      assert.equal(r2.status, 201, JSON.stringify(r2.body));
      assert.equal(Number(r2.body.binder.brand_id), fx.brandA);
      // Narrower is fine.
      const r3 = await api("POST", "/api/document-binders", { name: "Section 3", parent_binder_id: div.id, visibility_scope: "private" });
      assert.equal(r3.status, 201);
      assert.equal(r3.body.binder.visibility_scope, "private");
      // Nested sections inherit through the chain.
      const deep = await createBinder(fx.tdb, { name: "Deep", parentBinderId: r.body.binder.id, createdBy: d.uNorth });
      assert.deepEqual(await scopeOf(fx, deep.id), { visibility_scope: "division", brand_id: fx.brandA });
      // A section under a tenant binder stays tenant.
      const open = await createBinder(fx.tdb, { name: "Open", parentBinderId: null, createdBy: fx.admin });
      const s = await createBinder(fx.tdb, { name: "Open section", parentBinderId: open.id, createdBy: fx.admin });
      assert.equal(s.visibility_scope, "tenant");
    });
  });

  it("asking for a wider scope than the parent for a section answers 400", async () => {
    await withBinderFixture(async (fx) => {
      const d = await divisions(fx);
      const div = await createBinder(fx.tdb, {
        name: "North", parentBinderId: null, createdBy: d.uNorth, defaults: { brandId: fx.brandA }, visibilityScope: "division",
      });
      as(d.uNorth);
      const wide = await api("POST", "/api/document-binders", { name: "Everyone", parent_binder_id: div.id, visibility_scope: "tenant" });
      assert.equal(wide.status, 400);
      assert.equal(wide.body.error, "section_scope_wider_than_parent");
      // brandB is in Common — every division sees it — so it is wider than brandA's North.
      const otherBrand = await api("POST", "/api/document-binders", {
        name: "Common brand", parent_binder_id: div.id, visibility_scope: "division", brand_id: fx.brandB,
      });
      assert.equal(otherBrand.status, 400);
      assert.equal(otherBrand.body.error, "section_scope_wider_than_parent");
      const priv = await createBinder(fx.tdb, { name: "Mine", parentBinderId: null, createdBy: d.uNorth, visibilityScope: "private" });
      const underPriv = await api("POST", "/api/document-binders", {
        name: "Div", parent_binder_id: priv.id, visibility_scope: "division", brand_id: fx.brandA,
      });
      assert.equal(underPriv.status, 400);
      assert.equal(underPriv.body.error, "section_scope_wider_than_parent");
      const inherit = await api("POST", "/api/document-binders", { name: "Inherit", parent_binder_id: priv.id });
      assert.equal(inherit.body.binder.visibility_scope, "private");
      assert.equal((await fx.tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM document_binders WHERE name IN ('Everyone', 'Common brand', 'Div')"))!.n, 0);
    });
  });

  it("a section moved to the root keeps its division scope and stays hidden from another division", async () => {
    await withBinderFixture(async (fx) => {
      const d = await divisions(fx);
      const div = await createBinder(fx.tdb, {
        name: "North", parentBinderId: null, createdBy: d.uNorth, defaults: { brandId: fx.brandA }, visibilityScope: "division",
      });
      const sec = await createBinder(fx.tdb, { name: "Section", parentBinderId: div.id, createdBy: d.uNorth });
      const child = await createBinder(fx.tdb, { name: "Child", parentBinderId: sec.id, createdBy: d.uNorth });
      // Pre-M10 data: sections stored as tenant under a division binder.
      await fx.tdb.run("UPDATE document_binders SET visibility_scope = 'tenant', brand_id = NULL WHERE id IN (?, ?)", [sec.id, child.id]);
      as(d.uSouth);
      assert.deepEqual(await treeIds(), [], "hidden from South through its parent");

      as(d.uNorth);
      const moved = await api("PATCH", `/api/document-binders/${sec.id}`, { parent_binder_id: null });
      assert.equal(moved.status, 200, JSON.stringify(moved.body));
      assert.equal(moved.body.binder.parent_binder_id, null);
      assert.equal(moved.body.binder.visibility_scope, "division");
      assert.equal(Number(moved.body.binder.brand_id), fx.brandA);
      assert.deepEqual(await treeIds(), [div.id, sec.id, child.id].sort());

      as(d.uSouth);
      assert.deepEqual(await treeIds(), [], "the moved section, and the section inside it, stay hidden from South");
      await assertHidden(sec.id, "moved section");
      await assertHidden(child.id, "child of moved section");

      // The child, moved out on its own later, picks up the scope it has through the moved section.
      as(d.uNorth);
      const childMoved = await api("PATCH", `/api/document-binders/${child.id}`, { parent_binder_id: null });
      assert.equal(childMoved.status, 200, JSON.stringify(childMoved.body));
      assert.equal(childMoved.body.binder.visibility_scope, "division");
      as(d.uSouth);
      assert.deepEqual(await treeIds(), []);
    });
  });

  it("moving between parents never widens", async () => {
    await withBinderFixture(async (fx) => {
      const d = await divisions(fx);
      const priv = await createBinder(fx.tdb, { name: "Mine", parentBinderId: null, createdBy: d.uNorth, visibilityScope: "private" });
      const open = await createBinder(fx.tdb, { name: "Open", parentBinderId: null, createdBy: d.uNorth });
      const sec = await createBinder(fx.tdb, { name: "Secret section", parentBinderId: priv.id, createdBy: d.uNorth });
      await fx.tdb.run("UPDATE document_binders SET visibility_scope = 'tenant' WHERE id = ?", [sec.id]);
      as(d.uNorth);
      const r = await api("PATCH", `/api/document-binders/${sec.id}`, { parent_binder_id: open.id });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.binder.visibility_scope, "private", "private parent → private once under a tenant parent");
      as(d.uSouth);
      assert.deepEqual(await listIds(), [open.id]);

      // Into a narrower parent: the runtime chain rule narrows; the stored scope is untouched.
      const div = await createBinder(fx.tdb, {
        name: "North", parentBinderId: null, createdBy: d.uNorth, defaults: { brandId: fx.brandA }, visibilityScope: "division",
      });
      const plain = await createBinder(fx.tdb, { name: "Plain", parentBinderId: null, createdBy: d.uNorth });
      as(d.uNorth);
      const into = await api("PATCH", `/api/document-binders/${plain.id}`, { parent_binder_id: div.id });
      assert.equal(into.status, 200);
      assert.equal(into.body.binder.visibility_scope, "tenant");
      as(d.uSouth);
      assert.equal((await api("GET", `/api/document-binders/${plain.id}`)).status, 404);

      // Unrelated division brands above and on the row: no single stored scope fits → refused.
      const southDiv = await createBinder(fx.tdb, {
        name: "South div", parentBinderId: null, createdBy: fx.admin, defaults: { brandId: fx.brandB }, visibilityScope: "division",
      });
      await fx.tdb.run("DELETE FROM division_brands WHERE brand_id = ?", [fx.brandB]);
      await fx.tdb.run("INSERT INTO division_brands (division_id, brand_id) VALUES (?, ?)", [d.south, fx.brandB]);
      const odd = await createBinder(fx.tdb, { name: "Odd", parentBinderId: southDiv.id, createdBy: fx.admin });
      await fx.tdb.run("UPDATE document_binders SET visibility_scope = 'division', brand_id = ? WHERE id = ?", [fx.brandA, odd.id]);
      as(fx.admin);
      const conflict = await api("PATCH", `/api/document-binders/${odd.id}`, { parent_binder_id: null });
      assert.equal(conflict.status, 409);
      assert.equal(conflict.body.error, "binder_move_would_widen");
      assert.equal((await fx.tdb.get<{ p: number }>("SELECT parent_binder_id AS p FROM document_binders WHERE id = ?", [odd.id]))!.p, southDiv.id);
    });
  });

  it("the visibility endpoint can still widen explicitly, with manage rights only", async () => {
    await withBinderFixture(async (fx) => {
      const d = await divisions(fx);
      const div = await createBinder(fx.tdb, {
        name: "North", parentBinderId: null, createdBy: d.uNorth, defaults: { brandId: fx.brandA }, visibilityScope: "division",
      });
      const sec = await createBinder(fx.tdb, { name: "Section", parentBinderId: div.id, createdBy: d.uNorth });
      as(d.uNorth);
      assert.equal((await api("PATCH", `/api/document-binders/${sec.id}`, { parent_binder_id: null })).status, 200);
      as(d.uSouth);
      const denied = await api("PATCH", `/api/document-binders/${sec.id}`, { visibility_scope: "tenant" });
      assert.equal(denied.status, 404, "South cannot even see it");
      as(d.uNorth);
      const widened = await api("PATCH", `/api/document-binders/${sec.id}`, { visibility_scope: "tenant" });
      assert.equal(widened.status, 200, JSON.stringify(widened.body));
      assert.equal(widened.body.binder.visibility_scope, "tenant");
      as(d.uSouth);
      assert.deepEqual(await listIds(), [sec.id]);
    });
  });
});
