import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import {
  OTHER_TENANT_ID, TENANT_ID, appDb, api, as, makeDoc, makeVersion, startHarness, stopHarness, withBinderFixture,
  type BinderFixture,
} from "./helpers/binderFixture.js";
import documentBindersRouter from "../src/routes/document-binders.js";
import searchRouter from "../src/routes/search.js";
import { createBinder } from "../src/services/documentBinder.js";

// ---------------------------------------------------------------------------
// Binder lifecycle (migration 113): draft → active ⇄ locked, active ⇄ archived.
// ---------------------------------------------------------------------------

const PASSWORD = "Binder-Lifecycle-Pass-1";

before(async () => {
  await startHarness([
    ["/api/document-binders", documentBindersRouter],
    ["/api/search", searchRouter],
  ]);
});
after(async () => { await stopHarness(); });

async function setPassword(userId: number) {
  await appDb.run("UPDATE users SET password_hash = ? WHERE id = ?", [bcrypt.hashSync(PASSWORD, 4), userId]);
}

async function status(fx: BinderFixture, id: number): Promise<string> {
  return (await fx.tdb.get<{ s: string }>("SELECT lifecycle_status AS s FROM document_binders WHERE id = ?", [id]))!.s;
}

async function makeActive(fx: BinderFixture, id: number) {
  await fx.tdb.run("UPDATE document_binders SET lifecycle_status = ? WHERE id = ?", ["active", id]);
}

const treeIds = async (qs = "") => (await api("GET", `/api/document-binders${qs}`)).body.binders.map((b: { id: number }) => b.id).sort();
const listIds = async (qs = "") => (await api("GET", `/api/document-binders/list${qs}`)).body.binders.map((b: { id: number }) => b.id).sort();

describe("binder lifecycle — draft", () => {
  it("a new top-level binder is a draft seen only by its creator and tenant admins; a section is created active", async () => {
    await withBinderFixture(async (fx) => {
      as(fx.spoc);
      const created = await api("POST", "/api/document-binders", { name: "Lifecycle draft" });
      assert.equal(created.status, 201);
      assert.equal(created.body.binder.lifecycle_status, "draft");
      const id = created.body.binder.id;
      const section = await api("POST", "/api/document-binders", { name: "Part 1", parent_binder_id: id });
      assert.equal(section.body.binder.lifecycle_status, "active");
      assert.deepEqual(await treeIds(), [id, section.body.binder.id].sort(), "the creator sees their draft");

      const other = Number((await fx.tdb.run(
        "INSERT INTO users (email, password_hash, name, status) VALUES ('other-spoc@h.com', 'x', 'Other SPOC', 'active')",
      )).lastInsertRowid);
      await fx.tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [other, fx.roleSpoc]);
      as(other);
      assert.deepEqual(await treeIds(), [], "another user does not see the draft");
      assert.deepEqual(await listIds(), []);
      assert.deepEqual((await api("GET", "/api/search?q=lifecycle")).body.binders, []);
      assert.equal((await api("GET", `/api/document-binders/${id}`)).status, 404, "a direct link does not disclose it");
      assert.equal((await api("GET", `/api/document-binders/${section.body.binder.id}`)).status, 404, "nor its sections");

      as(fx.admin);
      assert.deepEqual(await treeIds(), [id, section.body.binder.id].sort(), "tenant admins see drafts");
    });
  });

  it("draft auto-activates when its first document is filed (even into a section), audited", async () => {
    await withBinderFixture(async (fx) => {
      const testStart = new Date().toISOString();
      as(fx.admin);
      const root = (await api("POST", "/api/document-binders", { name: "Auto activate" })).body.binder;
      const sec = (await api("POST", "/api/document-binders", { name: "S", parent_binder_id: root.id })).body.binder;
      assert.equal(await status(fx, root.id), "draft");
      const doc = await makeDoc(fx);
      assert.equal((await api("POST", `/api/document-binders/${sec.id}/documents`, { document_id: doc })).status, 201);
      assert.equal(await status(fx, root.id), "active");
      assert.equal(await status(fx, sec.id), "active");
      await new Promise((r) => setTimeout(r, 150));
      const audit = await appDb.get<{ after_json: string }>(
        `SELECT after_json FROM system_audit_log WHERE tenant_id = ? AND action = 'document.binder.lifecycle_change' AND target_id = ?
            AND created_at >= ? ORDER BY id DESC LIMIT 1`,
        [TENANT_ID, String(root.id), testStart],
      );
      assert.ok(audit, "activation audited");
      assert.match(String(audit!.after_json), /first_document_filed/);
      as(fx.spoc);
      assert.deepEqual(await treeIds(), [root.id, sec.id].sort(), "now visible to everyone");
    });
  });

  it("manual Activate: draft → active only, top-level only", async () => {
    await withBinderFixture(async (fx) => {
      as(fx.admin);
      const root = (await api("POST", "/api/document-binders", { name: "Manual" })).body.binder;
      const sec = (await api("POST", "/api/document-binders", { name: "S", parent_binder_id: root.id })).body.binder;
      const r = await api("PATCH", `/api/document-binders/${root.id}/activate`);
      assert.equal(r.status, 200);
      assert.equal(r.body.binder.lifecycle_status, "active");
      const again = await api("PATCH", `/api/document-binders/${root.id}/activate`);
      assert.equal(again.status, 409);
      assert.equal(again.body.error, "binder_not_draft");
      const s = await api("PATCH", `/api/document-binders/${sec.id}/activate`);
      assert.equal(s.status, 400);
      assert.equal(s.body.error, "lifecycle_top_level_only");
    });
  });
});

describe("binder lifecycle — lock keeps lifecycle_status in step", () => {
  it("lock sets locked, Create Draft sets active; a draft or archived binder cannot be locked", async () => {
    await withBinderFixture(async (fx) => {
      await setPassword(fx.admin);
      as(fx.admin);
      const b = (await api("POST", "/api/document-binders", { name: "Lock me" })).body.binder;
      const draftLock = await api("POST", `/api/document-binders/${b.id}/lock`, { password: PASSWORD, reason: "x" });
      assert.equal(draftLock.status, 409);
      assert.equal(draftLock.body.error, "binder_draft");
      await makeActive(fx, b.id);
      assert.equal((await api("POST", `/api/document-binders/${b.id}/lock`, { password: PASSWORD, reason: "Freeze" })).status, 201);
      assert.equal(await status(fx, b.id), "locked");
      assert.equal((await api("POST", `/api/document-binders/${b.id}/unlock`, { password: PASSWORD, reason: "Reopen" })).status, 200);
      assert.equal(await status(fx, b.id), "active");

      assert.equal((await api("PATCH", `/api/document-binders/${b.id}/archive`, { reason: "Done" })).status, 200);
      const archivedLock = await api("POST", `/api/document-binders/${b.id}/lock`, { password: PASSWORD, reason: "x" });
      assert.equal(archivedLock.status, 409);
      assert.equal(archivedLock.body.error, "binder_archived");
    });
  });
});

describe("binder lifecycle — archive and restore", () => {
  it("archive refuses while the binder or a section in it is locked, and needs a reason", async () => {
    await withBinderFixture(async (fx) => {
      await setPassword(fx.admin);
      as(fx.admin);
      const b = (await api("POST", "/api/document-binders", { name: "Locked pack" })).body.binder;
      const sec = (await api("POST", "/api/document-binders", { name: "Sec", parent_binder_id: b.id })).body.binder;
      await makeActive(fx, b.id);
      assert.equal((await api("PATCH", `/api/document-binders/${b.id}/archive`, { reason: "  " })).body.error, "reason_required");

      assert.equal((await api("POST", `/api/document-binders/${b.id}/lock`, { password: PASSWORD, reason: "Freeze" })).status, 201);
      const refused = await api("PATCH", `/api/document-binders/${b.id}/archive`, { reason: "Retire" });
      assert.equal(refused.status, 409);
      assert.equal(refused.body.error, "binder_locked");
      assert.equal(await status(fx, b.id), "locked", "a refused archive changes nothing");

      await api("POST", `/api/document-binders/${b.id}/unlock`, { password: PASSWORD, reason: "Reopen" });
      assert.equal((await api("POST", `/api/document-binders/${sec.id}/lock`, { password: PASSWORD, reason: "Freeze section" })).status, 201);
      const sectionLocked = await api("PATCH", `/api/document-binders/${b.id}/archive`, { reason: "Retire" });
      assert.equal(sectionLocked.status, 409);
      assert.equal(sectionLocked.body.error, "binder_locked");
      assert.equal(await status(fx, b.id), "active");
    });
  });

  it("an empty draft can be archived (L1): it stays creator-only while archived and restores as a draft", async () => {
    await withBinderFixture(async (fx) => {
      as(fx.spoc);
      const draft = (await api("POST", "/api/document-binders", { name: "Created by mistake" })).body.binder;
      assert.equal(draft.lifecycle_status, "draft");

      const other = Number((await fx.tdb.run(
        "INSERT INTO users (email, password_hash, name, status) VALUES ('other-archive@h.com', 'x', 'Other', 'active')",
      )).lastInsertRowid);
      await fx.tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [other, fx.roleSpoc]);
      as(other);
      assert.equal((await api("PATCH", `/api/document-binders/${draft.id}/archive`, { reason: "x" })).status, 404,
        "someone who cannot see the draft cannot archive it");

      as(fx.spoc);
      const r = await api("PATCH", `/api/document-binders/${draft.id}/archive`, { reason: "Created by mistake" });
      assert.equal(r.status, 200);
      assert.equal(r.body.binder.lifecycle_status, "archived");
      assert.deepEqual(await treeIds("?include_archived=1"), [draft.id], "the creator still sees it under Show archived");

      as(other);
      assert.deepEqual(await treeIds("?include_archived=1"), [], "archiving a draft does not show it to anyone new");
      assert.deepEqual(await listIds("?include_archived=1"), []);
      assert.equal((await api("GET", `/api/document-binders/${draft.id}`)).status, 404);
      assert.equal((await api("PATCH", `/api/document-binders/${draft.id}/restore`)).status, 404);

      as(fx.admin);
      assert.deepEqual(await treeIds("?include_archived=1"), [draft.id], "tenant admins see it");
      const restored = await api("PATCH", `/api/document-binders/${draft.id}/restore`);
      assert.equal(restored.status, 200);
      assert.equal(restored.body.binder.lifecycle_status, "draft", "restore returns it to the status it was archived from");
      const row = await fx.tdb.get<{ f: string | null }>("SELECT archived_from_status AS f FROM document_binders WHERE id = ?", [draft.id]);
      assert.equal(row!.f, null);
      as(other);
      assert.deepEqual(await treeIds("?include_archived=1"), [], "still a private draft after restore");
    });
  });

  it("archive hides the binder from default views, keeps it readable by link, makes it read-only, switches its rules off — and never touches a document", async () => {
    await withBinderFixture(async (fx) => {
      const testStart = new Date().toISOString();
      as(fx.admin);
      const b = (await api("POST", "/api/document-binders", { name: "Retire me" })).body.binder;
      const sec = (await api("POST", "/api/document-binders", { name: "Sec", parent_binder_id: b.id })).body.binder;
      const keep = (await api("POST", "/api/document-binders", { name: "Keep me" })).body.binder;
      const doc = await makeDoc(fx, { stage: fx.stageApproved, brandId: fx.brandA });
      const v = await makeVersion(fx, doc, { major: 1, minor: 0, status: "steady_state" });
      assert.equal((await api("POST", `/api/document-binders/${b.id}/documents`, { document_id: doc })).status, 201);
      await makeActive(fx, keep.id);
      assert.equal((await api("PUT", `/api/document-binders/${b.id}/filing-rule`, { criteria: { brand_id: [fx.brandA] } })).status, 200);
      assert.equal((await api("PUT", `/api/document-binders/${sec.id}/filing-rule`, { criteria: { brand_id: [fx.brandB] }, allow_auto_filing: false })).status, 200);

      const docBefore = await fx.tdb.get("SELECT * FROM documents WHERE id = ?", [doc]);
      const verBefore = await fx.tdb.all("SELECT * FROM document_versions WHERE document_id = ? ORDER BY id", [doc]);

      const r = await api("PATCH", `/api/document-binders/${b.id}/archive`, { reason: "Campaign ended" });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.binder.lifecycle_status, "archived");
      assert.equal(r.body.binder.archive_reason, "Campaign ended");
      assert.equal(r.body.binder.archived_by, fx.admin);
      assert.ok(r.body.binder.archived_at);
      assert.equal(r.body.rules_disabled, 1, "only the rule that was on is switched off");

      assert.deepEqual(await fx.tdb.get("SELECT * FROM documents WHERE id = ?", [doc]), docBefore, "the document row is untouched");
      assert.deepEqual(await fx.tdb.all("SELECT * FROM document_versions WHERE document_id = ? ORDER BY id", [doc]), verBefore, "its versions are untouched");
      assert.ok(v);

      const rules = await fx.tdb.all<{ binder_id: number; allow_auto_filing: boolean; disabled_by_archive: boolean }>(
        "SELECT binder_id, allow_auto_filing, disabled_by_archive FROM binder_filing_rules ORDER BY binder_id",
      );
      assert.deepEqual(rules.map((x) => [Number(x.binder_id), x.allow_auto_filing, x.disabled_by_archive]),
        [[b.id, false, true], [sec.id, false, false]]);

      assert.deepEqual(await treeIds(), [keep.id], "default tree excludes the archived binder and its sections");
      assert.deepEqual(await listIds(), [keep.id], "default list excludes it");
      assert.deepEqual(await treeIds("?include_archived=1"), [b.id, sec.id, keep.id].sort(), "Show archived includes them");
      assert.deepEqual(await listIds("?include_archived=1"), [b.id, keep.id].sort());
      assert.deepEqual((await api("GET", "/api/search?q=retire")).body.binders, [], "search leaves archived binders out");
      assert.equal((await api("GET", `/api/document-binders/${b.id}`)).status, 200, "still readable by link");
      assert.equal((await api("GET", `/api/document-binders/${sec.id}/outline`)).status, 200);

      const doc2 = await makeDoc(fx);
      const add = await api("POST", `/api/document-binders/${sec.id}/documents`, { document_id: doc2 });
      assert.equal(add.status, 409);
      assert.equal(add.body.error, "binder_archived");
      assert.equal((await api("PATCH", `/api/document-binders/${b.id}`, { name: "Renamed" })).body.error, "binder_archived");
      assert.equal((await api("POST", `/api/document-binders/${b.id}/auto-file`)).body.error, "binder_archived");
      assert.equal((await api("PATCH", `/api/document-binders/${b.id}/archive`, { reason: "again" })).body.error, "binder_archived");

      await new Promise((res) => setTimeout(res, 150));
      const audit = await appDb.get<{ reason: string }>(
        `SELECT reason FROM system_audit_log WHERE tenant_id = ? AND action = 'document.binder.archive' AND target_id = ?
            AND created_at >= ? ORDER BY id DESC LIMIT 1`,
        [TENANT_ID, String(b.id), testStart],
      );
      assert.equal(audit?.reason, "Campaign ended");
    });
  });

  it("restore round-trips: active again, archive fields cleared, exactly the archived-off rules switched back on", async () => {
    await withBinderFixture(async (fx) => {
      const testStart = new Date().toISOString();
      as(fx.admin);
      const b = (await api("POST", "/api/document-binders", { name: "Round trip" })).body.binder;
      const sec = (await api("POST", "/api/document-binders", { name: "Sec", parent_binder_id: b.id })).body.binder;
      await makeActive(fx, b.id);
      await api("PUT", `/api/document-binders/${b.id}/filing-rule`, { criteria: { brand_id: [fx.brandA] } });
      await api("PUT", `/api/document-binders/${sec.id}/filing-rule`, { criteria: { brand_id: [fx.brandB] }, allow_auto_filing: false });
      assert.equal((await api("PATCH", `/api/document-binders/${b.id}/restore`)).body.error, "binder_not_archived");
      await api("PATCH", `/api/document-binders/${b.id}/archive`, { reason: "Pause" });

      // Restoring is a MANAGE action (services/binderPermissions.ts): the SPOC
      // can see the admin's binder but may restore it only once their role
      // holds binders.manage.
      as(fx.spoc);
      const refused = await api("PATCH", `/api/document-binders/${b.id}/restore`);
      assert.equal(refused.status, 403);
      assert.equal(refused.body.error, "binder_forbidden");
      await fx.tdb.run("INSERT INTO role_permissions (role_id, permission_key) VALUES (?, 'binders.manage')", [fx.roleSpoc]);
      const r = await api("PATCH", `/api/document-binders/${b.id}/restore`);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.binder.lifecycle_status, "active");
      assert.equal(r.body.binder.archived_at, null);
      assert.equal(r.body.binder.archived_by, null);
      assert.equal(r.body.binder.archive_reason, null);
      assert.equal(r.body.rules_enabled, 1);
      const rules = await fx.tdb.all<{ binder_id: number; allow_auto_filing: boolean; disabled_by_archive: boolean }>(
        "SELECT binder_id, allow_auto_filing, disabled_by_archive FROM binder_filing_rules ORDER BY binder_id",
      );
      assert.deepEqual(rules.map((x) => [Number(x.binder_id), x.allow_auto_filing, x.disabled_by_archive]),
        [[b.id, true, false], [sec.id, false, false]], "a rule switched off by hand stays off");
      assert.deepEqual(await treeIds(), [b.id, sec.id].sort());
      await new Promise((res) => setTimeout(res, 150));
      const audit = await appDb.get<{ n: number | string }>(
        `SELECT COUNT(*) AS n FROM system_audit_log
          WHERE tenant_id = ? AND action = 'document.binder.restore' AND target_id = ? AND created_at >= ?`,
        [TENANT_ID, String(b.id), testStart],
      );
      assert.equal(Number(audit?.n), 1);
    });
  });

  it("tenant isolation: another tenant cannot activate, archive or restore", async () => {
    await withBinderFixture(async (fx) => {
      const b = await createBinder(fx.tdb, { name: "Mine", parentBinderId: null, createdBy: fx.admin });
      as(fx.other, OTHER_TENANT_ID);
      assert.equal((await api("PATCH", `/api/document-binders/${b.id}/activate`)).status, 404);
      assert.equal((await api("PATCH", `/api/document-binders/${b.id}/archive`, { reason: "x" })).status, 404);
      assert.equal((await api("PATCH", `/api/document-binders/${b.id}/restore`)).status, 404);
      assert.equal(await status(fx, b.id), "draft");
    });
  });
});

// ---------------------------------------------------------------------------
// Tracker M10: moving a section out of a draft binder carries the draft
// restriction onto it, so the move never shows it to anyone new.
// ---------------------------------------------------------------------------

describe("binder lifecycle — moving out of a draft (M10)", () => {
  it("a section moved out of a draft binder stays a draft until filed into or activated", async () => {
    await withBinderFixture(async (fx) => {
      as(fx.admin);
      const draft = (await api("POST", "/api/document-binders", { name: "Draft root" })).body.binder;
      const sec = (await api("POST", "/api/document-binders", { name: "S", parent_binder_id: draft.id })).body.binder;
      const child = (await api("POST", "/api/document-binders", { name: "C", parent_binder_id: sec.id })).body.binder;
      const sec2 = (await api("POST", "/api/document-binders", { name: "S2", parent_binder_id: draft.id })).body.binder;
      const sec3 = (await api("POST", "/api/document-binders", { name: "S3", parent_binder_id: draft.id })).body.binder;
      const open = (await api("POST", "/api/document-binders", { name: "Open" })).body.binder;
      await makeActive(fx, open.id);

      // Within the same draft binder: nothing to carry.
      const within = await api("PATCH", `/api/document-binders/${sec.id}`, { parent_binder_id: sec2.id });
      assert.equal(within.status, 200, JSON.stringify(within.body));
      assert.equal(await status(fx, sec.id), "active");

      // Out to the root: S becomes a draft, hidden with its section from everyone else.
      const out = await api("PATCH", `/api/document-binders/${sec.id}`, { parent_binder_id: null });
      assert.equal(out.status, 200, JSON.stringify(out.body));
      assert.equal(out.body.binder.lifecycle_status, "draft");
      // Under an active binder: S3 becomes a draft section.
      const under = await api("PATCH", `/api/document-binders/${sec3.id}`, { parent_binder_id: open.id });
      assert.equal(under.status, 200, JSON.stringify(under.body));
      assert.equal(await status(fx, sec3.id), "draft");

      as(fx.spoc);
      assert.deepEqual(await treeIds(), [open.id], "nothing that left the draft is visible to anyone new");
      assert.equal((await api("GET", `/api/document-binders/${sec.id}`)).status, 404);
      assert.equal((await api("GET", `/api/document-binders/${child.id}`)).status, 404);
      assert.equal((await api("GET", `/api/document-binders/${sec3.id}`)).status, 404);

      // Filing the first document (even into its section) activates it, as for any draft.
      as(fx.admin);
      const doc = await makeDoc(fx);
      assert.equal((await api("POST", `/api/document-binders/${child.id}/documents`, { document_id: doc })).status, 201);
      assert.equal(await status(fx, sec.id), "active");
      assert.equal(await status(fx, draft.id), "draft", "the binder it left is untouched");
      // Activate works on a draft section; an active section still answers lifecycle_top_level_only.
      const act = await api("PATCH", `/api/document-binders/${sec3.id}/activate`);
      assert.equal(act.status, 200, JSON.stringify(act.body));
      assert.equal(act.body.binder.lifecycle_status, "active");
      assert.equal((await api("PATCH", `/api/document-binders/${sec3.id}/activate`)).body.error, "lifecycle_top_level_only");

      as(fx.spoc);
      assert.deepEqual(await treeIds(), [open.id, sec.id, child.id, sec3.id].sort());
    });
  });

  it("refuses to move a section out of someone else's draft (409 binder_move_would_widen)", async () => {
    await withBinderFixture(async (fx) => {
      const draft = await createBinder(fx.tdb, { name: "Spoc draft", parentBinderId: null, createdBy: fx.spoc });
      const sec = await createBinder(fx.tdb, { name: "Admin section", parentBinderId: draft.id, createdBy: fx.admin });
      as(fx.admin);
      const r = await api("PATCH", `/api/document-binders/${sec.id}`, { parent_binder_id: null });
      assert.equal(r.status, 409);
      assert.equal(r.body.error, "binder_move_would_widen");
      const row = await fx.tdb.get<{ p: number; s: string }>("SELECT parent_binder_id AS p, lifecycle_status AS s FROM document_binders WHERE id = ?", [sec.id]);
      assert.equal(Number(row!.p), draft.id);
      assert.equal(row!.s, "active");
    });
  });
});
