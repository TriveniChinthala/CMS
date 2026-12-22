import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb, type TenantDb } from "../src/db/pg/tenantDb.js";
import {
  MAX_SAVED_SEARCHES_PER_USER,
  SavedSearchValidationError,
  createDocumentSavedSearch,
  deleteDocumentSavedSearch,
  listDocumentSavedSearches,
  normaliseFilters,
  normaliseName,
} from "../src/services/documentSavedSearch.js";

const TENANT_A = 1;
const TENANT_B = 2;

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

interface Fixture {
  tdbA: TenantDb;
  tdbB: TenantDb;
  userA1: number;
  userA2: number;
  userB1: number;
}

/**
 * Retry the truncate. These tests touch nothing that starts background work,
 * but they share one database with the rest of the suite, and a best-effort
 * background query left in flight by an earlier file holds an AccessShareLock
 * that this TRUNCATE's AccessExclusiveLock deadlocks against rather than
 * queueing behind. Retrying is the difference between a deterministic suite and
 * an intermittently red one.
 */
async function resetDb(): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await truncateAllTenants(pool);
      return;
    } catch (e) {
      if (attempt >= 40) throw e;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

async function seedFixture(): Promise<Fixture> {
  await db.run(
    "INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Hetero', 'hetero', 'active')",
    [TENANT_A],
  );
  await db.run(
    "INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Wockhardt', 'wock', 'active')",
    [TENANT_B],
  );
  const tdbA = getTenantDb(db, TENANT_A);
  const tdbB = getTenantDb(db, TENANT_B);

  const mkUser = async (tdb: TenantDb, email: string, name: string) =>
    Number((await tdb.run(
      "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')",
      [email, name],
    )).lastInsertRowid);

  return {
    tdbA, tdbB,
    userA1: await mkUser(tdbA, "a1@h.com", "Anita"),
    userA2: await mkUser(tdbA, "a2@h.com", "Arjun"),
    userB1: await mkUser(tdbB, "b1@w.com", "Bhavna"),
  };
}

async function withFixture<T>(fn: (fx: Fixture) => Promise<T>): Promise<T> {
  await resetDb();
  const fx = await seedFixture();
  try {
    return await fn(fx);
  } finally {
    await resetDb();
  }
}

before(async () => {
  await ensurePgMigrations(pool);
  await resetDb();
});

after(async () => {
  await resetDb();
  await pool.end();
});

const EU_PROMO = {
  q: "glycomet",
  statuses: ["3"],
  contentTypes: ["promotional"],
  brandIds: [7],
  therapyIds: [2],
  countries: ["IN", "AE"],
};

// ---------------------------------------------------------------------------
describe("document saved searches — create / list / delete", () => {
  it("saves a filter set and reads it back unchanged", async () => {
    await withFixture(async (fx) => {
      const saved = await createDocumentSavedSearch(fx.tdbA, fx.userA1, "EU promo queue", normaliseFilters(EU_PROMO));
      assert.ok(saved.id > 0);
      assert.equal(saved.name, "EU promo queue");
      assert.deepEqual(saved.filters, EU_PROMO);

      const list = await listDocumentSavedSearches(fx.tdbA, fx.userA1);
      assert.equal(list.length, 1);
      assert.equal(list[0]!.name, "EU promo queue");
      assert.deepEqual(list[0]!.filters, EU_PROMO);
      assert.ok(list[0]!.created_at, "created_at is populated");
    });
  });

  it("lists a user's own saved searches by name", async () => {
    await withFixture(async (fx) => {
      for (const name of ["Zeta", "Alpha", "Mid"]) {
        await createDocumentSavedSearch(fx.tdbA, fx.userA1, name, normaliseFilters({ q: name }));
      }
      const list = await listDocumentSavedSearches(fx.tdbA, fx.userA1);
      assert.deepEqual(list.map((s) => s.name), ["Alpha", "Mid", "Zeta"]);
    });
  });

  it("deletes one and leaves the rest alone", async () => {
    await withFixture(async (fx) => {
      const keep = await createDocumentSavedSearch(fx.tdbA, fx.userA1, "Keep", normaliseFilters({ q: "k" }));
      const drop = await createDocumentSavedSearch(fx.tdbA, fx.userA1, "Drop", normaliseFilters({ q: "d" }));

      assert.equal(await deleteDocumentSavedSearch(fx.tdbA, fx.userA1, drop.id), 1);
      const list = await listDocumentSavedSearches(fx.tdbA, fx.userA1);
      assert.deepEqual(list.map((s) => s.id), [keep.id]);

      // Deleting it again is a no-op, not an error.
      assert.equal(await deleteDocumentSavedSearch(fx.tdbA, fx.userA1, drop.id), 0);
    });
  });

  it("re-saving under an existing name updates that filter set instead of duplicating it", async () => {
    await withFixture(async (fx) => {
      const first = await createDocumentSavedSearch(
        fx.tdbA, fx.userA1, "My queue", normaliseFilters({ q: "before" }),
      );
      const second = await createDocumentSavedSearch(
        fx.tdbA, fx.userA1, "My queue", normaliseFilters({ q: "after", countries: ["IN"] }),
      );
      assert.equal(second.id, first.id, "same row");
      const list = await listDocumentSavedSearches(fx.tdbA, fx.userA1);
      assert.equal(list.length, 1);
      assert.equal(list[0]!.filters.q, "after");
      assert.deepEqual(list[0]!.filters.countries, ["IN"]);
    });
  });

  it("caps how many a single user can keep", async () => {
    await withFixture(async (fx) => {
      for (let i = 0; i < MAX_SAVED_SEARCHES_PER_USER; i++) {
        await createDocumentSavedSearch(fx.tdbA, fx.userA1, `S${i}`, normaliseFilters({}));
      }
      await assert.rejects(
        () => createDocumentSavedSearch(fx.tdbA, fx.userA1, "one too many", normaliseFilters({})),
        (e: unknown) =>
          e instanceof SavedSearchValidationError && e.code === "too_many_saved_searches",
      );
      // Overwriting an EXISTING name still works at the cap — it adds no row.
      const updated = await createDocumentSavedSearch(
        fx.tdbA, fx.userA1, "S0", normaliseFilters({ q: "updated" }),
      );
      assert.equal(updated.filters.q, "updated");
    });
  });
});

// ---------------------------------------------------------------------------
describe("document saved searches — ownership and tenant isolation", () => {
  it("user A cannot SEE user B's saved search", async () => {
    await withFixture(async (fx) => {
      await createDocumentSavedSearch(fx.tdbA, fx.userA2, "Arjun's private queue", normaliseFilters(EU_PROMO));

      const anitasList = await listDocumentSavedSearches(fx.tdbA, fx.userA1);
      assert.deepEqual(anitasList, [], "another user's saved search is invisible");

      const arjunsList = await listDocumentSavedSearches(fx.tdbA, fx.userA2);
      assert.equal(arjunsList.length, 1);
    });
  });

  it("user A cannot DELETE user B's saved search even with its exact id", async () => {
    await withFixture(async (fx) => {
      const arjuns = await createDocumentSavedSearch(
        fx.tdbA, fx.userA2, "Arjun's private queue", normaliseFilters(EU_PROMO),
      );

      // Anita knows the id and asks for it directly.
      const removed = await deleteDocumentSavedSearch(fx.tdbA, fx.userA1, arjuns.id);
      assert.equal(removed, 0, "the delete matches nothing — the route answers 404");

      // And it is still there for its owner.
      const stillThere = await listDocumentSavedSearches(fx.tdbA, fx.userA2);
      assert.deepEqual(stillThere.map((s) => s.id), [arjuns.id]);
    });
  });

  it("a saved search from tenant A is invisible under tenant B, even with a guessed id", async () => {
    await withFixture(async (fx) => {
      const inA = await createDocumentSavedSearch(
        fx.tdbA, fx.userA1, "Hetero queue", normaliseFilters(EU_PROMO),
      );

      // Same numeric user id and same numeric row id, different tenant.
      const crossTenantList = await listDocumentSavedSearches(fx.tdbB, fx.userA1);
      assert.deepEqual(crossTenantList, [], "tenant B sees nothing of tenant A's");

      const crossTenantDelete = await deleteDocumentSavedSearch(fx.tdbB, fx.userB1, inA.id);
      assert.equal(crossTenantDelete, 0);
      // Belt and braces: guessing the OWNER's user id from the other tenant too.
      assert.equal(await deleteDocumentSavedSearch(fx.tdbB, fx.userA1, inA.id), 0);

      const stillThere = await listDocumentSavedSearches(fx.tdbA, fx.userA1);
      assert.deepEqual(stillThere.map((s) => s.id), [inA.id], "tenant A's row survived");
    });
  });

  it("two tenants can hold same-named saved searches without colliding", async () => {
    await withFixture(async (fx) => {
      await createDocumentSavedSearch(fx.tdbA, fx.userA1, "Shared name", normaliseFilters({ q: "a" }));
      await createDocumentSavedSearch(fx.tdbB, fx.userB1, "Shared name", normaliseFilters({ q: "b" }));

      assert.equal((await listDocumentSavedSearches(fx.tdbA, fx.userA1))[0]!.filters.q, "a");
      assert.equal((await listDocumentSavedSearches(fx.tdbB, fx.userB1))[0]!.filters.q, "b");
    });
  });
});

// ---------------------------------------------------------------------------
describe("document saved searches — input handling", () => {
  it("keeps only the DocumentSearchFilters vocabulary and drops everything else", () => {
    const out = normaliseFilters({
      q: "  glycomet  ",
      statuses: ["3", "3", " ", "4"],
      contentTypes: ["promotional"],
      brandIds: ["7", 8, -1, 0, "abc"],
      therapyIds: [2],
      countries: ["IN"],
      // None of these belong in a saved search.
      page: 3,
      pageSize: 200,
      is_disabled: 0,
      "'; DROP TABLE documents; --": 1,
    });
    assert.deepEqual(out, {
      q: "glycomet",
      statuses: ["3", "4"],
      contentTypes: ["promotional"],
      brandIds: [7, 8],
      therapyIds: [2],
      countries: ["IN"],
    });
    assert.equal("page" in out, false, "paging is not part of a saved search");
  });

  it("tolerates a missing or nonsense filters payload", () => {
    const empty = { q: "", statuses: [], contentTypes: [], brandIds: [], therapyIds: [], countries: [] };
    assert.deepEqual(normaliseFilters(undefined), empty);
    assert.deepEqual(normaliseFilters("not an object"), empty);
    assert.deepEqual(normaliseFilters([1, 2, 3]), empty);
    assert.deepEqual(normaliseFilters({ statuses: "not an array" }), empty);
  });

  it("requires a non-empty name and bounds its length", () => {
    assert.equal(normaliseName("  My queue  "), "My queue");
    assert.throws(() => normaliseName(""), (e: unknown) =>
      e instanceof SavedSearchValidationError && e.code === "name_required");
    assert.throws(() => normaliseName("   "), (e: unknown) =>
      e instanceof SavedSearchValidationError && e.code === "name_required");
    assert.throws(() => normaliseName(123), (e: unknown) =>
      e instanceof SavedSearchValidationError && e.code === "name_required");
    assert.throws(() => normaliseName("x".repeat(101)), (e: unknown) =>
      e instanceof SavedSearchValidationError && e.code === "name_too_long");
  });

  it("stores a filter set containing SQL-ish text as plain data", async () => {
    await withFixture(async (fx) => {
      const nasty = normaliseFilters({ q: "'; DROP TABLE documents; --", countries: ["IN"] });
      const saved = await createDocumentSavedSearch(fx.tdbA, fx.userA1, "Nasty", nasty);
      assert.equal(saved.filters.q, "'; DROP TABLE documents; --");
      // The documents table is very much still here.
      const ok = await fx.tdbA.get<{ n: number }>("SELECT COUNT(*) AS n FROM documents");
      assert.equal(Number(ok!.n), 0);
    });
  });
});
