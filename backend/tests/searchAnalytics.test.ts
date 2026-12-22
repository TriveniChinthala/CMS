/**
 * Search analytics — Roadmap #124.
 *
 * "Track searched-but-not-found queries to surface content gaps."
 *
 * What these tests hold the feature to:
 *
 *  - A search is logged WITH THE COUNT THE SEARCHER SAW. The count depends on
 *    the searcher's visibility, so the log records it as experienced rather
 *    than as recomputable — and the gap report is built to tell "we do not have
 *    this" apart from "the people who need it cannot see it".
 *
 *  - A ZERO-RESULT QUERY SURFACES, ranked by how often it was asked. That is
 *    the entire point of the feature; everything else is plumbing.
 *
 *  - LOGGING NEVER BREAKS THE SEARCH. Asserted by pointing the logger at a
 *    database where the write must fail and checking it resolves quietly, which
 *    is the contract the `void` call site depends on.
 *
 *  - Tenant isolation, since a tenant's search log describes its pipeline.
 */

import "./helpers/loadTestEnv.js";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, withRollback } from "./helpers/pgTestDb.js";
import type { Db } from "../src/db/pg/index.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import { resolveVisibility } from "../src/services/documentVisibility.js";
import { searchDocuments } from "../src/services/documentSearch.js";
import {
  MIN_QUERY_LENGTH,
  getContentGapQueries,
  getSearchSummary,
  getTopQueries,
  logSearchQuery,
  normaliseQuery,
  normaliseWindowDays,
  DEFAULT_WINDOW_DAYS,
  MAX_WINDOW_DAYS,
} from "../src/services/searchAnalytics.js";

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
after(async () => { await pool.end().catch(() => undefined); });

let slugCounter = 0;
function uniqueSlug(prefix: string): string {
  slugCounter += 1;
  return `${prefix}-${process.pid}-${slugCounter}-${Math.floor(Math.random() * 1e6)}`;
}

interface Fixture {
  tenantId: number;
  otherTenantId: number;
  userId: number;
  otherUserId: number;
  adminRoleId: number;
  brandId: number;
  objectTypeId: number;
  lifecycleId: number;
  stageId: number;
}

async function seedFixture(client: pg.PoolClient): Promise<Fixture> {
  const idOf = async (sql: string, params: unknown[]): Promise<number> =>
    (await client.query<{ id: number }>(sql, params)).rows[0]!.id;

  const tenantId = await idOf(
    "INSERT INTO tenants (name, slug) VALUES ($1, $1) RETURNING id", [uniqueSlug("sa")],
  );
  const otherTenantId = await idOf(
    "INSERT INTO tenants (name, slug) VALUES ($1, $1) RETURNING id", [uniqueSlug("saother")],
  );
  const adminRoleId = await idOf(
    "INSERT INTO roles (tenant_id, name, slug) VALUES ($1, 'Tenant Admin', 'tenant-admin') RETURNING id",
    [tenantId],
  );
  const userId = await idOf(
    `INSERT INTO users (tenant_id, email, password_hash, name, status)
     VALUES ($1, $2, 'x', 'Searcher', 'active') RETURNING id`,
    [tenantId, `${uniqueSlug("s")}@test.local`],
  );
  await client.query(
    "INSERT INTO user_roles (tenant_id, user_id, role_id) VALUES ($1, $2, $3)",
    [tenantId, userId, adminRoleId],
  );
  const otherUserId = await idOf(
    `INSERT INTO users (tenant_id, email, password_hash, name, status)
     VALUES ($1, $2, 'x', 'Colleague', 'active') RETURNING id`,
    [tenantId, `${uniqueSlug("c")}@test.local`],
  );
  const brandId = await idOf(
    "INSERT INTO brands (tenant_id, name) VALUES ($1, 'Alphacillin') RETURNING id", [tenantId],
  );
  const objectTypeId = await idOf(
    "INSERT INTO object_types (tenant_id, name, slug, id_prefix) VALUES ($1, 'Promo', 'promo', 'SQL') RETURNING id",
    [tenantId],
  );
  const lifecycleId = await idOf(
    `INSERT INTO lifecycles (tenant_id, object_type_id, name, slug, is_active)
     VALUES ($1, $2, 'Default', 'default', 1) RETURNING id`,
    [tenantId, objectTypeId],
  );
  const stageId = await idOf(
    `INSERT INTO stages (tenant_id, lifecycle_id, name, slug, order_index)
     VALUES ($1, $2, 'Draft', 'draft', 0) RETURNING id`,
    [tenantId, lifecycleId],
  );
  return {
    tenantId, otherTenantId, userId, otherUserId, adminRoleId,
    brandId, objectTypeId, lifecycleId, stageId,
  };
}

function tdbFor(db: Db, tenantId: number): TenantDb {
  return getTenantDb(db, tenantId) as unknown as TenantDb;
}

/** Backdate a logged row so a window test has something outside the window. */
async function backdate(client: pg.PoolClient, queryText: string, days: number): Promise<void> {
  await client.query(
    "UPDATE search_query_log SET searched_at = NOW() - ($2::int * INTERVAL '1 day') WHERE query_text = $1",
    [queryText, days],
  );
}

// ---------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------

describe("searchAnalytics — what counts as a query", () => {
  it("normalises case and whitespace so one question is one row", () => {
    assert.equal(normaliseQuery("  Oncology   Dosing  "), "oncology dosing");
    assert.equal(normaliseQuery("ONCOLOGY DOSING"), "oncology dosing");
    assert.equal(normaliseQuery("oncology\tdosing"), "oncology dosing");
  });

  it("drops the prefixes people type on the way to a query", () => {
    // `q` reaches the endpoint as the user types; logging "o" and "on" would
    // fill the gap report with keystrokes ranked above real questions.
    assert.equal(normaliseQuery(""), null);
    assert.equal(normaliseQuery("   "), null);
    assert.equal(normaliseQuery("o"), null);
    assert.equal(MIN_QUERY_LENGTH, 2);
    assert.equal(normaliseQuery("on"), "on");
    assert.equal(normaliseQuery(null), null);
    assert.equal(normaliseQuery(42), null);
  });

  it("bounds the stored length", () => {
    const long = "x".repeat(1000);
    assert.equal(normaliseQuery(long)!.length, 300);
  });

  it("clamps the report window", () => {
    assert.equal(normaliseWindowDays(undefined), DEFAULT_WINDOW_DAYS);
    assert.equal(normaliseWindowDays("not a number"), DEFAULT_WINDOW_DAYS);
    assert.equal(normaliseWindowDays(0), DEFAULT_WINDOW_DAYS);
    assert.equal(normaliseWindowDays(-5), DEFAULT_WINDOW_DAYS);
    assert.equal(normaliseWindowDays(30), 30);
    assert.equal(normaliseWindowDays(100_000), MAX_WINDOW_DAYS);
  });
});

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

describe("searchAnalytics — logging", () => {
  it("records a search with its result count", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedFixture(client);
      await logSearchQuery(db, fx.tenantId, fx.userId, "Oncology Dosing", 7);

      const rows = await client.query<{
        tenant_id: number; user_id: number; query_text: string; result_count: number;
      }>("SELECT tenant_id, user_id, query_text, result_count FROM search_query_log");
      assert.equal(rows.rowCount, 1);
      assert.equal(rows.rows[0]!.tenant_id, fx.tenantId);
      assert.equal(rows.rows[0]!.user_id, fx.userId);
      assert.equal(rows.rows[0]!.query_text, "oncology dosing");
      assert.equal(rows.rows[0]!.result_count, 7);
    });
  });

  it("does not log a query too short to be one", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedFixture(client);
      await logSearchQuery(db, fx.tenantId, fx.userId, "o", 0);
      await logSearchQuery(db, fx.tenantId, fx.userId, "  ", 0);
      await logSearchQuery(db, fx.tenantId, fx.userId, null, 0);
      const rows = await client.query("SELECT id FROM search_query_log");
      assert.equal(rows.rowCount, 0);
    });
  });

  it("never throws when the insert itself fails", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedFixture(client);
      // A tenant id no row references: the FK rejects the insert, and the
      // logger must still resolve — the `void` call site in the search
      // endpoint has no catch of its own and must not need one.
      //
      // Wrapped in a SAVEPOINT purely as test scaffolding: these tests share
      // one transaction, and a failed statement aborts it. The production call
      // site runs outside any transaction, so the real failure is confined to
      // the one statement, which is what this asserts.
      await client.query("SAVEPOINT before_bad_insert");
      await assert.doesNotReject(
        () => logSearchQuery(db, 2_000_000_000, fx.userId, "orphan tenant", 0),
      );
      await client.query("ROLLBACK TO SAVEPOINT before_bad_insert");

      // Bad tenant id shapes are short-circuited before any query runs.
      await assert.doesNotReject(() => logSearchQuery(db, 0, fx.userId, "bad tenant", 0));
      await assert.doesNotReject(() => logSearchQuery(db, Number.NaN, fx.userId, "nan", 0));

      // Nothing was written, and nothing blew up.
      const rows = await client.query("SELECT id FROM search_query_log");
      assert.equal(rows.rowCount, 0);
    });
  });

  it("logs an anonymous search rather than dropping it", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedFixture(client);
      await logSearchQuery(db, fx.tenantId, null, "who asked", 0);
      const rows = await client.query<{ user_id: number | null }>(
        "SELECT user_id FROM search_query_log",
      );
      assert.equal(rows.rowCount, 1);
      assert.equal(rows.rows[0]!.user_id, null);
    });
  });

  it("logs the real result count of a real search", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedFixture(client);
      await client.query(
        `INSERT INTO documents
           (tenant_id, object_type_id, lifecycle_id, document_number, title, current_stage_id,
            created_by, content_type, brand_id)
         VALUES ($1,$2,$3,'SQL-0001','Alphacillin cardiology leave-behind',$4,$5,'promotional',$6)`,
        [fx.tenantId, fx.objectTypeId, fx.lifecycleId, fx.stageId, fx.userId, fx.brandId],
      );
      const visibility = await resolveVisibility(
        tdbFor(db, fx.tenantId), fx.userId, [fx.adminRoleId],
      );

      // The end-to-end shape the endpoint uses: run the search, log its total.
      for (const q of ["cardiology", "dermatology"]) {
        const result = await searchDocuments(db, fx.tenantId, visibility, { q });
        await logSearchQuery(db, fx.tenantId, fx.userId, q, result.total);
      }

      const rows = await client.query<{ query_text: string; result_count: number }>(
        "SELECT query_text, result_count FROM search_query_log ORDER BY query_text",
      );
      assert.deepEqual(
        rows.rows,
        [
          { query_text: "cardiology", result_count: 1 },
          { query_text: "dermatology", result_count: 0 },
        ],
        "the count recorded must be the one the search actually returned",
      );
    });
  });
});

// ---------------------------------------------------------------------------
// The gap report
// ---------------------------------------------------------------------------

describe("searchAnalytics — the content gap report", () => {
  it("surfaces zero-result queries, ranked by how often they were asked", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedFixture(client);
      const tdb = tdbFor(db, fx.tenantId);

      // Asked three times, by two people, never found.
      await logSearchQuery(db, fx.tenantId, fx.userId, "paediatric dosing", 0);
      await logSearchQuery(db, fx.tenantId, fx.userId, "Paediatric Dosing", 0);
      await logSearchQuery(db, fx.tenantId, fx.otherUserId, "paediatric  dosing", 0);
      // Asked once, never found.
      await logSearchQuery(db, fx.tenantId, fx.userId, "biosimilar switching", 0);
      // Found plenty — not a gap.
      await logSearchQuery(db, fx.tenantId, fx.userId, "cardiology", 12);

      const gaps = await getContentGapQueries(tdb);
      assert.equal(gaps.length, 2);

      assert.equal(gaps[0]!.query_text, "paediatric dosing");
      assert.equal(gaps[0]!.search_count, 3, "normalisation must collapse the three spellings");
      assert.equal(gaps[0]!.user_count, 2);
      assert.equal(gaps[0]!.best_result_count, 0);
      assert.ok(gaps[0]!.last_searched_at);

      assert.equal(gaps[1]!.query_text, "biosimilar switching");
      assert.equal(gaps[1]!.search_count, 1);

      assert.ok(
        !gaps.some((g) => g.query_text === "cardiology"),
        "a query that found something is not a content gap",
      );
    });
  });

  it("keeps a visibility problem out of the missing-content list", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedFixture(client);
      const tdb = tdbFor(db, fx.tenantId);
      // One user found nothing; another found plenty for the same query. That
      // is not missing content — the material exists — so MAX(result_count),
      // not MIN, decides, and the query stays off the gap list.
      await logSearchQuery(db, fx.tenantId, fx.userId, "restricted topic", 0);
      await logSearchQuery(db, fx.tenantId, fx.otherUserId, "restricted topic", 9);

      const strict = await getContentGapQueries(tdb);
      assert.equal(strict.length, 0);

      // It is still visible in the top-queries list, with its best outcome.
      const top = await getTopQueries(tdb);
      assert.equal(top[0]!.query_text, "restricted topic");
      assert.equal(top[0]!.search_count, 2);
      assert.equal(top[0]!.best_result_count, 9);
    });
  });

  it("widens to near-misses when asked to", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedFixture(client);
      const tdb = tdbFor(db, fx.tenantId);
      await logSearchQuery(db, fx.tenantId, fx.userId, "nothing at all", 0);
      await logSearchQuery(db, fx.tenantId, fx.userId, "one old piece", 1);
      await logSearchQuery(db, fx.tenantId, fx.userId, "plenty here", 20);

      // The strict reading: only what found nothing.
      assert.deepEqual(
        (await getContentGapQueries(tdb)).map((g) => g.query_text),
        ["nothing at all"],
      );
      // A library with one ageing piece on a topic people keep asking about is
      // a gap too, and a strict zero filter would never show it.
      assert.deepEqual(
        (await getContentGapQueries(tdb, { maxResults: 1 })).map((g) => g.query_text).sort(),
        ["nothing at all", "one old piece"],
      );
      assert.ok(
        !(await getContentGapQueries(tdb, { maxResults: 1 }))
          .some((g) => g.query_text === "plenty here"),
      );
    });
  });

  it("honours the reporting window", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedFixture(client);
      const tdb = tdbFor(db, fx.tenantId);
      await logSearchQuery(db, fx.tenantId, fx.userId, "recent gap", 0);
      await logSearchQuery(db, fx.tenantId, fx.userId, "ancient gap", 0);
      await backdate(client, "ancient gap", 200);

      const recent = await getContentGapQueries(tdb, { windowDays: 30 });
      assert.deepEqual(recent.map((g) => g.query_text), ["recent gap"]);

      const wide = await getContentGapQueries(tdb, { windowDays: 365 });
      assert.deepEqual(wide.map((g) => g.query_text).sort(), ["ancient gap", "recent gap"]);
    });
  });

  it("summarises how much searching finds nothing", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedFixture(client);
      const tdb = tdbFor(db, fx.tenantId);
      await logSearchQuery(db, fx.tenantId, fx.userId, "found one", 3);
      await logSearchQuery(db, fx.tenantId, fx.userId, "found two", 5);
      await logSearchQuery(db, fx.tenantId, fx.userId, "missing one", 0);
      await logSearchQuery(db, fx.tenantId, fx.userId, "missing two", 0);

      const summary = await getSearchSummary(tdb);
      assert.equal(summary.total_searches, 4);
      assert.equal(summary.zero_result_searches, 2);
      assert.equal(summary.zero_result_rate, 50);
      assert.equal(summary.distinct_queries, 4);
      assert.equal(summary.window_days, DEFAULT_WINDOW_DAYS);
    });
  });

  it("reports zeroes rather than dividing by zero on an empty log", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedFixture(client);
      const tdb = tdbFor(db, fx.tenantId);
      const summary = await getSearchSummary(tdb);
      assert.equal(summary.total_searches, 0);
      assert.equal(summary.zero_result_rate, 0);
      assert.deepEqual(await getContentGapQueries(tdb), []);
      assert.deepEqual(await getTopQueries(tdb), []);
    });
  });

  it("never mixes one tenant's searches into another's report", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedFixture(client);
      await logSearchQuery(db, fx.tenantId, fx.userId, "our gap", 0);
      await logSearchQuery(db, fx.tenantId, fx.userId, "our gap", 0);
      // The same query text in the other tenant, so a missing tenant predicate
      // would show up as an inflated count rather than an extra row.
      await logSearchQuery(db, fx.otherTenantId, null, "our gap", 0);
      await logSearchQuery(db, fx.otherTenantId, null, "their gap", 0);

      const mine = await getContentGapQueries(tdbFor(db, fx.tenantId));
      assert.equal(mine.length, 1);
      assert.equal(mine[0]!.query_text, "our gap");
      assert.equal(mine[0]!.search_count, 2, "the other tenant's identical query must not count");

      const theirs = await getContentGapQueries(tdbFor(db, fx.otherTenantId));
      assert.deepEqual(theirs.map((g) => g.query_text).sort(), ["our gap", "their gap"]);
      assert.equal(theirs.find((g) => g.query_text === "our gap")!.search_count, 1);

      assert.equal((await getSearchSummary(tdbFor(db, fx.tenantId))).total_searches, 2);
      assert.equal((await getSearchSummary(tdbFor(db, fx.otherTenantId))).total_searches, 2);
    });
  });
});
