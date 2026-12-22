import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { screenClaimText, DEFAULT_FLAGGED_TERMS } from "../src/services/complianceScreen.js";
import { listScreeningTerms, listScreeningTermStrings, addScreeningTerm, deleteScreeningTerm } from "../src/services/complianceScreeningTerms.js";

// ---------------------------------------------------------------------------
// The "unqualified superlative" list is no longer a hardcoded JS constant —
// it's tenant-configurable (migration 040). screenClaimText still exposes
// DEFAULT_FLAGGED_TERMS as a fallback for callers with no DB handle, but
// every real call site fetches the tenant's own list.
// ---------------------------------------------------------------------------

describe("screenClaimText with a custom term list", () => {
  it("flags a tenant-added term that is NOT in the default list", () => {
    const result = screenClaimText("This is a risk-free treatment.", [], ["risk-free"]);
    assert.equal(result.passed, false);
    assert.ok(result.findings.some((f) => f.message.includes("risk-free")));
  });

  it("does not flag a default-list term once the tenant has removed it from their configured list", () => {
    const result = screenClaimText("This is the best option.", [], ["safest"]); // "best" no longer configured
    assert.equal(result.passed, true);
  });

  it("falls back to DEFAULT_FLAGGED_TERMS when no list is passed", () => {
    const result = screenClaimText("This is the best option.", []);
    assert.equal(result.passed, false);
    assert.ok(DEFAULT_FLAGGED_TERMS.includes("best"));
  });
});

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);
let tenant1Id: number;
let tenant2Id: number;

describe("compliance screening terms CRUD", () => {
  before(async () => {
    await ensurePgMigrations(pool);
    const t1 = await pool.query("INSERT INTO tenants (name, slug) VALUES ('cst-t1','cst-t1') RETURNING id");
    tenant1Id = t1.rows[0].id;
    const t2 = await pool.query("INSERT INTO tenants (name, slug) VALUES ('cst-t2','cst-t2') RETURNING id");
    tenant2Id = t2.rows[0].id;
  });

  after(async () => {
    for (const tenantId of [tenant1Id, tenant2Id]) {
      await pool.query("DELETE FROM compliance_screening_terms WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM tenants WHERE id = $1", [tenantId]);
    }
    await pool.end();
  });

  it("adds a term, normalized to lowercase", async () => {
    const tdb1 = getTenantDb(db, tenant1Id);
    const row = await addScreeningTerm(tdb1, "  Miracle Cure  ");
    assert.equal(row.term, "miracle cure");
  });

  it("rejects a duplicate term", async () => {
    const tdb1 = getTenantDb(db, tenant1Id);
    await assert.rejects(() => addScreeningTerm(tdb1, "miracle cure"), /term_exists/);
  });

  it("tenant-scopes the term list", async () => {
    const tdb1 = getTenantDb(db, tenant1Id);
    const tdb2 = getTenantDb(db, tenant2Id);
    assert.deepEqual(await listScreeningTermStrings(tdb1), ["miracle cure"]);
    assert.deepEqual(await listScreeningTermStrings(tdb2), []);
  });

  it("deletes a term", async () => {
    const tdb1 = getTenantDb(db, tenant1Id);
    const [term] = await listScreeningTerms(tdb1);
    assert.equal(await deleteScreeningTerm(tdb1, term.id), true);
    assert.deepEqual(await listScreeningTermStrings(tdb1), []);
  });
});
