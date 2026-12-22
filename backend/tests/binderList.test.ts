import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import {
  api, as, makeDoc, startHarness, stopHarness, withBinderFixture,
} from "./helpers/binderFixture.js";
import documentBindersRouter from "../src/routes/document-binders.js";
import searchRouter from "../src/routes/search.js";
import { getUserRoleIds } from "../src/services/document.js";
import { addDocumentToBinder, createBinder } from "../src/services/documentBinder.js";

// ---------------------------------------------------------------------------
// Binder list page (GET /api/document-binders/list) and the binder section of
// the global search (GET /api/search). Both must be tenant-scoped and must
// only ever count documents the caller can read.
// ---------------------------------------------------------------------------

before(async () => {
  await startHarness([
    ["/api/document-binders", documentBindersRouter],
    ["/api/search", searchRouter],
  ]);
});
after(async () => { await stopHarness(); });

describe("binder list page", () => {
  it("lists top-level binders only, with direct section counts and caller-visible recursive document counts", async () => {
    await withBinderFixture(async (fx) => {
      const root = await createBinder(fx.tdb, { name: "Launch", parentBinderId: null, createdBy: fx.admin });
      const s1 = await createBinder(fx.tdb, { name: "Print", parentBinderId: root.id, createdBy: fx.admin });
      await createBinder(fx.tdb, { name: "Digital", parentBinderId: root.id, createdBy: fx.admin });
      const deep = await createBinder(fx.tdb, { name: "Leaflets", parentBinderId: s1.id, createdBy: fx.admin });
      const roles = await getUserRoleIds(fx.tdb, fx.admin);
      const open = await makeDoc(fx);
      const hidden = await makeDoc(fx, { stage: fx.stageReview });
      for (const [b, d] of [[root.id, open], [deep.id, open], [deep.id, hidden]] as const) {
        await addDocumentToBinder(fx.tdb, { binderId: b, documentId: d, addedBy: fx.admin, userRoleIds: roles });
      }
      as(fx.admin);
      const a = await api("GET", "/api/document-binders/list");
      assert.equal(a.status, 200);
      assert.deepEqual(a.body.binders.map((b: { id: number }) => b.id), [root.id], "sections are not listed on their own");
      assert.equal(a.body.binders[0].section_count, 2, "direct sections only");
      assert.equal(a.body.binders[0].document_count, 2, "distinct documents in the whole subtree");
      assert.equal(a.body.total, 1);
      assert.equal(a.body.page_size, 20);

      as(fx.spoc);
      const s = await api("GET", "/api/document-binders/list");
      assert.equal(s.body.binders[0].document_count, 1, "the Review-stage document is never counted for the SPOC");
    });
  });

  it("search matches the binder name and, recursively, descendant section names; % is literal", async () => {
    await withBinderFixture(async (fx) => {
      const a = await createBinder(fx.tdb, { name: "Glycomet launch", parentBinderId: null, createdBy: fx.admin });
      const b = await createBinder(fx.tdb, { name: "Cardace", parentBinderId: null, createdBy: fx.admin });
      const bs = await createBinder(fx.tdb, { name: "Sub", parentBinderId: b.id, createdBy: fx.admin });
      await createBinder(fx.tdb, { name: "Leave-behind 100% glossy", parentBinderId: bs.id, createdBy: fx.admin });
      as(fx.admin);
      const byName = await api("GET", "/api/document-binders/list?q=glycomet");
      assert.deepEqual(byName.body.binders.map((x: { id: number }) => x.id), [a.id]);
      const bySection = await api("GET", "/api/document-binders/list?q=LEAVE-BEHIND");
      assert.deepEqual(bySection.body.binders.map((x: { id: number }) => x.id), [b.id], "a grand-child section's name finds its top-level binder");
      const pct = await api("GET", `/api/document-binders/list?q=${encodeURIComponent("100%")}`);
      assert.deepEqual(pct.body.binders.map((x: { id: number }) => x.id), [b.id]);
      const wildcard = await api("GET", `/api/document-binders/list?q=${encodeURIComponent("%")}`);
      assert.deepEqual(wildcard.body.binders.map((x: { id: number }) => x.id), [b.id], "% matches a literal percent sign, not everything");
    });
  });

  it("filters by lock status, brand, creator and has-documents", async () => {
    await withBinderFixture(async (fx) => {
      const roles = await getUserRoleIds(fx.tdb, fx.admin);
      const locked = await createBinder(fx.tdb, { name: "Locked", parentBinderId: null, createdBy: fx.admin, defaults: { brandId: fx.brandA } });
      const mine = await createBinder(fx.tdb, { name: "Mine", parentBinderId: null, createdBy: fx.spoc, defaults: { brandId: fx.brandB } });
      const empty = await createBinder(fx.tdb, { name: "Empty", parentBinderId: null, createdBy: fx.admin });
      const d = await makeDoc(fx);
      await addDocumentToBinder(fx.tdb, { binderId: locked.id, documentId: d, addedBy: fx.admin, userRoleIds: roles });
      await addDocumentToBinder(fx.tdb, { binderId: mine.id, documentId: d, addedBy: fx.admin, userRoleIds: roles });
      await fx.tdb.run("UPDATE document_binders SET locked_at = now(), locked_by = ? WHERE id = ?", [fx.admin, locked.id]);
      as(fx.admin);
      const ids = async (qs: string) => (await api("GET", `/api/document-binders/list?${qs}`)).body.binders.map((x: { id: number }) => x.id).sort();
      assert.deepEqual(await ids("status=locked"), [locked.id]);
      assert.deepEqual(await ids("status=unlocked"), [mine.id, empty.id].sort());
      assert.deepEqual(await ids(`brand_id=${fx.brandB}`), [mine.id]);
      assert.deepEqual(await ids(`created_by=${fx.spoc}`), [mine.id]);
      assert.deepEqual(await ids("has_documents=empty"), [empty.id]);
      assert.deepEqual(await ids("has_documents=with"), [locked.id, mine.id].sort());
      const all = await api("GET", "/api/document-binders/list");
      assert.deepEqual(
        all.body.creators.map((c: { id: number }) => c.id).sort(),
        [fx.admin, fx.spoc].sort(),
        "the created-by facet lists every creator of a listed binder",
      );
    });
  });

  it("sorts by name, created date and derived last-modified, and pages by 20", async () => {
    await withBinderFixture(async (fx) => {
      const roles = await getUserRoleIds(fx.tdb, fx.admin);
      const made: number[] = [];
      for (let i = 0; i < 23; i++) {
        made.push((await createBinder(fx.tdb, { name: `B${String(i).padStart(2, "0")}`, parentBinderId: null, createdBy: fx.admin })).id);
      }
      // Oldest binder, but a document filed into one of its sections just now.
      await fx.tdb.run("UPDATE document_binders SET created_at = now() - interval '10 days' WHERE id = ?", [made[0]]);
      const sec = await createBinder(fx.tdb, { name: "S", parentBinderId: made[0]!, createdBy: fx.admin });
      await fx.tdb.run("UPDATE document_binders SET created_at = now() - interval '10 days' WHERE id = ?", [sec.id]);
      for (const id of made.slice(1)) await fx.tdb.run("UPDATE document_binders SET created_at = now() - interval '1 day' WHERE id = ?", [id]);
      const d = await makeDoc(fx);
      await addDocumentToBinder(fx.tdb, { binderId: sec.id, documentId: d, addedBy: fx.admin, userRoleIds: roles });
      as(fx.admin);
      const p1 = await api("GET", "/api/document-binders/list?sort=name_asc");
      assert.equal(p1.body.binders.length, 20);
      assert.equal(p1.body.total, 23);
      assert.equal(p1.body.binders[0].name, "B00");
      const p2 = await api("GET", "/api/document-binders/list?sort=name_asc&page=2");
      assert.deepEqual(p2.body.binders.map((b: { name: string }) => b.name), ["B20", "B21", "B22"]);
      const desc = await api("GET", "/api/document-binders/list?sort=name_desc");
      assert.equal(desc.body.binders[0].name, "B22");
      const created = await api("GET", "/api/document-binders/list?sort=created");
      assert.notEqual(created.body.binders[0].id, made[0], "the oldest binder is not first by created date");
      const modified = await api("GET", "/api/document-binders/list?sort=last_modified");
      assert.equal(modified.body.binders[0].id, made[0], "a filing inside a section makes its binder the most recently modified");
    });
  });

  it("is declared before /:id and is tenant-scoped", async () => {
    await withBinderFixture(async (fx) => {
      await createBinder(fx.otherTdb, { name: "Foreign", parentBinderId: null, createdBy: fx.other });
      const own = await createBinder(fx.tdb, { name: "Own", parentBinderId: null, createdBy: fx.admin });
      as(fx.admin);
      const r = await api("GET", "/api/document-binders/list?q=o");
      assert.equal(r.status, 200, "'list' is never parsed as a binder id");
      assert.deepEqual(r.body.binders.map((b: { id: number }) => b.id), [own.id]);
    });
  });
});

describe("global search — binders", () => {
  it("returns up to 5 name-matching binders with caller-visible counts, tenant-scoped", async () => {
    await withBinderFixture(async (fx) => {
      const roles = await getUserRoleIds(fx.tdb, fx.admin);
      const hit = await createBinder(fx.tdb, { name: "Zeta launch pack", parentBinderId: null, createdBy: fx.admin });
      for (let i = 0; i < 6; i++) await createBinder(fx.tdb, { name: `Zeta extra ${i}`, parentBinderId: null, createdBy: fx.admin });
      // New top-level binders are drafts (creator-only, migration 113): make them
      // active so the non-creator below sees them.
      await fx.tdb.run("UPDATE document_binders SET lifecycle_status = ? WHERE lifecycle_status = ?", ["active", "draft"]);
      await createBinder(fx.otherTdb, { name: "Zeta foreign", parentBinderId: null, createdBy: fx.other });
      const open = await makeDoc(fx);
      const hidden = await makeDoc(fx, { stage: fx.stageReview });
      for (const d of [open, hidden]) await addDocumentToBinder(fx.tdb, { binderId: hit.id, documentId: d, addedBy: fx.admin, userRoleIds: roles });
      as(fx.spoc);
      const r = await api("GET", "/api/search?q=zeta");
      assert.equal(r.status, 200);
      assert.equal(r.body.binders.length, 5, "capped at 5");
      assert.ok(!r.body.binders.some((b: { name: string }) => b.name === "Zeta foreign"), "never another tenant's binder");
      const narrow = await api("GET", "/api/search?q=launch%20pack");
      assert.deepEqual(narrow.body.binders.map((b: { id: number; document_count: number }) => [b.id, b.document_count]), [[hit.id, 1]]);
      const short = await api("GET", "/api/search?q=z");
      assert.deepEqual(short.body.binders, []);
    });
  });
});
