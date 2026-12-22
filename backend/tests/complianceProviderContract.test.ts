import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import {
  checkTablesExist,
  makeConfiguredResult,
  makePartiallyConfiguredResult,
  makeNotConfiguredResult,
  makeFeatureUnavailableResult,
  KNOWN_PROVIDERS,
} from "../src/services/compliance/providerContract.js";
import {
  isEuMember,
  isEuOrEeaMember,
  EU_MEMBER_STATES,
  EEA_EFTA_STATES,
} from "../src/config/euCountries.js";

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

let tenantId: number;
let tdb: TenantDb;

describe("Compliance Provider Contract & Feature Availability", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    const t = await pool.query("INSERT INTO tenants (name, slug) VALUES ('prov-contract-test','prov-contract-test') RETURNING id");
    tenantId = t.rows[0].id;
    tdb = getTenantDb(db, tenantId);
  });

  after(async () => {
    if (tenantId) {
      await pool.query("DELETE FROM tenants WHERE id = $1", [tenantId]);
    }
    await pool.end();
  });

  it("KNOWN_PROVIDERS contains exactly the 12 specified providers", () => {
    assert.equal(KNOWN_PROVIDERS.length, 12);
    const expected = [
      "document_metadata",
      "pi_document",
      "claims_library",
      "brand_design_guidelines",
      "brand_voice_guidelines",
      "terminology_rules",
      "regulatory_rules",
      "briefs_and_campaigns",
      "hcp_personas",
      "asset_rights_and_metadata",
      "publishing_channels",
      "document_lifecycle_and_re_review",
    ];
    for (const p of expected) {
      assert.ok(KNOWN_PROVIDERS.includes(p as never), `Missing provider ${p}`);
    }
  });

  it("result factory helpers construct standardized payloads", () => {
    const conf = makeConfiguredResult({ foo: "bar" }, "all good");
    assert.equal(conf.status, "configured");
    assert.deepEqual(conf.data, { foo: "bar" });
    assert.equal(conf.reason, "all good");

    const partial = makePartiallyConfiguredResult({ foo: "bar" }, "tenant default used");
    assert.equal(partial.status, "partially_configured");
    assert.deepEqual(partial.data, { foo: "bar" });
    assert.equal(partial.reason, "tenant default used");

    const notConf = makeNotConfiguredResult("no rows found");
    assert.equal(notConf.status, "not_configured");
    assert.equal(notConf.data, null);
    assert.equal(notConf.reason, "no rows found");

    const unavail = makeFeatureUnavailableResult(["some_missing_table"], "brand_voice");
    assert.equal(unavail.status, "feature_unavailable");
    assert.equal(unavail.data, null);
    assert.deepEqual(unavail.missing_tables, ["some_missing_table"]);
    assert.ok(unavail.reason?.includes("some_missing_table"));
  });

  it("EU and EEA country configuration assertions", () => {
    assert.equal(EU_MEMBER_STATES.length, 27);
    assert.equal(EEA_EFTA_STATES.length, 3);

    // EU countries
    assert.equal(isEuMember("DEU"), true);
    assert.equal(isEuMember("FRA"), true);
    assert.equal(isEuMember("deu"), true); // case-insensitive
    assert.equal(isEuOrEeaMember("DEU"), true);

    // Non-EU, EEA countries (Norway, Iceland, Liechtenstein)
    assert.equal(isEuMember("NOR"), false);
    assert.equal(isEuOrEeaMember("NOR"), true);
    assert.equal(isEuOrEeaMember("ISL"), true);
    assert.equal(isEuOrEeaMember("LIE"), true);

    // Third countries
    assert.equal(isEuMember("IND"), false);
    assert.equal(isEuOrEeaMember("IND"), false);
    assert.equal(isEuMember("USA"), false);
    assert.equal(isEuOrEeaMember("GBR"), false);
  });

  it("euCountries.ts and eu_countries.json must match exactly", async () => {
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    const jsonPath = path.resolve(thisDir, "../../pre_mlr_review/mapping/config/eu_countries.json");
    const jsonContent = JSON.parse(await fs.readFile(jsonPath, "utf-8"));

    assert.deepEqual([...EU_MEMBER_STATES], jsonContent.eu_member_states);
    assert.deepEqual([...EEA_EFTA_STATES], jsonContent.eea_efta_states);
    assert.deepEqual([...EU_MEMBER_STATES, ...EEA_EFTA_STATES], jsonContent.all_matching_states);
  });

  it("checkTablesExist detects existing and missing tables safely", async () => {
    // 1. Existing core tables
    const existing = await checkTablesExist(tdb, ["documents", "claims"]);
    assert.equal(existing.available, true);
    assert.deepEqual(existing.missingTables, []);

    // 2. Missing table
    const missing = await checkTablesExist(tdb, ["non_existent_table_xyz_123"]);
    assert.equal(missing.available, false);
    assert.deepEqual(missing.missingTables, ["non_existent_table_xyz_123"]);

    // 3. Mixed existing and missing tables
    const mixed = await checkTablesExist(tdb, ["documents", "phantom_table_abc"]);
    assert.equal(mixed.available, false);
    assert.deepEqual(mixed.missingTables, ["phantom_table_abc"]);

    // 4. Empty table list returns available: true
    const empty = await checkTablesExist(tdb, []);
    assert.equal(empty.available, true);
    assert.deepEqual(empty.missingTables, []);
  });
});
