import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import {
  appDb, api, as, makeDoc, startHarness, stopHarness, withBinderFixture, TENANT_ID,
  type BinderFixture,
} from "./helpers/binderFixture.js";
import documentsBulkRouter from "../src/routes/documents-bulk.js";
import documentsRouter from "../src/routes/documents.js";
import { getUserRoleIds } from "../src/services/document.js";
import { resolveVisibility } from "../src/services/documentVisibility.js";
import {
  archivedMode,
  computeSidebarFacets,
  listDocumentPage,
  parseDocumentListFilters,
  searchDocumentIds,
} from "../src/services/documentSearch.js";
import { resolveSelection } from "../src/services/bulkSelection.js";

// ---------------------------------------------------------------------------
// Tracker M9 — archived (is_disabled) documents are out of the default
// Documents list, search, facet counts and "select all matching"; the
// `archived` filter (exclude | include | only) brings them back explicitly.
// Inside a binder the default is `include`: a document someone filed there
// stays listed (the UI badges it).
// ---------------------------------------------------------------------------

before(async () => {
  await startHarness([
    ["/api/documents", documentsBulkRouter],
    ["/api/documents", documentsRouter],
  ]);
});
after(async () => { await stopHarness(); });

interface Docs { live1: number; live2: number; arch1: number; arch2: number }

/** Two live and two archived documents, all titled "Glycomet …". */
async function docs(fx: BinderFixture): Promise<Docs> {
  const live1 = await makeDoc(fx, { title: "Glycomet leaflet", brandId: fx.brandA });
  const live2 = await makeDoc(fx, { title: "Glycomet visual aid", brandId: fx.brandB });
  const arch1 = await makeDoc(fx, { title: "Glycomet old leaflet", brandId: fx.brandA, disabled: true });
  const arch2 = await makeDoc(fx, { title: "Glycomet old poster", brandId: fx.brandA, disabled: true });
  return { live1, live2, arch1, arch2 };
}

const sorted = (xs: number[]) => [...xs].sort((a, b) => a - b);
const idsOf = (body: { documents: Array<{ id: number }> }) => sorted(body.documents.map((d) => d.id));

describe("M9 — archived documents are hidden from the default Documents list", () => {
  it("default list excludes archived; include / only bring them back; totals agree", async () => {
    await withBinderFixture(async (fx) => {
      const d = await docs(fx);
      as(fx.admin);
      const def = await api("GET", "/api/documents?per_page=200");
      assert.equal(def.status, 200);
      assert.deepEqual(idsOf(def.body), sorted([d.live1, d.live2]));
      assert.equal(def.body.total, 2);

      const inc = await api("GET", "/api/documents?per_page=200&archived=include");
      assert.deepEqual(idsOf(inc.body), sorted([d.live1, d.live2, d.arch1, d.arch2]));
      assert.equal(inc.body.total, 4);
      // The row carries the flag the UI badges.
      const flags = Object.fromEntries(inc.body.documents.map((r: { id: number; is_disabled: number }) => [r.id, r.is_disabled]));
      assert.equal(flags[d.arch1], 1);
      assert.equal(flags[d.live1], 0);

      const only = await api("GET", "/api/documents?per_page=200&archived=only");
      assert.deepEqual(idsOf(only.body), sorted([d.arch1, d.arch2]));
      assert.equal(only.body.total, 2);

      const exc = await api("GET", "/api/documents?per_page=200&archived=exclude");
      assert.deepEqual(idsOf(exc.body), idsOf(def.body));

      // The binder list's spelling is accepted too.
      const legacy = await api("GET", "/api/documents?per_page=200&include_archived=1");
      assert.equal(legacy.body.total, 4);

      // Paging counts over the same default set.
      const p1 = await api("GET", "/api/documents?per_page=1&page=1");
      assert.equal(p1.body.total, 2);
      assert.equal(p1.body.documents.length, 1);
    });
  });

  it("parses the archived parameter strictly", () => {
    assert.equal(parseDocumentListFilters({}).archived, undefined);
    assert.equal(parseDocumentListFilters({ archived: "only" }).archived, "only");
    assert.equal(parseDocumentListFilters({ archived: ["include"] }).archived, "include");
    assert.equal(parseDocumentListFilters({ archived: "yes please" }).archived, undefined);
    assert.equal(parseDocumentListFilters({ include_archived: "true" }).archived, "include");
    assert.equal(archivedMode({}), "exclude");
    assert.equal(archivedMode({ binderId: 7 }), "include");
    assert.equal(archivedMode({ binderId: 7, archived: "exclude" }), "exclude");
  });

  it("search excludes archived by default, and its facets count the same set", async () => {
    await withBinderFixture(async (fx) => {
      const d = await docs(fx);
      as(fx.admin);
      const res = await api("GET", "/api/documents?q=Glycomet&per_page=200");
      assert.equal(res.status, 200);
      assert.deepEqual(idsOf(res.body), sorted([d.live1, d.live2]));
      assert.equal(res.body.total, 2);
      const brandCount = (b: Array<{ value: string; count: number }>, id: number) =>
        b.find((x) => x.value === String(id))?.count ?? 0;
      assert.equal(brandCount(res.body.facets.brand, fx.brandA), 1, "archived brand-A documents are not counted");

      const inc = await api("GET", "/api/documents?q=Glycomet&per_page=200&archived=include");
      assert.equal(inc.body.total, 4);
      assert.equal(brandCount(inc.body.facets.brand, fx.brandA), 3);
    });
  });

  it("filter-panel facet counts follow the archived scope", async () => {
    await withBinderFixture(async (fx) => {
      await docs(fx);
      const vis = await resolveVisibility(fx.tdb, fx.admin, await getUserRoleIds(fx.tdb, fx.admin));
      const draft = (f: Awaited<ReturnType<typeof computeSidebarFacets>>) =>
        f.stage.find((b) => b.value === String(fx.stageDraft))?.count ?? 0;
      assert.equal(draft(await computeSidebarFacets(appDb, TENANT_ID, vis, {})), 2);
      assert.equal(draft(await computeSidebarFacets(appDb, TENANT_ID, vis, { archived: "include" })), 4);
      assert.equal(draft(await computeSidebarFacets(appDb, TENANT_ID, vis, { archived: "only" })), 2);

      as(fx.admin);
      const http = await api("GET", "/api/documents/filter-facets?archived=only");
      assert.equal(http.status, 200);
      assert.equal(http.body.facets.stage.find((b: { value: string }) => b.value === String(fx.stageDraft))?.count, 2);
      // Facet total matches the list total for the same filter set.
      const listed = await listDocumentPage(appDb, TENANT_ID, vis, { archived: "only" });
      assert.equal(listed.total, 2);
    });
  });

  it("select all matching follows the same default", async () => {
    await withBinderFixture(async (fx) => {
      const d = await docs(fx);
      as(fx.admin);
      const def = await api("POST", "/api/documents/bulk/resolve-selection", { mode: "filters" });
      assert.equal(def.status, 200);
      assert.deepEqual(sorted(def.body.ids), sorted([d.live1, d.live2]));
      assert.equal(def.body.total, 2);
      const inc = await api("POST", "/api/documents/bulk/resolve-selection", { mode: "filters", archived: ["include"] });
      assert.equal(inc.body.total, 4);
      const only = await resolveSelection(appDb, TENANT_ID, fx.admin, { mode: "filters", archived: "only" });
      assert.deepEqual(sorted(only.ids), sorted([d.arch1, d.arch2]));
      // An explicit id list is the user's own pick: an archived id stays in it.
      const picked = await resolveSelection(appDb, TENANT_ID, fx.admin, { mode: "ids", candidateIds: [d.arch1] });
      assert.deepEqual(picked.ids, [d.arch1]);
    });
  });

  it("inside a binder, filed archived documents stay listed unless excluded", async () => {
    await withBinderFixture(async (fx) => {
      const d = await docs(fx);
      const binder = Number((await fx.tdb.run(
        "INSERT INTO document_binders (name, created_by) VALUES ('Launch', ?)", [fx.admin],
      )).lastInsertRowid);
      for (const [pos, id] of [d.live1, d.arch1].entries()) {
        await fx.tdb.run(
          "INSERT INTO document_binder_members (binder_id, document_id, added_by, position) VALUES (?, ?, ?, ?)",
          [binder, id, fx.admin, pos + 1],
        );
      }
      as(fx.admin);
      const inBinder = await api("GET", `/api/documents?per_page=200&binder_id=${binder}`);
      assert.equal(inBinder.status, 200);
      assert.deepEqual(idsOf(inBinder.body), sorted([d.live1, d.arch1]));
      const hidden = await api("GET", `/api/documents?per_page=200&binder_id=${binder}&archived=exclude`);
      assert.deepEqual(idsOf(hidden.body), [d.live1]);
      // select-all inside the binder resolves exactly what the binder view lists.
      const sel = await api("POST", "/api/documents/bulk/resolve-selection", { mode: "filters", binder_id: [String(binder)] });
      assert.deepEqual(sorted(sel.body.ids), sorted([d.live1, d.arch1]));
    });
  });

  it("non-admins never see archived documents, whatever the filter", async () => {
    await withBinderFixture(async (fx) => {
      await docs(fx);
      const vis = await resolveVisibility(fx.tdb, fx.spoc, await getUserRoleIds(fx.tdb, fx.spoc));
      assert.equal((await searchDocumentIds(appDb, TENANT_ID, vis, { archived: "only" }, 100)).total, 0);
      as(fx.spoc);
      const res = await api("GET", "/api/documents?per_page=200&archived=include");
      assert.equal(res.status, 200);
      assert.ok(res.body.documents.every((r: { is_disabled: number }) => r.is_disabled === 0));
    });
  });

  it("the detail endpoint exposes the archived flag", async () => {
    await withBinderFixture(async (fx) => {
      const d = await docs(fx);
      as(fx.admin);
      const arch = await api("GET", `/api/documents/${d.arch1}`);
      assert.equal(arch.status, 200);
      assert.equal(arch.body.document.is_disabled, 1);
      const live = await api("GET", `/api/documents/${d.live1}`);
      assert.equal(live.body.document.is_disabled, 0);
    });
  });
});
