import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import {
  TENANT_ID, OTHER_TENANT_ID, appDb, api, as, makeDoc, startHarness, stopHarness, withBinderFixture,
  type BinderFixture,
} from "./helpers/binderFixture.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import documentBindersRouter from "../src/routes/document-binders.js";
import documentsBulkRouter from "../src/routes/documents-bulk.js";
import documentsRouter from "../src/routes/documents.js";
import { getUserRoleIds } from "../src/services/document.js";
import { resolveVisibility } from "../src/services/documentVisibility.js";
import { searchDocumentIds } from "../src/services/documentSearch.js";
import { resolveSelection } from "../src/services/bulkSelection.js";
import { listDocumentAuditTrail } from "../src/services/documentAuditTrail.js";
import {
  BinderValidationError,
  addDocumentToBinder,
  ancestorChain,
  binderDocumentCounts,
  binderSubtreeIds,
  createBinder,
  getBinderOutline,
  listBinderContents,
  reorderBinders,
  reorderMembers,
} from "../src/services/documentBinder.js";

// ---------------------------------------------------------------------------
// Group 1 — recursive membership, sections with ordering, the binder page.
//
// The recursion fix is the load-bearing change: a parent binder must show the
// documents filed in its sections everywhere a "binder selection" is used —
// the Library filter, per-binder counts, export selection (resolve-selection)
// and cart / bulk select-all (also resolve-selection) — and a user must still
// never see or count a document they cannot read.
// ---------------------------------------------------------------------------

before(async () => {
  await startHarness([
    ["/api/document-binders", documentBindersRouter],
    ["/api/documents", documentsBulkRouter],
    ["/api/documents", documentsRouter],
  ]);
});
after(async () => { await stopHarness(); });

async function visFor(fx: BinderFixture, userId: number) {
  return resolveVisibility(fx.tdb, userId, await getUserRoleIds(fx.tdb, userId));
}

/** root ─ child ─ grandchild, one document filed at each level. */
async function tree(fx: BinderFixture) {
  const root = await createBinder(fx.tdb, { name: "Launch", parentBinderId: null, createdBy: fx.admin });
  const child = await createBinder(fx.tdb, { name: "Print", parentBinderId: root.id, createdBy: fx.admin, sectionNumber: "1" });
  const grand = await createBinder(fx.tdb, { name: "Leaflets", parentBinderId: child.id, createdBy: fx.admin, sectionNumber: "1.1" });
  const roles = await getUserRoleIds(fx.tdb, fx.admin);
  const dRoot = await makeDoc(fx, { title: "Root doc" });
  const dChild = await makeDoc(fx, { title: "Child doc" });
  const dGrand = await makeDoc(fx, { title: "Grand doc" });
  // Visible to the admin only (Review stage, not created by the SPOC).
  const dHidden = await makeDoc(fx, { stage: fx.stageReview, title: "Hidden doc" });
  for (const [b, d] of [[root.id, dRoot], [child.id, dChild], [grand.id, dGrand], [grand.id, dHidden]] as const) {
    await addDocumentToBinder(fx.tdb, { binderId: b, documentId: d, addedBy: fx.admin, userRoleIds: roles });
  }
  return { root, child, grand, dRoot, dChild, dGrand, dHidden };
}

describe("binders — recursive membership (the direct-only bug)", () => {
  it("binderSubtreeIds runs through the tenant rewriter and returns the whole subtree", async () => {
    await withBinderFixture(async (fx) => {
      const t = await tree(fx);
      assert.deepEqual((await binderSubtreeIds(fx.tdb, t.root.id)).sort((a, b) => a - b), [t.root.id, t.child.id, t.grand.id].sort((a, b) => a - b));
      assert.deepEqual(await binderSubtreeIds(fx.tdb, t.grand.id), [t.grand.id]);
      // The other tenant's wrapper sees nothing at all for the same id.
      assert.deepEqual(await binderSubtreeIds(getTenantDb(appDb, OTHER_TENANT_ID), t.root.id), []);
    });
  });

  it("terminates on a cycle written straight into the table (bounded recursion)", async () => {
    await withBinderFixture(async (fx) => {
      const t = await tree(fx);
      // Impossible through the service; forced here to prove termination.
      await fx.tdb.run("UPDATE document_binders SET parent_binder_id = ? WHERE id = ?", [t.grand.id, t.root.id]);
      const ids = await binderSubtreeIds(fx.tdb, t.root.id);
      assert.deepEqual(ids.sort((a, b) => a - b), [t.root.id, t.child.id, t.grand.id].sort((a, b) => a - b));
      assert.ok((await ancestorChain(fx.tdb, t.root.id)).length <= 12);
      const counts = await binderDocumentCounts(fx.tdb, await visFor(fx, fx.admin));
      assert.equal(counts.get(t.root.id)?.recursive, 4);
      const outline = await getBinderOutline(fx.tdb, t.root.id, await visFor(fx, fx.admin));
      assert.equal(outline.sections.length, 3, "each section appears once despite the cycle");
    });
  });

  it("the Library list filter includes sub-binder documents; include_descendants=false narrows to direct members", async () => {
    await withBinderFixture(async (fx) => {
      const t = await tree(fx);
      as(fx.admin);
      const all = await api("GET", `/api/documents?page=1&per_page=25&binder_id=${t.root.id}`);
      assert.equal(all.status, 200);
      assert.deepEqual(all.body.documents.map((d: { id: number }) => d.id).sort(), [t.dRoot, t.dChild, t.dGrand, t.dHidden].sort());
      assert.equal(all.body.total, 4);
      const direct = await api("GET", `/api/documents?page=1&per_page=25&binder_id=${t.root.id}&include_descendants=false`);
      assert.deepEqual(direct.body.documents.map((d: { id: number }) => d.id), [t.dRoot]);
      // Filtered requests (no explicit paging) use the same scope — and are
      // paged too: the unpaged bare-array response is gone (beta blocker B3).
      const filtered = await api("GET", `/api/documents?binder_id=${t.child.id}&doc_content_type=promotional`);
      assert.deepEqual(filtered.body.documents.map((d: { id: number }) => d.id).sort(), [t.dChild, t.dGrand, t.dHidden].sort());
      assert.equal(filtered.body.total, 3);
      // The SPOC never sees the hidden document, recursive or not.
      as(fx.spoc);
      const spoc = await api("GET", `/api/documents?page=1&per_page=25&binder_id=${t.root.id}`);
      assert.deepEqual(spoc.body.documents.map((d: { id: number }) => d.id).sort(), [t.dRoot, t.dChild, t.dGrand].sort());
      assert.equal(spoc.body.total, 3);
    });
  });

  it("full-text search within a binder is recursive too", async () => {
    await withBinderFixture(async (fx) => {
      const t = await tree(fx);
      const vis = await visFor(fx, fx.admin);
      const rec = await searchDocumentIds(appDb, TENANT_ID, vis, { binderId: t.root.id }, 100);
      assert.equal(rec.total, 4);
      const direct = await searchDocumentIds(appDb, TENANT_ID, vis, { binderId: t.root.id, includeDescendants: false }, 100);
      assert.deepEqual(direct.ids, [t.dRoot]);
      as(fx.admin);
      const http = await api("GET", `/api/documents?q=doc&binder_id=${t.child.id}`);
      assert.equal(http.status, 200);
      assert.deepEqual(http.body.documents.map((d: { id: number }) => d.id).sort(), [t.dChild, t.dGrand, t.dHidden].sort());
    });
  });

  it("export selection and cart / bulk select-all (resolve-selection) are recursive and visibility-filtered", async () => {
    await withBinderFixture(async (fx) => {
      const t = await tree(fx);
      const admin = await resolveSelection(appDb, TENANT_ID, fx.admin, { mode: "filters", binderId: t.root.id });
      assert.deepEqual(admin.ids.sort(), [t.dRoot, t.dChild, t.dGrand, t.dHidden].sort());
      const spoc = await resolveSelection(appDb, TENANT_ID, fx.spoc, { mode: "filters", binderId: t.root.id });
      assert.deepEqual(spoc.ids.sort(), [t.dRoot, t.dChild, t.dGrand].sort());
      const direct = await resolveSelection(appDb, TENANT_ID, fx.admin, { mode: "filters", binderId: t.root.id, includeDescendants: false });
      assert.deepEqual(direct.ids, [t.dRoot]);
      as(fx.admin);
      const http = await api("POST", "/api/documents/bulk/resolve-selection", { mode: "filters", binder_id: t.child.id });
      assert.equal(http.body.total, 3);
    });
  });

  it("recursive counts are caller-visible and count a document filed twice once", async () => {
    await withBinderFixture(async (fx) => {
      const t = await tree(fx);
      // File dGrand into the child as well: still one document for the root.
      await addDocumentToBinder(fx.tdb, { binderId: t.child.id, documentId: t.dGrand, addedBy: fx.admin, userRoleIds: await getUserRoleIds(fx.tdb, fx.admin) });
      const adminCounts = await binderDocumentCounts(fx.tdb, await visFor(fx, fx.admin));
      assert.deepEqual(adminCounts.get(t.root.id), { direct: 1, recursive: 4 });
      assert.deepEqual(adminCounts.get(t.child.id), { direct: 2, recursive: 3 });
      const spocCounts = await binderDocumentCounts(fx.tdb, await visFor(fx, fx.spoc));
      assert.deepEqual(spocCounts.get(t.root.id), { direct: 1, recursive: 3 }, "the hidden document is never counted");
      const contents = await listBinderContents(fx.tdb, t.root.id, await visFor(fx, fx.spoc));
      assert.equal(contents.binders[0]!.document_count_recursive, 2);
      as(fx.spoc);
      const http = await api("GET", "/api/document-binders?counts=1");
      const root = http.body.binders.find((b: { id: number }) => b.id === t.root.id);
      assert.equal(root.document_count_recursive, 3);
    });
  });
});

describe("binders — sections, ordering and moves", () => {
  it("assigns positions in creation order and lists by position, then name", async () => {
    await withBinderFixture(async (fx) => {
      const root = await createBinder(fx.tdb, { name: "Root", parentBinderId: null, createdBy: fx.admin });
      const z = await createBinder(fx.tdb, { name: "Zeta", parentBinderId: root.id, createdBy: fx.admin });
      const a = await createBinder(fx.tdb, { name: "Alpha", parentBinderId: root.id, createdBy: fx.admin });
      assert.equal(z.position, 1);
      assert.equal(a.position, 2);
      const contents = await listBinderContents(fx.tdb, root.id, await visFor(fx, fx.admin));
      assert.deepEqual(contents.binders.map((b) => b.name), ["Zeta", "Alpha"]);
      await reorderBinders(fx.tdb, root.id, [a.id, z.id]);
      const after2 = await listBinderContents(fx.tdb, root.id, await visFor(fx, fx.admin));
      assert.deepEqual(after2.binders.map((b) => b.name), ["Alpha", "Zeta"]);
    });
  });

  it("refuses a reorder that is not exactly the sibling set (missing, extra, foreign-tenant ids)", async () => {
    await withBinderFixture(async (fx) => {
      const root = await createBinder(fx.tdb, { name: "Root", parentBinderId: null, createdBy: fx.admin });
      const a = await createBinder(fx.tdb, { name: "A", parentBinderId: root.id, createdBy: fx.admin });
      const b = await createBinder(fx.tdb, { name: "B", parentBinderId: root.id, createdBy: fx.admin });
      const foreign = await createBinder(fx.otherTdb, { name: "F", parentBinderId: null, createdBy: fx.other });
      for (const bad of [[a.id], [a.id, b.id, foreign.id], [a.id, a.id, b.id], "x"]) {
        await assert.rejects(() => reorderBinders(fx.tdb, root.id, bad),
          (e: unknown) => e instanceof BinderValidationError && e.code === "invalid_order");
      }
      as(fx.admin);
      const http = await api("PATCH", "/api/document-binders/order", { parent_binder_id: root.id, binder_ids: [b.id, a.id] });
      assert.equal(http.status, 200);
      // Another tenant cannot reorder this tenant's binders.
      as(fx.other, OTHER_TENANT_ID);
      const cross = await api("PATCH", "/api/document-binders/order", { parent_binder_id: root.id, binder_ids: [a.id, b.id] });
      assert.equal(cross.status, 404);
    });
  });

  it("reorders the members the caller can see without moving the ones they cannot", async () => {
    await withBinderFixture(async (fx) => {
      const t = await tree(fx);
      // grand holds [dGrand, dHidden]; add two more visible docs → [dGrand, dHidden, x, y]
      const roles = await getUserRoleIds(fx.tdb, fx.admin);
      const x = await makeDoc(fx);
      const y = await makeDoc(fx);
      for (const d of [x, y]) await addDocumentToBinder(fx.tdb, { binderId: t.grand.id, documentId: d, addedBy: fx.admin, userRoleIds: roles });
      // The SPOC sees dGrand, x, y and reverses them.
      await reorderMembers(fx.tdb, t.grand.id, [y, x, t.dGrand]);
      const rows = await fx.tdb.all<{ document_id: number }>(
        "SELECT document_id FROM document_binder_members WHERE binder_id = ? ORDER BY position", [t.grand.id]);
      assert.deepEqual(rows.map((r) => Number(r.document_id)), [y, t.dHidden, x, t.dGrand], "the hidden member kept its slot");
      await assert.rejects(() => reorderMembers(fx.tdb, t.grand.id, [t.dRoot]),
        (e: unknown) => e instanceof BinderValidationError && e.code === "invalid_order");
    });
  });

  it("moves a document between binders atomically, audited on the document, and respects canRead", async () => {
    await withBinderFixture(async (fx) => {
      const testStart = new Date().toISOString();
      const t = await tree(fx);
      as(fx.admin);
      const moved = await api("POST", `/api/document-binders/${t.child.id}/documents/${t.dChild}/move`, { to_binder_id: t.grand.id });
      assert.equal(moved.status, 200);
      assert.deepEqual(moved.body, { moved: true, already_in_target: false });
      const where = await fx.tdb.all<{ binder_id: number }>("SELECT binder_id FROM document_binder_members WHERE document_id = ?", [t.dChild]);
      assert.deepEqual(where.map((w) => Number(w.binder_id)), [t.grand.id]);
      // system_audit_log outlives the per-test truncate: only this test's rows count.
      const trail = (await listDocumentAuditTrail(fx.tdb, TENANT_ID, t.dChild)).filter((e) => e.created_at >= testStart);
      assert.ok(trail.some((e) => e.action === "document.binder.move_document"), "move shows on the document's Audit tab");
      // The SPOC cannot move a document they cannot read.
      as(fx.spoc);
      const denied = await api("POST", `/api/document-binders/${t.grand.id}/documents/${t.dHidden}/move`, { to_binder_id: t.root.id });
      assert.equal(denied.status, 403);
      // Moving into a binder that already holds it just drops the source row.
      as(fx.admin);
      await api("POST", `/api/document-binders/${t.root.id}/documents`, { document_id: t.dGrand });
      const dup = await api("POST", `/api/document-binders/${t.grand.id}/documents/${t.dGrand}/move`, { to_binder_id: t.root.id });
      assert.deepEqual(dup.body, { moved: true, already_in_target: true });
    });
  });

  it("add and remove write an audit row on the DOCUMENT (its Audit tab) as well as on the binder", async () => {
    await withBinderFixture(async (fx) => {
      const testStart = new Date().toISOString();
      const b = await createBinder(fx.tdb, { name: "Pack", parentBinderId: null, createdBy: fx.admin });
      const d1 = await makeDoc(fx);
      const d2 = await makeDoc(fx);
      as(fx.admin);
      assert.equal((await api("POST", `/api/document-binders/${b.id}/documents`, { document_ids: [d1, d2] })).status, 200);
      assert.equal((await api("DELETE", `/api/document-binders/${b.id}/documents/${d1}`)).status, 204);
      const t1 = (await listDocumentAuditTrail(fx.tdb, TENANT_ID, d1)).filter((e) => e.created_at >= testStart);
      assert.ok(t1.some((e) => e.action === "document.binder.add_document"));
      assert.ok(t1.some((e) => e.action === "document.binder.remove_document"));
      const t2 = (await listDocumentAuditTrail(fx.tdb, TENANT_ID, d2)).filter((e) => e.created_at >= testStart);
      assert.ok(t2.some((e) => e.action === "document.binder.add_document"), "bulk adds are audited per document");
      const binderRows = await appDb.all<{ action: string }>(
        "SELECT action FROM system_audit_log WHERE tenant_id = ? AND target_type = 'document_binders' AND target_id = ? AND created_at >= ?", [TENANT_ID, b.id, testStart]);
      assert.ok(binderRows.filter((r) => r.action === "document.binder.add_document").length >= 2);
    });
  });

  it("filing a document under an active legal hold stays allowed (a binder is a label)", async () => {
    await withBinderFixture(async (fx) => {
      const b = await createBinder(fx.tdb, { name: "Held pack", parentBinderId: null, createdBy: fx.admin });
      const d = await makeDoc(fx);
      const hold = Number((await fx.tdb.run(
        "INSERT INTO legal_holds (name, reason, status, placed_by) VALUES ('H', 'litigation', 'active', ?)", [fx.admin])).lastInsertRowid);
      await fx.tdb.run("INSERT INTO legal_hold_items (legal_hold_id, item_type, item_id) VALUES (?, 'document', ?)", [hold, d]);
      as(fx.admin);
      assert.equal((await api("POST", `/api/document-binders/${b.id}/documents`, { document_id: d })).status, 201);
      assert.equal((await api("DELETE", `/api/document-binders/${b.id}/documents/${d}`)).status, 204);
    });
  });
});

describe("binders — binder page endpoints", () => {
  it("detail returns breadcrumbs and the ROOT's numbering flag; settings validate context defaults and thumbnail", async () => {
    await withBinderFixture(async (fx) => {
      const t = await tree(fx);
      as(fx.admin);
      await api("PATCH", `/api/document-binders/${t.root.id}`, { show_section_numbers: false });
      const d = await api("GET", `/api/document-binders/${t.grand.id}`);
      assert.equal(d.status, 200);
      assert.deepEqual(d.body.breadcrumbs.map((c: { id: number }) => c.id), [t.root.id, t.child.id, t.grand.id]);
      assert.equal(d.body.show_section_numbers, false, "the root's flag governs the subtree");

      const ok = await api("PATCH", `/api/document-binders/${t.root.id}`, {
        brand_id: fx.brandA, molecule_id: fx.moleculeA, target_country: "in", section_number: " 2 ",
      });
      assert.equal(ok.status, 200);
      assert.equal(ok.body.binder.target_country, "IND"); // M13 — stored canonical
      assert.equal(ok.body.binder.section_number, "2");
      // A section inherits the nearest ancestor's defaults unless it sets its own.
      await api("PATCH", `/api/document-binders/${t.child.id}`, { target_country: "VN" });
      const inherited = await api("GET", `/api/document-binders/${t.grand.id}`);
      assert.deepEqual(inherited.body.effective_defaults, {
        brand_id: fx.brandA, molecule_id: fx.moleculeA, therapy_area_id: null, target_country: "VNM", // M13
      });
      const foreign = await api("PATCH", `/api/document-binders/${t.root.id}`, { brand_id: fx.otherTenantBrand });
      assert.equal(foreign.status, 400, "a brand from another tenant does not exist here");
      const badCountry = await api("PATCH", `/api/document-binders/${t.root.id}`, { target_country: "India!" });
      assert.equal(badCountry.status, 400);

      const notMember = await makeDoc(fx);
      assert.equal((await api("PATCH", `/api/document-binders/${t.root.id}`, { thumbnail_document_id: notMember })).status, 400);
      const thumb = await api("PATCH", `/api/document-binders/${t.root.id}`, { thumbnail_document_id: t.dGrand });
      assert.equal(thumb.status, 200, "any member of the subtree may be the thumbnail");
      as(fx.spoc);
      const hiddenThumb = await api("PATCH", `/api/document-binders/${t.root.id}`, { thumbnail_document_id: t.dHidden });
      assert.equal(hiddenThumb.status, 403, "cannot pick a document you cannot read");
    });
  });

  it("outline lists sections depth-first with counts; search covers names, numbers, document number and title only", async () => {
    await withBinderFixture(async (fx) => {
      const t = await tree(fx);
      as(fx.spoc);
      const o = await api("GET", `/api/document-binders/${t.root.id}/outline`);
      assert.equal(o.status, 200);
      assert.deepEqual(o.body.sections.map((s: { id: number }) => s.id), [t.root.id, t.child.id, t.grand.id]);
      const grand = o.body.sections[2];
      assert.equal(grand.direct_count, 1, "the SPOC's count excludes the hidden document");
      assert.deepEqual(grand.members.map((m: { document_id: number }) => m.document_id), [t.dGrand]);
      assert.equal(o.body.sections[0].recursive_count, 3);
      const byTitle = await api("GET", `/api/document-binders/${t.root.id}/outline?q=grand`);
      assert.deepEqual(byTitle.body.sections.map((s: { id: number }) => s.id), [t.root.id, t.child.id, t.grand.id]);
      assert.equal(byTitle.body.sections[0].members.length, 0);
      const byNumber = await api("GET", `/api/document-binders/${t.root.id}/outline?q=1.1`);
      assert.deepEqual(byNumber.body.sections.map((s: { id: number }) => s.id), [t.root.id, t.child.id, t.grand.id]);
      const hidden = await api("GET", `/api/document-binders/${t.root.id}/outline?q=hidden`);
      assert.equal(hidden.body.sections.length, 0, "search never reveals an unreadable document");
      // Paging a section.
      const page = await api("GET", `/api/document-binders/${t.grand.id}/documents?page=1&per_page=1`);
      assert.equal(page.body.total, 1);
    });
  });

  it("the multi-document viewer pages through the binder in outline order", async () => {
    await withBinderFixture(async (fx) => {
      const t = await tree(fx);
      as(fx.admin);
      const v = await api("GET", `/api/document-binders/${t.root.id}/viewer?page=1`);
      assert.equal(v.status, 200);
      assert.deepEqual(v.body.items.map((i: { document_id: number }) => i.document_id), [t.dRoot, t.dChild, t.dGrand, t.dHidden]);
      assert.equal(v.body.per_page, 25);
      const direct = await api("GET", `/api/document-binders/${t.root.id}/viewer?page=1&include_descendants=false`);
      assert.deepEqual(direct.body.items.map((i: { document_id: number }) => i.document_id), [t.dRoot]);
      as(fx.spoc);
      const spoc = await api("GET", `/api/document-binders/${t.root.id}/viewer?page=1`);
      assert.equal(spoc.body.total, 3);
    });
  });

  it("tenant isolation: another tenant's user gets 404 for every binder page endpoint", async () => {
    await withBinderFixture(async (fx) => {
      const t = await tree(fx);
      as(fx.other, OTHER_TENANT_ID);
      for (const p of [`/api/document-binders/${t.root.id}`, `/api/document-binders/${t.root.id}/outline`, `/api/document-binders/${t.root.id}/viewer`]) {
        assert.equal((await api("GET", p)).status, 404, p);
      }
      assert.equal((await api("POST", `/api/document-binders/${t.root.id}/documents/${t.dRoot}/move`, { to_binder_id: t.child.id })).status, 404);
      assert.equal((await api("PATCH", `/api/document-binders/${t.root.id}/documents/order`, { document_ids: [t.dRoot] })).status, 404);
    });
  });
});
