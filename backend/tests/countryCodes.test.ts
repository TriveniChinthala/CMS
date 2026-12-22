import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { Router } from "express";
import {
  appDb, api, as, makeDoc, startHarness, stopHarness, testPool, withBinderFixture, TENANT_ID,
  type BinderFixture,
} from "./helpers/binderFixture.js";
import { requireUser } from "../src/middleware/auth.js";
import countriesRouter from "../src/routes/admin/reference/countries.js";
import {
  CANONICAL_COUNTRY_CODE_SET, ISO_COUNTRIES, canonicalCountryCode, countryCodeVariants,
  mergeCountryRows, sameCountry, toAlpha2, toAlpha3,
} from "../src/lib/countryCodes.js";
import { resolvePickerOptions } from "../src/services/fieldPickerOptions.js";
import { editableFields } from "../src/services/bulkSelection.js";
import { createDocument, getUserRoleIds, updateDocumentData } from "../src/services/document.js";
import { resolveVisibility, type VisibilityContext } from "../src/services/documentVisibility.js";
import {
  computeSidebarFacets, labelSidebarFacets, listDocumentPage, searchDocuments,
  type DocumentSearchFilters,
} from "../src/services/documentSearch.js";
import { resolveMetadataCells } from "../src/services/documentBulkUpload.js";
import { rulesForCountries } from "../src/services/compliance/regulatory-engine.js";
import { listRegulatoryRules } from "../src/services/regulatoryRules.js";
import { runReport, GROUP_COUNT_KEY } from "../src/services/reportBuilder.js";
import { compileFilters } from "../src/services/insightsFilters.js";
import { evaluateConditions } from "../src/services/workflow/condition-evaluator.js";
import { normaliseCountryCodes } from "../scripts/normalise-country-codes.js";

// ---------------------------------------------------------------------------
// Tracker M13 — one country, one code. Alpha-2 ("IN", "GB", legacy "UK") and
// alpha-3 ("IND", "GBR") spellings are the same country everywhere they are
// read; pickers list each country once; new writes store the canonical code;
// existing data is only rewritten by the opt-in script.
// ---------------------------------------------------------------------------

before(async () => {
  await startHarness([
    ["/api/admin/reference/countries", Router().use(requireUser, countriesRouter)],
  ]);
});
after(async () => { await stopHarness(); });

async function visFor(fx: BinderFixture, userId: number): Promise<VisibilityContext> {
  return resolveVisibility(fx.tdb, userId, await getUserRoleIds(fx.tdb, userId));
}

/** countries_in_scope holding India and the UK under BOTH spellings (the cmsdev shape). */
async function seedDuplicateCountries(fx: BinderFixture): Promise<void> {
  await fx.tdb.run(
    `INSERT INTO countries_in_scope (country_code, country_name, is_home) VALUES
       ('IN', 'India', 1), ('IND', 'India', 0), ('GB', 'United Kingdom', 0), ('GBR', NULL, 0), ('US', 'United States', 0)`,
  );
}

async function countryField(fx: BinderFixture, slug: string, type: "country_picker" | "country_multi_picker"): Promise<void> {
  await fx.tdb.run(
    "INSERT INTO field_definitions (object_type_id, name, slug, field_type, config_json) VALUES (?, ?, ?, ?, '{}')",
    [fx.objectTypeId, slug, slug, type],
  );
}

describe("country code helpers", () => {
  it("alpha-3 is the canonical set; either spelling folds onto it", () => {
    assert.equal(CANONICAL_COUNTRY_CODE_SET, "alpha3");
    assert.equal(canonicalCountryCode("IN"), "IND");
    assert.equal(canonicalCountryCode(" in "), "IND");
    assert.equal(canonicalCountryCode("IND"), "IND");
    assert.equal(canonicalCountryCode("UK"), "GBR");
    assert.equal(canonicalCountryCode("XYZ"), "XYZ", "an unknown code is kept");
    assert.equal(canonicalCountryCode(""), null);
    assert.equal(toAlpha2("GBR"), "GB");
    assert.equal(toAlpha3("VN"), "VNM");
    assert.ok(sameCountry("GB", "UK") && sameCountry("IN", "IND") && !sameCountry("IN", "ID"));
    assert.deepEqual(countryCodeVariants("GB"), ["GBR", "GB", "UK"]);
    const merged = mergeCountryRows([
      { id: 1, country_code: "IN", country_name: "India", is_home: 1 },
      { id: 2, country_code: "IND", country_name: null, is_home: 0 },
    ]);
    assert.deepEqual(merged.map((r) => [r.id, r.country_code, r.country_name, r.is_home, r.alias_codes, r.row_ids]),
      [[2, "IND", "India", 1, ["IN"], [1, 2]]]);
  });

  it("migration 124's SQL functions agree with ISO_COUNTRIES for every country", async () => {
    const a2 = ISO_COUNTRIES.map(([x]) => x);
    const a3 = ISO_COUNTRIES.map(([, y]) => y);
    const { rows } = await testPool.query<{ a2: string; a3: string; to3: string; to2: string }>(
      `SELECT x.a2, x.a3, cms_country_alpha3(x.a2) AS to3, cms_country_alpha2(x.a3) AS to2
         FROM unnest($1::text[], $2::text[]) AS x(a2, a3)`,
      [a2, a3],
    );
    assert.equal(rows.length, ISO_COUNTRIES.length);
    for (const r of rows) {
      assert.equal(r.to3, r.a3, `cms_country_alpha3(${r.a2})`);
      assert.equal(r.to2, r.a2, `cms_country_alpha2(${r.a3})`);
    }
    const { rows: [x] } = await testPool.query(
      "SELECT cms_country_alpha3(' uk') AS uk, cms_country_alpha3(NULL) AS nul, cms_country_alpha3('XYZ') AS unk",
    );
    assert.deepEqual(x, { uk: "GBR", nul: null, unk: "XYZ" });
  });
});

describe("pickers list each country once", () => {
  it("field picker options, bulk editable-fields and the countries list", async () => {
    await withBinderFixture(async (fx) => {
      await seedDuplicateCountries(fx);
      await countryField(fx, "country", "country_picker");

      const options = await resolvePickerOptions(fx.tdb, "country_picker", {});
      assert.deepEqual(options, [
        { value: "IND", label: "India" },
        { value: "GBR", label: "United Kingdom" },
        { value: "USA", label: "United States" },
      ]);

      const doc = await makeDoc(fx, { country: "IN" });
      const report = await editableFields(appDb, TENANT_ID, fx.admin, [doc]);
      const field = report.fields.find((f) => f.slug === "country")!;
      assert.deepEqual(field.options!.map((o) => o.value), ["IND", "GBR", "USA"]);

      as(fx.admin);
      const list = await api("GET", "/api/admin/reference/countries");
      assert.equal(list.status, 200);
      assert.deepEqual(
        list.body.map((c: { country_code: string; country_name: string; is_home: boolean }) => [c.country_code, c.country_name, c.is_home]),
        [["GBR", "United Kingdom", false], ["IND", "India", true], ["USA", "United States", false]],
      );
      const all = await api("GET", "/api/admin/reference/countries?include_aliases=1");
      assert.equal(all.body.length, 5, "the admin screen still sees every stored row");
      assert.equal(all.body.find((c: { country_code: string }) => c.country_code === "IN").alias_of, "IND");
      assert.equal(all.body.find((c: { country_code: string }) => c.country_code === "IND").alias_of, null);
    });
  });

  it("the admin API accepts either spelling, stores canonical and refuses a second spelling", async () => {
    await withBinderFixture(async (fx) => {
      await seedDuplicateCountries(fx);
      as(fx.admin);
      const de = await api("POST", "/api/admin/reference/countries", { country_code: "de", country_name: "Germany" });
      assert.equal(de.status, 201, JSON.stringify(de.body));
      assert.equal(de.body.country_code, "DEU");
      const dup = await api("POST", "/api/admin/reference/countries", { country_code: "DE" });
      assert.equal(dup.status, 409);
      assert.equal((await api("POST", "/api/admin/reference/countries", { country_code: "VNM" })).status, 201);
      assert.equal((await api("POST", "/api/admin/reference/countries", { country_code: "VN" })).status, 409);
      assert.equal((await api("POST", "/api/admin/reference/countries", { country_code: "QQ" })).status, 400);
    });
  });
});

describe("reads treat both spellings as one country", () => {
  async function seedDocs(fx: BinderFixture) {
    await seedDuplicateCountries(fx);
    const mk = async (country: string | null, countries: string[] | null, title: string) => {
      const id = await makeDoc(fx, { country: country ?? undefined, title });
      if (countries) await fx.tdb.run("UPDATE documents SET countries_json = ? WHERE id = ?", [JSON.stringify(countries), id]);
      return id;
    };
    return {
      a: await mk("IN", ["IN"], "Alpha-2 India"),
      b: await mk("IND", ["IND", "IN"], "Alpha-3 India"),
      c: await mk("GB", ["UK"], "UK leaflet"),
      d: await mk("USA", ["USA"], "US leaflet"),
    };
  }
  const page = async (fx: BinderFixture, f: DocumentSearchFilters) =>
    (await listDocumentPage(appDb, TENANT_ID, await visFor(fx, fx.admin), { pageSize: 200, ...f })).rows.map((r) => r.id).sort();

  it("filters, search facets and sidebar facets", async () => {
    await withBinderFixture(async (fx) => {
      const d = await seedDocs(fx);
      const india = [d.a, d.b].sort();
      assert.deepEqual(await page(fx, { countries: ["IND"] }), india);
      assert.deepEqual(await page(fx, { countries: ["IN"] }), india);
      assert.deepEqual(await page(fx, { countries: ["GBR"] }), [d.c]);
      assert.deepEqual(await page(fx, { countryCodes: ["IND"] }), india);
      assert.deepEqual(await page(fx, { countryCodes: ["GB"] }), [d.c]);

      const search = await searchDocuments(appDb, TENANT_ID, await visFor(fx, fx.admin), {});
      assert.deepEqual(
        Object.fromEntries(search.facets.country.map((b) => [b.value, b.count])),
        { IND: 2, GBR: 1, USA: 1 },
      );

      const vis = await visFor(fx, fx.admin);
      const facets = await labelSidebarFacets(appDb, TENANT_ID, await computeSidebarFacets(appDb, TENANT_ID, vis, {}));
      assert.deepEqual(
        facets.country.map((b) => [b.value, b.label, b.count]),
        [["IND", "India", 2], ["GBR", "United Kingdom", 1], ["USA", "United States", 1]],
        "document b holds IN and IND but counts once",
      );
    });
  });

  it("reports and insights filters", async () => {
    await withBinderFixture(async (fx) => {
      const d = await seedDocs(fx);
      const roles = await getUserRoleIds(fx.tdb, fx.admin);
      const grouped = await runReport(appDb, fx.tdb, TENANT_ID, fx.admin, roles, {
        entity: "documents", fields: ["title", "target_country"], filters: [], groupBy: "target_country", sort: [],
      });
      assert.deepEqual(
        Object.fromEntries(grouped.rows.map((r) => [r.target_country, r[GROUP_COUNT_KEY]])),
        { IND: 2, GBR: 1, USA: 1 },
      );
      const filtered = await runReport(appDb, fx.tdb, TENANT_ID, fx.admin, roles, {
        entity: "documents", fields: ["title", "target_country"],
        filters: [{ field: "target_country", op: "in", value: ["IN"] }], groupBy: null, sort: [],
      });
      assert.deepEqual(filtered.rows.map((r) => r.target_country), ["IND", "IND"]);

      const where = compileFilters([{ field: "country", op: "is", values: ["UK"] }], { currentUserId: fx.admin, timezone: "UTC" });
      const rows = await fx.tdb.all<{ id: number }>(`SELECT d.id FROM documents d WHERE ${where.sql}`, where.params);
      assert.deepEqual(rows.map((r) => Number(r.id)), [d.c]);
    });
  });

  it("regulatory rules and workflow conditions", async () => {
    await withBinderFixture(async (fx) => {
      await fx.tdb.run(
        `INSERT INTO regulatory_rules (country_code, rule_key, rule_text, rule_code) VALUES
           ('IND', 'pi_reference', 'Cite the PI.', 'IND_PI'), ('GB', 'abpi_footer', 'ABPI footer.', 'GB_ABPI')`,
      );
      for (const code of ["IN", "IND"]) {
        assert.deepEqual((await rulesForCountries(fx.tdb, [code])).map((r) => r.rule_key), ["pi_reference"], code);
        assert.deepEqual((await listRegulatoryRules(fx.tdb, { countryCode: code })).map((r) => r.rule_key), ["pi_reference"], code);
      }
      for (const code of ["GB", "GBR", "UK"]) {
        assert.deepEqual((await rulesForCountries(fx.tdb, [code])).map((r) => r.rule_key), ["abpi_footer"], code);
      }
      const cond = [{ field: "country_code", operator: "equals", value: "IN" }];
      assert.equal(await evaluateConditions(fx.tdb, cond, { id: null, target_country: "IND" }), true);
      assert.equal(await evaluateConditions(fx.tdb, [{ field: "country_code", operator: "in", value: "GBR,USA" }], { id: null, target_country: "UK" }), true);
      assert.equal(await evaluateConditions(fx.tdb, cond, { id: null, target_country: "USA" }), false);
    });
  });
});

describe("new writes store the canonical code", () => {
  it("create, edit and bulk-upload cells accept either spelling", async () => {
    await withBinderFixture(async (fx) => {
      await seedDuplicateCountries(fx);
      await countryField(fx, "country", "country_picker");
      await countryField(fx, "markets", "country_multi_picker");

      const created = await createDocument(appDb, TENANT_ID, fx.admin, {
        objectTypeId: fx.objectTypeId, title: "Created with alpha-2",
        data: { country: "IN", markets: ["IN", "IND", "uk"] },
      });
      const row = await fx.tdb.get<{ target_country: string; countries_json: string; current_version_id: number }>(
        "SELECT target_country, countries_json, current_version_id FROM documents WHERE id = ?", [created.documentId],
      );
      assert.deepEqual(JSON.parse(row!.countries_json), ["IND", "GBR"]);
      assert.equal(row!.target_country, "IND");
      const v1 = await fx.tdb.get<{ data_json: string }>("SELECT data_json FROM document_versions WHERE id = ?", [row!.current_version_id]);
      assert.deepEqual(JSON.parse(v1!.data_json), { country: "IND", markets: ["IND", "GBR"] });

      await updateDocumentData(appDb, TENANT_ID, fx.admin, created.documentId, { country: "GB", markets: ["US"] }, "M13 test");
      const edited = await fx.tdb.get<{ target_country: string; countries_json: string; current_version_id: number }>(
        "SELECT target_country, countries_json, current_version_id FROM documents WHERE id = ?", [created.documentId],
      );
      assert.deepEqual(JSON.parse(edited!.countries_json), ["USA"]);
      const v2 = await fx.tdb.get<{ data_json: string }>("SELECT data_json FROM document_versions WHERE id = ?", [edited!.current_version_id]);
      assert.deepEqual(JSON.parse(v2!.data_json), { country: "GBR", markets: ["USA"] });

      // Bulk upload: a manifest cell in either spelling (or the name) resolves to the one option.
      for (const cell of ["IN", "in", "IND", "India"]) {
        const r = await resolveMetadataCells(fx.tdb, fx.objectTypeId, "Promo", { "field:country": cell });
        assert.deepEqual(r, { ok: true, data: { country: "IND" } }, cell);
      }
      const multi = await resolveMetadataCells(fx.tdb, fx.objectTypeId, "Promo", { "field:markets": "UK; GBR; US" });
      assert.deepEqual(multi, { ok: true, data: { markets: ["GBR", "USA"] } });
    });
  });
});

describe("scripts/normalise-country-codes.ts (test database only)", () => {
  it("dry-run reports without writing; --apply rewrites in one transaction, audits, and is idempotent", async () => {
    await withBinderFixture(async (fx) => {
      await seedDuplicateCountries(fx);
      const doc = await makeDoc(fx, { country: "IN" });
      await fx.tdb.run("UPDATE documents SET countries_json = ? WHERE id = ?", [JSON.stringify(["IN", "IND", "XX"]), doc]);
      await fx.tdb.run("INSERT INTO country_calendars (country_code, country_name, work_week_pattern) VALUES ('IN', 'India', 'mon-fri'), ('IND', 'India', 'mon-fri'), ('VN', 'Vietnam', 'mon-fri')");
      await fx.tdb.run("INSERT INTO regulatory_rules (country_code, rule_key, rule_text, rule_code) VALUES ('UK', 'k', 't', 'UK_K')");

      const client = await testPool.connect();
      try {
        const dry = await normaliseCountryCodes(client, { tenantId: TENANT_ID });
        const col = (r: typeof dry, t: string, c: string) => r.columns.find((x) => x.table === t && x.column === c)!;
        assert.equal(dry.applied, false);
        assert.equal(col(dry, "countries_in_scope", "country_code").rows_to_change, 3); // IN, GB, US
        assert.equal(col(dry, "documents", "target_country").rows_to_change, 1);
        assert.deepEqual(col(dry, "documents", "countries_json").examples.map((e) => e.to), [JSON.stringify(["IND", "XX"])]);
        assert.equal(col(dry, "country_calendars", "country_code").rows_to_change, 2);
        assert.equal(col(dry, "regulatory_rules", "country_code").rows_to_change, 1);
        const untouched = await fx.tdb.get<{ target_country: string }>("SELECT target_country FROM documents WHERE id = ?", [doc]);
        assert.equal(untouched!.target_country, "IN", "a dry run writes nothing");

        const applied = await normaliseCountryCodes(client, { tenantId: TENANT_ID, apply: true });
        assert.equal(applied.applied, true);
        const cis = col(applied, "countries_in_scope", "country_code");
        assert.deepEqual([cis.changed, cis.merged], [1, 2], "US renamed; IN and GB folded into IND / GBR");
        const cal = col(applied, "country_calendars", "country_code");
        assert.deepEqual([cal.changed, cal.conflicts.map((c) => c.from)], [1, ["IN"]], "VN renamed; IN conflicts with IND");

        const countries = await fx.tdb.all<{ country_code: string; country_name: string; is_home: number }>(
          "SELECT country_code, country_name, is_home FROM countries_in_scope ORDER BY country_code",
        );
        assert.deepEqual(countries.map((c) => [c.country_code, c.country_name, Number(c.is_home)]),
          [["GBR", "United Kingdom", 0], ["IND", "India", 1], ["USA", "United States", 0]]);
        const after = await fx.tdb.get<{ target_country: string; countries_json: string }>(
          "SELECT target_country, countries_json FROM documents WHERE id = ?", [doc],
        );
        assert.equal(after!.target_country, "IND");
        assert.deepEqual(JSON.parse(after!.countries_json), ["IND", "XX"]);
        const rule = await fx.tdb.get<{ country_code: string }>("SELECT country_code FROM regulatory_rules WHERE rule_key = 'k'");
        assert.equal(rule!.country_code, "GBR");

        const audit = await testPool.query(
          "SELECT after_json FROM system_audit_log WHERE action = 'master_data.country_codes_normalised' AND tenant_id = $1 ORDER BY id DESC LIMIT 1",
          [TENANT_ID],
        );
        assert.equal(audit.rowCount, 1);

        const again = await normaliseCountryCodes(client, { tenantId: TENANT_ID });
        const remaining = again.columns.filter((c) => c.rows_to_change > 0).map((c) => `${c.table}.${c.column}`);
        assert.deepEqual(remaining, ["country_calendars.country_code"], "only the reported conflict is left");
      } finally {
        client.release();
      }
    });
  });
});
