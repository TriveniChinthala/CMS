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
import { resolveVisibility, type VisibilityContext } from "../src/services/documentVisibility.js";
import {
  MAX_PAGE_SIZE,
  computeSidebarFacets,
  escapeLike,
  listDocumentPage,
  parseDocumentListFilters,
  parseSearchQuery,
  searchClaims,
  searchDocumentIds,
  type DocumentSearchFilters,
} from "../src/services/documentSearch.js";
import { resolveSelection } from "../src/services/bulkSelection.js";
import { computeWorkingDaysRemaining } from "../src/services/expiry.js";

// ---------------------------------------------------------------------------
// Beta blockers B3 (Documents list filters run server-side, paged) and B4
// (partial-word / document-number search).
//
// The load-bearing guarantee for B3 is PARITY: every sidebar filter used to be
// evaluated in the browser by matchesFilters() over fully decorated list rows.
// `oldPredicate` below is that function, verbatim in behaviour; the parity
// tests fetch every decorated row from GET /api/documents and check that the
// server-side filter returns exactly the rows the browser predicate accepts.
// ---------------------------------------------------------------------------

before(async () => {
  await startHarness([
    ["/api/documents", documentsBulkRouter],
    ["/api/documents", documentsRouter],
  ]);
});
after(async () => { await stopHarness(); });

const DAY = 86_400_000;
const iso = (offsetDays: number) => new Date(Date.now() + offsetDays * DAY).toISOString();

interface Rich {
  d1: number; d2: number; d3: number; d4: number; d5: number;
  sku: number; division: number; email: number; print: number; calendar: number;
}

/**
 *   d1  "Glycomet Leaflet A5"        Draft (SLA 5d, entered today)   expires in 400d
 *       SKU-1, Diabetes division, LEAF, IN / ["IN"], ["en"], Email,
 *       chips: indication t2d, audience hcp
 *   d2  "Glargine pen visual aid"    Draft, entered 2020 → SLA breached, expires in 10d
 *       VA, non_promotional, ["US","IN"], ["hi"], Print,
 *       chips: audience patient+hcp, legacy language fr
 *   d3  "Annual training deck"       Review (no SLA), expired, malformed JSON everywhere
 *   d4  WCK-2026-0025 "Cardace detail aid", created by the SPOC, no expiry
 *   d5  "WCK-2026-0025 reference list" — a title that merely CONTAINS d4's number
 */
async function rich(fx: BinderFixture): Promise<Rich> {
  const t = fx.tdb;
  const id = async (sql: string, params: unknown[] = []) => Number((await t.run(sql, params)).lastInsertRowid);
  await t.run("UPDATE stages SET sla_days = 5 WHERE id = ?", [fx.stageDraft]);
  const sku = await id("INSERT INTO skus (brand_id, code, label) VALUES (?, 'SKU-1', 'Glycomet 500')", [fx.brandA]);
  const division = await id("INSERT INTO divisions (name, slug) VALUES ('Diabetes', 'diabetes')");
  const email = await id("INSERT INTO methods_of_delivery (name, slug) VALUES ('Email', 'email')");
  const print = await id("INSERT INTO methods_of_delivery (name, slug) VALUES ('Print', 'print')");
  await t.run("INSERT INTO countries_in_scope (country_code, country_name) VALUES ('IN', 'India'), ('US', 'United States')");
  await t.run("INSERT INTO languages (slug, name) VALUES ('en', 'English'), ('hi', 'Hindi')");
  const calendar = await id("INSERT INTO country_calendars (country_code, country_name, work_week_pattern) VALUES ('IN', 'India', 'mon-fri')");
  await t.run("INSERT INTO country_holidays (country_calendar_id, holiday_date, label) VALUES (?, '2026-01-26', 'Republic Day')", [calendar]);
  const field = (slug: string, type: string, options: Array<[string, string]>) => t.run(
    "INSERT INTO field_definitions (object_type_id, name, slug, field_type, config_json) VALUES (?, ?, ?, ?, ?)",
    [fx.objectTypeId, slug, slug, type, JSON.stringify({ options: options.map(([value, label]) => ({ value, label })) })],
  );
  await field("indication-disease", "select", [["t2d", "Type 2 diabetes"]]);
  await field("audience", "multi_select", [["hcp", "Healthcare professionals"], ["patient", "Patients"]]);
  await field("language", "select", [["fr", "French"]]);

  const version = async (docId: number, data: string) => {
    const vid = await id(
      "INSERT INTO document_versions (document_id, version_number, data_json, created_by) VALUES (?, 1, ?, ?)",
      [docId, data, fx.admin],
    );
    await t.run("UPDATE documents SET current_version_id = ? WHERE id = ?", [vid, docId]);
  };

  const d1 = await makeDoc(fx, { title: "Glycomet Leaflet A5", brandId: fx.brandA, documentTypeId: fx.docTypeLeaflet, country: "IN" });
  await t.run(
    `UPDATE documents SET sku_id = ?, division_id = ?, countries_json = '["IN"]', languages_json = '["en"]',
            expires_at = ?, expiry_calendar_id = ? WHERE id = ?`,
    [sku, division, iso(400), calendar, d1],
  );
  await t.run("INSERT INTO document_methods_of_delivery (document_id, method_id) VALUES (?, ?)", [d1, email]);
  await version(d1, JSON.stringify({ "indication-disease": "t2d", audience: ["hcp"] }));

  const d2 = await makeDoc(fx, { title: "Glargine pen visual aid", brandId: fx.brandB, documentTypeId: fx.docTypeVisual });
  await t.run(
    `UPDATE documents SET content_type = 'non_promotional', countries_json = '["US","IN"]', languages_json = '["hi"]',
            expires_at = ?, created_at = '2020-01-06 10:00:00' WHERE id = ?`,
    [iso(10), d2],
  );
  await t.run("INSERT INTO document_methods_of_delivery (document_id, method_id) VALUES (?, ?)", [d2, print]);
  await version(d2, JSON.stringify({ audience: ["patient", "hcp"], language: "fr" }));

  const d3 = await makeDoc(fx, { title: "Annual training deck", stage: fx.stageReview, expired: true });
  await t.run("UPDATE documents SET countries_json = 'not json', languages_json = '{\"a\":1}' WHERE id = ?", [d3]);
  await version(d3, "garbage {");

  const d4 = await makeDoc(fx, { title: "Cardace detail aid", brandId: fx.brandB, createdBy: fx.spoc });
  await t.run("UPDATE documents SET document_number = 'WCK-2026-0025' WHERE id = ?", [d4]);
  const d5 = await makeDoc(fx, { title: "WCK-2026-0025 reference list" });
  return { d1, d2, d3, d4, d5, sku, division, email, print, calendar };
}

async function visFor(fx: BinderFixture, userId: number): Promise<VisibilityContext> {
  return resolveVisibility(fx.tdb, userId, await getUserRoleIds(fx.tdb, userId));
}

async function ids(fx: BinderFixture, f: DocumentSearchFilters, userId = fx.admin): Promise<number[]> {
  const r = await listDocumentPage(appDb, TENANT_ID, await visFor(fx, userId), { pageSize: 200, ...f });
  return r.rows.map((x) => x.id);
}
const sorted = (xs: number[]) => [...xs].sort((a, b) => a - b);

// --- the browser predicate the server replaced (document-filters.tsx) -------
interface Row {
  id: number; current_stage_id: number; created_by: number; sku_code: string | null;
  document_type_code: string | null; content_type: string; division_id: number | null;
  methods_of_delivery: Array<{ id: number }>; expires_at: string | null; working_days_remaining: number | null;
  metadata_chips: Array<{ slug: string; values: Array<{ value: string }> }>;
  languages: Array<{ slug: string }>; countries: Array<{ code: string }>; sla_breached: boolean;
}
type F = Record<string, string>;
function oldPredicate(d: Row, f: F): boolean {
  const chip = (slug: string, v: string) => !!d.metadata_chips.find((c) => c.slug === slug)?.values.some((x) => x.value === v);
  if (f.stage && String(d.current_stage_id) !== f.stage) return false;
  if (f.owner && String(d.created_by) !== f.owner) return false;
  if (f.sku && d.sku_code !== f.sku) return false;
  if (f.docType && d.document_type_code !== f.docType) return false;
  if (f.contentType && d.content_type !== f.contentType) return false;
  if (f.division && String(d.division_id ?? "") !== f.division) return false;
  if (f.method && !d.methods_of_delivery.some((m) => String(m.id) === f.method)) return false;
  if (f.expiry) {
    const now = new Date();
    const exp = d.expires_at ? new Date(d.expires_at) : null;
    const w = d.working_days_remaining;
    if (f.expiry === "expired" && !(exp && exp < now)) return false;
    if (f.expiry === "expiring_soon" && !(exp && exp >= now && w !== null && w < 30)) return false;
    if (f.expiry === "active" && !(exp && exp >= now && (w === null || w >= 30))) return false;
    if (f.expiry === "none" && exp != null) return false;
  }
  if (f.ind && !chip("indication-disease", f.ind)) return false;
  if (f.aud && !chip("audience", f.aud)) return false;
  if (f.lang && !d.languages.some((l) => l.slug === f.lang) && !chip("language", f.lang)) return false;
  if (f.country && !d.countries.some((c) => c.code === f.country)) return false;
  if (f.sla === "breached" && !d.sla_breached) return false;
  if (f.sla === "ok" && d.sla_breached) return false;
  return true;
}
const PARAM: Record<string, string> = {
  stage: "stage_id", owner: "created_by", sku: "sku_code", docType: "document_type_code",
  contentType: "doc_content_type", division: "division_id", method: "method_id", expiry: "expiry",
  ind: "indication", aud: "audience", lang: "language", country: "country_code", sla: "sla",
};

describe("B3 — documents list filters run on the server", () => {
  it("every sidebar filter returns exactly what the old browser predicate accepted", async () => {
    await withBinderFixture(async (fx) => {
      const r = await rich(fx);
      as(fx.admin);
      const all = await api("GET", "/api/documents?page=1&per_page=200");
      assert.equal(all.status, 200);
      const rows = all.body.documents as Row[];
      assert.equal(rows.length, 5);
      const cases: F[] = [
        { stage: String(fx.stageReview) }, { stage: String(fx.stageDraft) },
        { owner: String(fx.spoc) }, { sku: "SKU-1" }, { docType: "VA" }, { docType: "LEAF" },
        { contentType: "non_promotional" }, { contentType: "promotional" },
        { division: String(r.division) }, { method: String(r.email) }, { method: String(r.print) },
        { expiry: "active" }, { expiry: "expiring_soon" }, { expiry: "expired" }, { expiry: "none" },
        { ind: "t2d" }, { aud: "hcp" }, { aud: "patient" },
        { lang: "en" }, { lang: "hi" }, { lang: "fr" },
        { country: "IN" }, { country: "US" },
        { sla: "breached" }, { sla: "ok" },
        { aud: "hcp", country: "IN", sla: "ok" }, { contentType: "promotional", expiry: "none" },
      ];
      for (const c of cases) {
        const qs = new URLSearchParams(Object.entries(c).map(([k, v]) => [PARAM[k], v]));
        qs.set("per_page", "200");
        const res = await api("GET", `/api/documents?${qs}`);
        assert.equal(res.status, 200, JSON.stringify(c));
        const got = sorted(res.body.documents.map((d: Row) => d.id));
        const want = sorted(rows.filter((d) => oldPredicate(d, c)).map((d) => d.id));
        assert.deepEqual(got, want, `filter ${JSON.stringify(c)}`);
        assert.equal(res.body.total, want.length, `total for ${JSON.stringify(c)}`);
      }
      // Spot-check the fixture actually exercises each branch.
      assert.deepEqual(await ids(fx, { expiry: ["expiring_soon"] }), [r.d2]);
      assert.deepEqual(await ids(fx, { sla: ["breached"] }), [r.d2]);
      assert.deepEqual(sorted(await ids(fx, { languageSlugs: ["fr"] })), [r.d2]);
      assert.deepEqual(await ids(fx, { countryCodes: ["US"] }), [r.d2]);
    });
  });

  it("filters are ANDed with the caller's visibility", async () => {
    await withBinderFixture(async (fx) => {
      const r = await rich(fx);
      // The SPOC reads Draft documents (owner role) but not Review ones.
      assert.deepEqual(await ids(fx, { stageIds: [fx.stageReview] }, fx.spoc), []);
      assert.deepEqual(await ids(fx, { stageIds: [fx.stageReview] }), [r.d3]);
    });
  });

  it("pages, totals and sorts across the whole filtered set", async () => {
    await withBinderFixture(async (fx) => {
      const r = await rich(fx);
      const vis = await visFor(fx, fx.admin);
      const p1 = await listDocumentPage(appDb, TENANT_ID, vis, { sort: "title", dir: "asc", page: 1, pageSize: 2 });
      const p2 = await listDocumentPage(appDb, TENANT_ID, vis, { sort: "title", dir: "asc", page: 2, pageSize: 2 });
      assert.equal(p1.total, 5);
      assert.deepEqual([...p1.rows, ...p2.rows].map((x) => x.id), [r.d3, r.d4, r.d2, r.d1]);
      // SLA ascending: overdue first, documents without an SLA last.
      const bySla = await listDocumentPage(appDb, TENANT_ID, vis, { sort: "sla", dir: "asc", pageSize: 10 });
      assert.equal(bySla.rows[0].id, r.d2);
      assert.equal(bySla.rows[bySla.rows.length - 1].id, r.d3);
      // Unknown sort keys are ignored (newest first), never interpolated.
      const bogus = parseDocumentListFilters({ sort: "title; DROP TABLE documents", dir: "sideways" });
      assert.equal(bogus.sort, undefined);
      assert.equal(bogus.dir, "desc");
    });
  });

  it("is always paged: no unpaged form, per_page capped", async () => {
    await withBinderFixture(async (fx) => {
      await rich(fx);
      as(fx.admin);
      const bare = await api("GET", "/api/documents");
      assert.equal(bare.status, 200);
      assert.ok(!Array.isArray(bare.body), "the unpaged bare-array response is gone");
      assert.equal(bare.body.per_page, 25);
      assert.equal(bare.body.total, 5);
      const huge = await api("GET", "/api/documents?page=1&per_page=100000");
      assert.equal(huge.body.per_page, MAX_PAGE_SIZE);
      assert.equal(parseDocumentListFilters({ per_page: "0" }).pageSize, 25);
      assert.equal(parseDocumentListFilters({ per_page: "-5", page: "-1" }).page, 1);
    });
  });

  it("filter-panel facets: every visible value, counted with the other filters on", async () => {
    await withBinderFixture(async (fx) => {
      const r = await rich(fx);
      const vis = await visFor(fx, fx.admin);
      const count = (b: Array<{ value: string; count: number }>, v: string) => b.find((x) => x.value === v)?.count;
      const f = await computeSidebarFacets(appDb, TENANT_ID, vis, { audiences: ["hcp"] });
      // Own dimension relaxed: both audience values counted over all documents.
      assert.equal(count(f.aud, "hcp"), 2);
      assert.equal(count(f.aud, "patient"), 1);
      // Other dimensions narrowed by audience=hcp (d1, d2).
      // M13 — facet values are canonical codes (the fixture stores alpha-2).
      assert.equal(count(f.country, "IND"), 2);
      assert.equal(count(f.country, "USA"), 1);
      assert.equal(count(f.expiry, "active"), 1);
      assert.equal(count(f.expiry, "expired"), 0, "values stay listed with a zero count");
      assert.equal(count(f.sla, "breached"), 1);
      assert.equal(count(f.method, String(r.email)), 1);
      assert.equal(count(f.stage, String(fx.stageDraft)), 2);
      assert.equal(f.sku.find((b) => b.value === "SKU-1")?.label, "Glycomet 500");

      as(fx.admin);
      const http = await api("GET", "/api/documents/filter-facets?audience=hcp");
      assert.equal(http.status, 200);
      const label = (k: string, v: string) => http.body.facets[k].find((b: { value: string }) => b.value === v)?.label;
      assert.equal(label("country", "IND"), "India"); // M13 — canonical facet value
      assert.equal(label("method", String(r.print)), "Print");
      assert.equal(label("ind", "t2d"), "Type 2 diabetes");
      assert.equal(label("lang", "fr"), "French");
      assert.equal(label("lang", "hi"), "Hindi");
      assert.equal(label("division", String(r.division)), "Diabetes");
    });
  });

  it("select-all (resolve-selection) uses the same filters and sort as the list", async () => {
    await withBinderFixture(async (fx) => {
      const r = await rich(fx);
      as(fx.admin);
      const res = await api("POST", "/api/documents/bulk/resolve-selection", {
        mode: "filters", audience: ["hcp"], sort: "title", dir: "asc",
      });
      assert.equal(res.status, 200);
      assert.deepEqual(res.body.ids, [r.d2, r.d1]);
      assert.equal(res.body.total, 2);
      const svc = await resolveSelection(appDb, TENANT_ID, fx.admin, { mode: "filters", q: "0025" });
      assert.deepEqual(svc.ids, [r.d4, r.d5]);
      // The browser sends the list's parameter map as-is: every value an array.
      const body = await api("POST", "/api/documents/bulk/resolve-selection", {
        mode: "filters", q: ["Glarg"], include_descendants: ["false"], sort: ["title"], dir: ["asc"],
      });
      assert.deepEqual(body.body.ids, [r.d2]);
      const parsed = parseDocumentListFilters({ q: ["x"], include_descendants: ["false"], per_page: ["50"] });
      assert.equal(parsed.q, "x");
      assert.equal(parsed.includeDescendants, false);
      assert.equal(parsed.pageSize, 50);
    });
  });

  it("the SQL working-day maths matches computeWorkingDaysRemaining", async () => {
    await withBinderFixture(async (fx) => {
      const r = await rich(fx);
      const holidays = new Set(["2026-01-26"]);
      const pairs: Array<[string, string]> = [];
      const base = Date.UTC(2025, 11, 20);
      for (let i = 0; i < 40; i++) {
        const a = new Date(base + ((i * 7919) % 90) * DAY).toISOString().slice(0, 10);
        const b = new Date(base + ((i * 104729) % 90) * DAY).toISOString().slice(0, 10);
        pairs.push([a, b]);
      }
      pairs.push(["2026-01-23", "2026-01-26"], ["2026-01-26", "2026-01-23"], ["2026-01-24", "2026-01-25"]);
      for (const [a, b] of pairs) {
        const row = await appDb.get<{ n: number; plain: number }>(
          "SELECT cms_working_days(?::date, ?::date, ?) AS n, cms_working_days(?::date, ?::date, NULL) AS plain",
          [a, b, r.calendar, a, b],
        );
        // `|| 0`: the JS function returns -0 for an empty backwards range.
        assert.equal(Number(row!.n), computeWorkingDaysRemaining(new Date(a), new Date(b), holidays) || 0, `${a} → ${b}`);
        assert.equal(Number(row!.plain), computeWorkingDaysRemaining(new Date(a), new Date(b), new Set()) || 0, `${a} → ${b} (no calendar)`);
      }
      const ts = await appDb.get<Record<string, string | null>>(
        `SELECT cms_utc_timestamp('2026-03-01T23:30:00.000Z')::text AS z,
                cms_utc_timestamp('2026-03-01T23:30:00+05:30')::text AS off,
                cms_utc_timestamp('2026-03-01 23:30:00')::text AS plain,
                cms_utc_timestamp('2026-03-01')::text AS d,
                cms_utc_timestamp('nonsense')::text AS bad,
                cms_utc_timestamp('')::text AS empty`,
      );
      assert.deepEqual(ts, {
        z: "2026-03-01 23:30:00", off: "2026-03-01 18:00:00", plain: "2026-03-01 23:30:00",
        d: "2026-03-01 00:00:00", bad: null, empty: null,
      });
    });
  });
});

describe("B4 — search finds partial words and document-number fragments", () => {
  it("matches word prefixes, number tails and multi-word queries", async () => {
    await withBinderFixture(async (fx) => {
      const r = await rich(fx);
      assert.deepEqual(await ids(fx, { q: "Leafl" }), [r.d1]);
      assert.deepEqual(await ids(fx, { q: "Glarg" }), [r.d2]);
      assert.deepEqual(await ids(fx, { q: "Leaflet" }), [r.d1]);
      assert.deepEqual(sorted(await ids(fx, { q: "0025" })), sorted([r.d4, r.d5]));
      assert.deepEqual(await ids(fx, { q: "Glycomet leafl" }), [r.d1]);
      assert.deepEqual(await ids(fx, { q: "leafl glarg" }), []);
      assert.deepEqual(await ids(fx, { q: "GLYCO" }), [r.d1], "case-insensitive");
      // A brand name still finds its documents (joined-table fallback).
      assert.deepEqual(sorted(await ids(fx, { q: "Cardace" })), sorted([r.d2, r.d4]));
    });
  });

  it("ranks an exact document number first, then full-text rank, then similarity", async () => {
    await withBinderFixture(async (fx) => {
      const r = await rich(fx);
      assert.deepEqual(await ids(fx, { q: "WCK-2026-0025" }), [r.d4, r.d5]);
      assert.deepEqual(await ids(fx, { q: "wck-2026-0025" }), [r.d4, r.d5]);
      const vis = await visFor(fx, fx.admin);
      const page = await listDocumentPage(appDb, TENANT_ID, vis, { q: "Leafl" });
      assert.ok(page.rows[0].rank > 0);
      assert.match(page.rows[0].snippet ?? "", /<mark>Leaflet<\/mark>/);
    });
  });

  it("treats tsquery and LIKE syntax in the input as plain text", async () => {
    await withBinderFixture(async (fx) => {
      const r = await rich(fx);
      for (const q of ["%", "_", "\\", "'", "a & b | !c", "leafl:* | glarg", "()", ":*", "&&&", "'; DROP TABLE documents; --"]) {
        await assert.doesNotReject(() => ids(fx, { q }), `query ${JSON.stringify(q)}`);
      }
      // Wildcards match themselves, not everything.
      assert.deepEqual(await ids(fx, { q: "%" }), []);
      assert.deepEqual(await ids(fx, { q: "_" }), []);
      // Operators are separators: "leafl:* | glarg" means leafl AND glarg.
      assert.deepEqual(await ids(fx, { q: "leafl:* | glarg" }), []);
      assert.deepEqual(await ids(fx, { q: "(leafl)" }), [r.d1]);
      assert.equal(escapeLike("50%_off\\"), "50\\%\\_off\\\\");
      assert.equal(parseSearchQuery("   "), null);
      assert.equal(parseSearchQuery("a&b:*")?.terms[0].tsquery, "a:* & b:*");
    });
  });

  it("an empty query is a plain browse; searching works inside filters", async () => {
    await withBinderFixture(async (fx) => {
      const r = await rich(fx);
      assert.equal((await ids(fx, { q: "" })).length, 5);
      assert.equal((await ids(fx, { q: "   " })).length, 5);
      assert.deepEqual(await ids(fx, { q: "aid", listContentTypes: ["non_promotional"] }), [r.d2]);
      const { ids: sel, total } = await searchDocumentIds(appDb, TENANT_ID, await visFor(fx, fx.admin), { q: "Glarg" }, 10);
      assert.deepEqual(sel, [r.d2]);
      assert.equal(total, 1);
    });
  });

  it("GET /api/documents?q= answers with ranked, decorated rows and facets", async () => {
    await withBinderFixture(async (fx) => {
      const r = await rich(fx);
      as(fx.admin);
      const res = await api("GET", "/api/documents?q=Leafl&page=1&per_page=25");
      assert.equal(res.status, 200);
      assert.equal(res.body.total, 1);
      assert.equal(res.body.query, "Leafl");
      assert.equal(res.body.documents[0].id, r.d1);
      assert.equal(res.body.documents[0].sku_code, "SKU-1", "full list row, not the search subset");
      assert.ok(res.body.documents[0].rank > 0);
      assert.ok(Array.isArray(res.body.facets.status));
    });
  });

  it("claims search matches fragments too", async () => {
    await withBinderFixture(async (fx) => {
      const claim = Number((await fx.tdb.run(
        "INSERT INTO claims (claim_type, claim_text, name, created_by) VALUES ('efficacy', 'Reduces HbA1c by 1.2% in 24 weeks', 'Glycaemic control', ?)",
        [fx.admin],
      )).lastInsertRowid);
      const found = async (q: string) => (await searchClaims(appDb, TENANT_ID, q, null)).map((c) => c.id);
      assert.deepEqual(await found("HbA1"), [claim]);
      assert.deepEqual(await found("Glycaem"), [claim]);
      assert.deepEqual(await found("1.2%"), [claim]);
      assert.deepEqual(await found("%"), [claim], "a literal percent sign is in this claim");
      assert.deepEqual(await found("_"), []);
      assert.deepEqual(await found("  "), []);
    });
  });
});
