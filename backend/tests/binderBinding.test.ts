import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import bcrypt from "bcryptjs";
import {
  OTHER_TENANT_ID, TENANT_ID, appDb, api, as, makeAsset, makeDoc, makeVersion, startHarness, stopHarness,
  withBinderFixture, type BinderFixture,
} from "./helpers/binderFixture.js";
import documentBindersRouter from "../src/routes/document-binders.js";
import { getUserRoleIds } from "../src/services/document.js";
import { resolveVisibility } from "../src/services/documentVisibility.js";
import { buildDocumentZip } from "../src/services/documentExport.js";
import { extractArchive } from "../src/services/documentBulkUpload.js";
import { filesAsOfVersion, setBinding } from "../src/services/binderBinding.js";
import {
  BinderValidationError, addDocumentToBinder, createBinder,
} from "../src/services/documentBinder.js";

// ---------------------------------------------------------------------------
// Group 2 — approved-only version binding, binder lock with immutable
// snapshots, binding-aware export.
// ---------------------------------------------------------------------------

const PASSWORD = "Binder-Lock-Pass-1";

before(async () => {
  await startHarness([["/api/document-binders", documentBindersRouter]]);
});
after(async () => { await stopHarness(); });

async function visFor(fx: BinderFixture, userId: number) {
  return resolveVisibility(fx.tdb, userId, await getUserRoleIds(fx.tdb, userId));
}

const actorOf = (fx: BinderFixture) => ({ actorId: fx.admin, tenantId: TENANT_ID, source: "api" as const });

/**
 * docA: v1.0 steady_state (asset A1, locked + watermarked), then a v1.1 draft
 *       with a new file version A2 (unlocked).
 * docB: only a v0.1 draft (no approved version).
 * docC: v1.0 steady_state, visible to the admin only (Review stage).
 */
async function fixtureDocs(fx: BinderFixture) {
  const docA = await makeDoc(fx, { title: "Approved then amended", stage: fx.stageApproved });
  const a10 = await makeVersion(fx, docA, { major: 1, minor: 0, status: "steady_state" });
  const a1 = await makeAsset(fx, docA, { versionId: a10, bytes: "%PDF A1 CLEAN", watermarked: "%PDF A1 WM", locked: true });
  const a11 = await makeVersion(fx, docA, { major: 1, minor: 1, status: "draft" });
  await makeAsset(fx, docA, { versionId: a11, bytes: "%PDF A2 DRAFT", rootAssetId: a1, assetVersion: 2 });
  const docB = await makeDoc(fx, { title: "Draft only" });
  const b01 = await makeVersion(fx, docB, { major: 0, minor: 1, status: "draft" });
  const docC = await makeDoc(fx, { title: "Admin only", stage: fx.stageReview });
  const c10 = await makeVersion(fx, docC, { major: 1, minor: 0, status: "steady_state" });
  const root = await createBinder(fx.tdb, { name: "Package", parentBinderId: null, createdBy: fx.admin });
  const sec = await createBinder(fx.tdb, { name: "Section", parentBinderId: root.id, createdBy: fx.admin });
  const roles = await getUserRoleIds(fx.tdb, fx.admin);
  for (const [b, d] of [[root.id, docA], [sec.id, docB], [sec.id, docC]] as const) {
    await addDocumentToBinder(fx.tdb, { binderId: b, documentId: d, addedBy: fx.admin, userRoleIds: roles });
  }
  return { docA, a10, a11, a1, docB, b01, docC, c10, root, sec };
}

async function setPassword(userId: number) {
  await appDb.run("UPDATE users SET password_hash = ? WHERE id = ?", [bcrypt.hashSync(PASSWORD, 4), userId]);
}

async function zipNames(result: { zipPath: string; cleanup: () => void }): Promise<{ names: string[]; bodies: string[]; summary: string; metadata: string }> {
  const buf = fs.readFileSync(result.zipPath);
  result.cleanup();
  const files = (await extractArchive(buf)).files;
  const names = Array.from(new Set(buf.toString("latin1").match(/[\w .()\-/]+\.(pdf|csv)/g) ?? []));
  return {
    names,
    bodies: [...files.entries()].filter(([k]) => k.endsWith(".pdf")).map(([, v]) => v.toString("latin1")),
    summary: files.get("export-summary.csv")?.toString("utf8") ?? "",
    metadata: files.get("metadata.csv")?.toString("utf8") ?? "",
  };
}

describe("version binding — approved-only", () => {
  it("binds to the latest STEADY-STATE version; documents without one stay unbound and are reported", async () => {
    await withBinderFixture(async (fx) => {
      const t = await fixtureDocs(fx);
      const r = await setBinding(fx.tdb, appDb, actorOf(fx), {
        binderId: t.root.id, scope: "tree", mode: "latest_steady_state", overwrite: false, visibility: await visFor(fx, fx.admin),
      });
      const byDoc = new Map(r.changed.map((c) => [c.document_id, c]));
      assert.equal(byDoc.get(t.docA)!.to_version_id, t.a10, "the approved 1.0, not the newer 1.1 draft");
      assert.equal(byDoc.get(t.docA)!.to_label, "1.0");
      assert.equal(byDoc.get(t.docC)!.to_version_id, t.c10);
      assert.deepEqual(r.no_steady_state.map((x) => x.document_id), [t.docB]);
      const rowB = await fx.tdb.get<{ bound_version_id: number | null }>(
        "SELECT bound_version_id FROM document_binder_members WHERE document_id = ?", [t.docB]);
      assert.equal(rowB!.bound_version_id, null);
    });
  });

  it("refuses to bind a draft version, and a specific version outside document scope", async () => {
    await withBinderFixture(async (fx) => {
      const t = await fixtureDocs(fx);
      const vis = await visFor(fx, fx.admin);
      await assert.rejects(
        () => setBinding(fx.tdb, appDb, actorOf(fx), { binderId: t.root.id, scope: "document", documentId: t.docA, mode: "specific", versionId: t.a11, overwrite: true, visibility: vis }),
        (e: unknown) => e instanceof BinderValidationError && e.code === "version_not_steady_state",
      );
      await assert.rejects(
        () => setBinding(fx.tdb, appDb, actorOf(fx), { binderId: t.root.id, scope: "section", documentId: t.docA, mode: "specific", versionId: t.a10, overwrite: true, visibility: vis }),
        (e: unknown) => e instanceof BinderValidationError && e.code === "specific_version_needs_document",
      );
      as(fx.admin);
      const http = await api("POST", `/api/document-binders/${t.sec.id}/binding`, { scope: "document", document_id: t.docB, mode: "specific", version_id: t.b01, overwrite: true });
      assert.equal(http.status, 400);
      assert.equal(http.body.error, "version_not_steady_state");
      const ok = await api("POST", `/api/document-binders/${t.root.id}/binding`, { scope: "document", document_id: t.docA, mode: "specific", version_id: t.a10 });
      assert.equal(ok.status, 200);
      assert.equal(ok.body.changed[0].to_label, "1.0");
    });
  });

  it("overwrite semantics: existing bindings are kept unless overwrite is on; unbind clears", async () => {
    await withBinderFixture(async (fx) => {
      const t = await fixtureDocs(fx);
      const vis = await visFor(fx, fx.admin);
      // An older steady-state version for docC, bound specifically.
      const c09 = await makeVersion(fx, t.docC, { major: 0, minor: 9, status: "steady_state", setCurrent: false });
      await setBinding(fx.tdb, appDb, actorOf(fx), { binderId: t.sec.id, scope: "document", documentId: t.docC, mode: "specific", versionId: c09, overwrite: false, visibility: vis });
      const keep = await setBinding(fx.tdb, appDb, actorOf(fx), { binderId: t.sec.id, scope: "section", mode: "latest_steady_state", overwrite: false, visibility: vis });
      assert.equal(keep.kept_existing, 1);
      const bound = async () => (await fx.tdb.get<{ bound_version_id: number }>(
        "SELECT bound_version_id FROM document_binder_members WHERE document_id = ?", [t.docC]))!.bound_version_id;
      assert.equal(await bound(), c09);
      // c09 was inserted after c10, so it is the "latest" by version_number — use a fresh one.
      const over = await setBinding(fx.tdb, appDb, actorOf(fx), { binderId: t.sec.id, scope: "document", documentId: t.docC, mode: "specific", versionId: t.c10, overwrite: true, visibility: vis });
      assert.equal(over.changed.length, 1);
      assert.equal(await bound(), t.c10);
      const un = await setBinding(fx.tdb, appDb, actorOf(fx), { binderId: t.sec.id, scope: "section", mode: "unbind", overwrite: false, visibility: vis });
      assert.equal(un.changed.length, 1);
      assert.equal(await bound(), null);
    });
  });

  it("the outline carries the bound version label (bound/unbound filter data) and a user binds only what they can read", async () => {
    await withBinderFixture(async (fx) => {
      const testStart = new Date().toISOString();
      const t = await fixtureDocs(fx);
      // SPOC can read docA? It is at Approved (no owner role) and created by admin → no. docB (Draft) → yes.
      const spocResult = await setBinding(fx.tdb, appDb, { ...actorOf(fx), actorId: fx.spoc }, {
        binderId: t.root.id, scope: "tree", mode: "latest_steady_state", overwrite: true, visibility: await visFor(fx, fx.spoc),
      });
      assert.equal(spocResult.changed.length, 0, "nothing the SPOC can read has an approved version");
      assert.deepEqual(spocResult.no_steady_state.map((x) => x.document_id), [t.docB]);
      as(fx.admin);
      await api("POST", `/api/document-binders/${t.root.id}/binding`, { scope: "tree", mode: "latest_steady_state" });
      const o = await api("GET", `/api/document-binders/${t.root.id}/outline`);
      const all = o.body.sections.flatMap((s: { members: Array<{ document_id: number; bound_version_id: number | null; bound_major: number | null; bound_minor: number | null }> }) => s.members);
      const a = all.find((m: { document_id: number }) => m.document_id === t.docA);
      assert.deepEqual([a.bound_version_id, a.bound_major, a.bound_minor], [t.a10, 1, 0]);
      assert.equal(all.find((m: { document_id: number }) => m.document_id === t.docB).bound_version_id, null);
      // Audit on the document itself.
      const trail = await appDb.all<{ action: string }>(
        "SELECT action FROM system_audit_log WHERE tenant_id = ? AND target_type = 'document' AND target_id = ? AND created_at >= ?",
        [TENANT_ID, t.docA, testStart]);
      assert.ok(trail.some((r) => r.action === "document.binder.bind_version"));
    });
  });
});

describe("binding-aware export", () => {
  it("a bound member exports the bound version's file — still watermarked-only for an approved file", async () => {
    await withBinderFixture(async (fx) => {
      const t = await fixtureDocs(fx);
      assert.deepEqual((await filesAsOfVersion(fx.tdb, t.docA, t.a10)).map((a) => a.id), [t.a1]);
      await setBinding(fx.tdb, appDb, actorOf(fx), { binderId: t.root.id, scope: "document", documentId: t.docA, mode: "specific", versionId: t.a10, overwrite: true, visibility: await visFor(fx, fx.admin) });
      const bound = await zipNames(await buildDocumentZip(appDb, TENANT_ID, [t.docA], {
        artifacts: { viewable: true, source: true, metadataCsv: true }, binderId: t.root.id, requestedBy: fx.admin,
      }));
      assert.ok(bound.bodies.includes("%PDF A1 WM"), bound.names.join(","));
      assert.ok(!bound.bodies.some((b) => b.includes("CLEAN")), "approved file ships watermarked only, even as source");
      assert.ok(!bound.bodies.some((b) => b.includes("A2 DRAFT")), "the newer draft file is not exported for a bound member");
      assert.ok(bound.names.some((n) => n.includes("_v1.0")), bound.names.join(","));
      assert.match(bound.metadata, /1\.0 \(bound\)/);

      // Unbound: the latest file (the 1.1 draft upload), as a normal export.
      await setBinding(fx.tdb, appDb, actorOf(fx), { binderId: t.root.id, scope: "tree", mode: "unbind", overwrite: false, visibility: await visFor(fx, fx.admin) });
      const unbound = await zipNames(await buildDocumentZip(appDb, TENANT_ID, [t.docA], {
        artifacts: { viewable: true }, binderId: t.root.id, requestedBy: fx.admin,
      }));
      assert.ok(unbound.bodies.includes("%PDF A2 DRAFT"));

      // all_major: every approved version's files; all_major_minor: every file version.
      const majors = await zipNames(await buildDocumentZip(appDb, TENANT_ID, [t.docA], {
        artifacts: { viewable: true }, binderId: t.root.id, binderVersions: "all_major", requestedBy: fx.admin,
      }));
      assert.deepEqual(majors.bodies, ["%PDF A1 WM"]);
      const every = await zipNames(await buildDocumentZip(appDb, TENANT_ID, [t.docA], {
        artifacts: { viewable: true }, binderId: t.root.id, binderVersions: "all_major_minor", requestedBy: fx.admin,
      }));
      assert.deepEqual(every.bodies.sort(), ["%PDF A1 WM", "%PDF A2 DRAFT"].sort());
    });
  });

  it("an expired document is skipped even when bound; a bound version without a resolvable file is reported, not substituted", async () => {
    await withBinderFixture(async (fx) => {
      const t = await fixtureDocs(fx);
      const vis = await visFor(fx, fx.admin);
      await setBinding(fx.tdb, appDb, actorOf(fx), { binderId: t.root.id, scope: "tree", mode: "latest_steady_state", overwrite: true, visibility: vis });
      await fx.tdb.run("UPDATE documents SET expires_at = '2020-01-01' WHERE id = ?", [t.docA]);
      const expired = await buildDocumentZip(appDb, TENANT_ID, [t.docA, t.docC], {
        artifacts: { viewable: true }, binderId: t.root.id, requestedBy: fx.admin,
      });
      assert.ok(expired.skipped.some((x) => x.document_id === t.docA && x.reason === "document_expired"));
      // docC's 1.0 has no file linked to it.
      assert.ok(expired.skipped.some((x) => x.document_id === t.docC && x.reason === "bound_version_file_unavailable"));
      expired.cleanup();
    });
  });
});

describe("binder lock / unlock", () => {
  it("refuses to lock while members are unbound, naming only readable documents", async () => {
    await withBinderFixture(async (fx) => {
      const t = await fixtureDocs(fx);
      await setPassword(fx.spoc);
      as(fx.spoc);
      // Locking is a MANAGE action: refused (before the password check) until
      // the SPOC's role holds binders.manage.
      const refused = await api("POST", `/api/document-binders/${t.root.id}/lock`, { password: PASSWORD, reason: "Submit" });
      assert.equal(refused.status, 403);
      assert.equal(refused.body.error, "binder_forbidden");
      await fx.tdb.run("INSERT INTO role_permissions (role_id, permission_key) VALUES (?, 'binders.manage')", [fx.roleSpoc]);
      const r = await api("POST", `/api/document-binders/${t.root.id}/lock`, { password: PASSWORD, reason: "Submit" });
      assert.equal(r.status, 409);
      assert.equal(r.body.error, "unbound_members");
      const named = r.body.details.documents.map((d: { document_id: number }) => d.document_id);
      assert.deepEqual(named, [t.docB], "only the draft-only doc the SPOC can read is named");
      assert.equal(r.body.details.hidden_unbound, 2, "the others are counted, not named");
    });
  });

  it("requires the right password and a reason; locks, snapshots, and freezes the binder", async () => {
    await withBinderFixture(async (fx) => {
      const testStart = new Date().toISOString();
      const t = await fixtureDocs(fx);
      await setPassword(fx.admin);
      as(fx.admin);
      // Make every member bindable: give docB an approved version.
      await makeVersion(fx, t.docB, { major: 1, minor: 0, status: "steady_state" });
      await api("POST", `/api/document-binders/${t.root.id}/binding`, { scope: "tree", mode: "latest_steady_state", overwrite: true });

      assert.equal((await api("POST", `/api/document-binders/${t.root.id}/lock`, { password: "wrong", reason: "Submit" })).status, 401);
      assert.equal((await api("POST", `/api/document-binders/${t.root.id}/lock`, { password: PASSWORD, reason: "  " })).status, 400);
      assert.equal((await api("GET", `/api/document-binders/${t.root.id}`)).body.lock.locked_at, null, "a failed lock changes nothing");

      const locked = await api("POST", `/api/document-binders/${t.root.id}/lock`, { password: PASSWORD, reason: "FDA submission package" });
      assert.equal(locked.status, 201);
      assert.equal(locked.body.version.version_number, 1);

      // Frozen: every mutation inside the tree answers 409 binder_locked.
      const d = await makeDoc(fx);
      const attempts: Array<[string, string, unknown?]> = [
        ["POST", `/api/document-binders/${t.sec.id}/documents`, { document_id: d }],
        ["DELETE", `/api/document-binders/${t.sec.id}/documents/${t.docB}`],
        ["POST", `/api/document-binders/${t.sec.id}/documents/${t.docB}/move`, { to_binder_id: t.root.id }],
        ["PATCH", `/api/document-binders/${t.sec.id}/documents/order`, { document_ids: [t.docC, t.docB] }],
        ["POST", `/api/document-binders/${t.sec.id}/binding`, { scope: "section", mode: "unbind" }],
        ["PATCH", `/api/document-binders/${t.sec.id}`, { name: "Renamed" }],
        ["PATCH", `/api/document-binders/${t.root.id}`, { section_number: "9" }],
        ["POST", "/api/document-binders", { name: "New", parent_binder_id: t.sec.id }],
        ["PATCH", "/api/document-binders/order", { parent_binder_id: t.root.id, binder_ids: [t.sec.id] }],
        ["DELETE", `/api/document-binders/${t.sec.id}`],
      ];
      for (const [m, p, b] of attempts) {
        const res = await api(m, p, b);
        assert.equal(res.status, 409, `${m} ${p} → ${res.status}`);
        assert.equal(res.body.error, "binder_locked", `${m} ${p}`);
      }
      // Unlocking a SECTION of a locked binder is refused — unlock the binder.
      assert.equal((await api("POST", `/api/document-binders/${t.sec.id}/unlock`, { password: PASSWORD, reason: "x" })).body.error, "locked_by_ancestor");

      // Snapshot: history lists it; the admin sees all three members.
      const versions = await api("GET", `/api/document-binders/${t.root.id}/versions`);
      assert.equal(versions.body.versions.length, 1);
      assert.equal(versions.body.versions[0].reason, "FDA submission package");
      assert.equal(versions.body.versions[0].member_count, 3);
      const snap = await api("GET", `/api/document-binders/${t.root.id}/versions/${versions.body.versions[0].id}`);
      assert.equal(snap.body.snapshot.members.length, 3);
      assert.ok(snap.body.snapshot.members.every((m: { version_label: string | null }) => m.version_label !== null));
      // The SPOC sees only what they can read today.
      as(fx.spoc);
      const snapSpoc = await api("GET", `/api/document-binders/${t.root.id}/versions/${versions.body.versions[0].id}`);
      assert.equal(snapSpoc.body.snapshot.members.length, 1);
      assert.equal(snapSpoc.body.hidden_members, 2);

      // Create Draft (unlock): password + reason, counter advances, snapshot untouched.
      as(fx.admin);
      assert.equal((await api("POST", `/api/document-binders/${t.root.id}/unlock`, { password: "wrong", reason: "Edit" })).status, 401);
      const un = await api("POST", `/api/document-binders/${t.root.id}/unlock`, { password: PASSWORD, reason: "Reviewer comments" });
      assert.equal(un.status, 200);
      assert.equal(un.body.lock_version, 2);
      const snapAfter = await api("GET", `/api/document-binders/${t.root.id}/versions/${versions.body.versions[0].id}`);
      assert.deepEqual(snapAfter.body.snapshot, snap.body.snapshot, "unlocking never modifies a snapshot");
      assert.equal((await api("POST", `/api/document-binders/${t.sec.id}/documents`, { document_id: d })).status, 201, "editable again");
      // A binder with recorded versions cannot be deleted.
      // system_audit_log is append-only and outlives the per-test truncate, so
      // only rows written during this test count.
      const audit = await appDb.all<{ action: string; reason: string | null }>(
        `SELECT action, reason FROM system_audit_log
          WHERE tenant_id = ? AND target_type = 'document_binders' AND target_id = ?
            AND action IN ('document.binder.lock','document.binder.unlock') AND created_at >= ?`,
        [TENANT_ID, t.root.id, testStart]);
      assert.deepEqual(audit.map((a) => `${a.action}:${a.reason}`).sort(),
        ["document.binder.lock:FDA submission package", "document.binder.unlock:Reviewer comments"]);
    });
  });

  it("binder_versions is append-only: UPDATE and DELETE are rejected by the trigger", async () => {
    await withBinderFixture(async (fx) => {
      const b = await createBinder(fx.tdb, { name: "Empty pack", parentBinderId: null, createdBy: fx.admin });
      // An empty binder is still a draft (migration 113); only an active one is locked.
      await fx.tdb.run("UPDATE document_binders SET lifecycle_status = ? WHERE id = ?", ["active", b.id]);
      await setPassword(fx.admin);
      as(fx.admin);
      assert.equal((await api("POST", `/api/document-binders/${b.id}/lock`, { password: PASSWORD, reason: "Empty but frozen" })).status, 201);
      const v = (await fx.tdb.get<{ id: number }>("SELECT id FROM binder_versions WHERE binder_id = ?", [b.id]))!;
      await assert.rejects(() => fx.tdb.run("UPDATE binder_versions SET reason = 'tampered' WHERE id = ?", [v.id]), /append-only/);
      await assert.rejects(() => fx.tdb.run("DELETE FROM binder_versions WHERE id = ?", [v.id]), /append-only/);
      await api("POST", `/api/document-binders/${b.id}/unlock`, { password: PASSWORD, reason: "Reopen" });
      const del = await api("DELETE", `/api/document-binders/${b.id}`);
      assert.equal(del.status, 409);
      assert.equal(del.body.error, "binder_has_versions");
    });
  });

  it("tenant isolation: another tenant cannot lock, unlock, bind or read versions", async () => {
    await withBinderFixture(async (fx) => {
      const t = await fixtureDocs(fx);
      as(fx.other, OTHER_TENANT_ID);
      assert.equal((await api("POST", `/api/document-binders/${t.root.id}/lock`, { password: PASSWORD, reason: "x" })).status, 404);
      assert.equal((await api("POST", `/api/document-binders/${t.root.id}/unlock`, { password: PASSWORD, reason: "x" })).status, 404);
      assert.equal((await api("POST", `/api/document-binders/${t.root.id}/binding`, { scope: "tree", mode: "unbind" })).status, 404);
      assert.equal((await api("GET", `/api/document-binders/${t.root.id}/versions`)).status, 404);
      const rows = await fx.otherTdb.all("SELECT id FROM binder_versions");
      assert.equal(rows.length, 0);
    });
  });
});
