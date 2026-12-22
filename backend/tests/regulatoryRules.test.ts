import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import {
  listRegulatoryRules, createRegulatoryRule, updateRegulatoryRule, deleteRegulatoryRule, isValidRuleKey,
} from "../src/services/regulatoryRules.js";

// ---------------------------------------------------------------------------
// Regulatory rules are no longer seed-only — this is the admin CRUD every
// AI/MCP feature that reads them (Phase 1-3, 6-7) now depends on for
// configurability without a migration.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

let tenant1Id: number;
let tenant2Id: number;

describe("isValidRuleKey", () => {
  it("accepts lowercase snake_case starting with a letter", () => {
    assert.equal(isValidRuleKey("fair_balance_required"), true);
  });
  it("rejects leading digits, uppercase, and spaces", () => {
    assert.equal(isValidRuleKey("1_bad"), false);
    assert.equal(isValidRuleKey("Bad_Key"), false);
    assert.equal(isValidRuleKey("bad key"), false);
  });
});

describe("regulatory rules CRUD", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    const t1 = await pool.query("INSERT INTO tenants (name, slug) VALUES ('rr-t1','rr-t1') RETURNING id");
    tenant1Id = t1.rows[0].id;
    const t2 = await pool.query("INSERT INTO tenants (name, slug) VALUES ('rr-t2','rr-t2') RETURNING id");
    tenant2Id = t2.rows[0].id;
  });

  after(async () => {
    for (const tenantId of [tenant1Id, tenant2Id]) {
      await pool.query("DELETE FROM regulatory_rules WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM tenants WHERE id = $1", [tenantId]);
    }
    await pool.end();
  });

  it("creates a rule for a brand-new country with no migration involved", async () => {
    const tdb1 = getTenantDb(db, tenant1Id);
    const row = await createRegulatoryRule(tdb1, {
      countryCode: "ca", ruleKey: "official_language_required", ruleText: "Materials must be bilingual (EN/FR).", severity: "must",
    });
    assert.equal(row.country_code, "CA");
    assert.equal(row.severity, "must");
  });

  it("rejects a duplicate (country, rule_key) pair", async () => {
    const tdb1 = getTenantDb(db, tenant1Id);
    await assert.rejects(
      () => createRegulatoryRule(tdb1, { countryCode: "CA", ruleKey: "official_language_required", ruleText: "dup", severity: "must" }),
      /rule_key_exists/,
    );
  });

  it("updates rule text and severity independently", async () => {
    const tdb1 = getTenantDb(db, tenant1Id);
    const rows = await listRegulatoryRules(tdb1, { countryCode: "CA" });
    const updated = await updateRegulatoryRule(tdb1, rows[0].id, { severity: "should" });
    assert.equal(updated?.severity, "should");
    assert.equal(updated?.rule_text, rows[0].rule_text); // untouched
  });

  it("tenant-scopes the rule list (tenant2 cannot see tenant1's CA rule)", async () => {
    const tdb2 = getTenantDb(db, tenant2Id);
    assert.equal((await listRegulatoryRules(tdb2, { countryCode: "CA" })).length, 0);
  });

  it("deletes a rule", async () => {
    const tdb1 = getTenantDb(db, tenant1Id);
    const rows = await listRegulatoryRules(tdb1, { countryCode: "CA" });
    assert.equal(await deleteRegulatoryRule(tdb1, rows[0].id), true);
    assert.equal((await listRegulatoryRules(tdb1, { countryCode: "CA" })).length, 0);
  });
});
