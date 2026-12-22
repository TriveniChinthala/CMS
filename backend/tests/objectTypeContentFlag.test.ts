import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, withRollback } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { getContentTypeScopeForUser } from "../src/services/document.js";

// ---------------------------------------------------------------------------
// CMS-73 — object types carry their own content-type nature.
//
// "Non-promotional" is expressed on two independent axes: the document type
// (content_taxonomy.content_type_flag) and the material class
// (object_types.content_type_flag). The role gate originally covered only the
// first, so a promotional-only user could choose the non-promotional OBJECT
// type, pair it with a promotional DOCUMENT type, and create a WCK-NP document
// whose content_type read 'promotional'.
//
// These tests pin the data-layer half of the fix: the flag exists, is
// constrained, is backfilled for the standard pair, and combines with the role
// scope the way the route relies on. The route's 400/403 responses are exercised
// end-to-end against a running server.
// ---------------------------------------------------------------------------

const pool = new pg.Pool({
  connectionString: TEST_URL,
  max: 4,
  connectionTimeoutMillis: 3000,
});

before(async () => {
  await ensurePgMigrations(pool);
});

after(async () => {
  await pool.end().catch(() => undefined);
});

type Db = ReturnType<typeof makeDb>;
const num = (r: { lastInsertRowid: unknown }) => Number(r.lastInsertRowid);

async function tenantWithRole(db: Db, access: string) {
  const rid = Math.random().toString(36).slice(2, 8);
  const tenantId = num(await db.run(
    "INSERT INTO tenants (name, slug, status) VALUES (?, ?, 'active')",
    [`OT ${rid}`, `ot-${rid}`],
  ));
  const roleId = num(await db.run(
    "INSERT INTO roles (tenant_id, name, slug, description, is_system, content_type_access) VALUES (?, 'R', ?, '', 0, ?)",
    [tenantId, `r-${rid}`, access],
  ));
  const userId = num(await db.run(
    "INSERT INTO users (tenant_id, email, password_hash, name, status) VALUES (?, ?, 'x', 'U', 'active')",
    [tenantId, `u-${rid}@ot.test`],
  ));
  await db.run(
    "INSERT INTO user_roles (tenant_id, user_id, role_id) VALUES (?, ?, ?) RETURNING id",
    [tenantId, userId, roleId],
  );
  return { tenantId, userId, rid };
}

async function objectType(db: Db, tenantId: number, slug: string, flag: string | null) {
  return num(await db.run(
    `INSERT INTO object_types (tenant_id, name, slug, id_prefix, default_expiry_months, sequence_counter, content_type_flag)
     VALUES (?, ?, ?, 'OT', 24, 0, ?)`,
    [tenantId, slug, slug, flag],
  ));
}

describe("object_types.content_type_flag (CMS-73)", () => {
  it("accepts the two valid values and NULL", async () => {
    await withRollback(pool, async (_c, db) => {
      const { tenantId, rid } = await tenantWithRole(db, "both");
      await objectType(db, tenantId, `promo-${rid}`, "promotional");
      await objectType(db, tenantId, `nonpromo-${rid}`, "non_promotional");
      await objectType(db, tenantId, `unclassified-${rid}`, null);
      const rows = await db.all<{ n: number }>(
        "SELECT COUNT(*) AS n FROM object_types WHERE tenant_id = ?", [tenantId],
      );
      assert.equal(Number(rows[0].n), 3);
    });
  });

  it("rejects any other value at the database level", async () => {
    await withRollback(pool, async (_c, db) => {
      const { tenantId, rid } = await tenantWithRole(db, "both");
      await assert.rejects(
        () => objectType(db, tenantId, `bogus-${rid}`, "marketing"),
        /content_type_flag/,
      );
    });
  });

  it("the backfill rule classifies the standard slugs and leaves others alone", async () => {
    // Exercises the migration's UPDATE rule directly. An earlier version of this
    // test read whatever the migration had already produced, which passed
    // vacuously in a database with no seeded object types — worthless. Here the
    // rows are created unclassified and the rule is applied to them.
    await withRollback(pool, async (_c, db) => {
      const { tenantId, rid } = await tenantWithRole(db, "both");
      const nonPromo = await objectType(db, tenantId, "non-promotional-material", null);
      const promo = await objectType(db, tenantId, "promotional-material", null);
      const custom = await objectType(db, tenantId, `bespoke-${rid}`, null);

      // The exact statements from migration 011.
      await db.run(
        "UPDATE object_types SET content_type_flag = 'non_promotional' WHERE content_type_flag IS NULL AND slug = 'non-promotional-material'",
      );
      await db.run(
        "UPDATE object_types SET content_type_flag = 'promotional' WHERE content_type_flag IS NULL AND slug = 'promotional-material'",
      );

      const flagOf = async (id: number) => (await db.get<{ content_type_flag: string | null }>(
        "SELECT content_type_flag FROM object_types WHERE id = ?", [id],
      ))!.content_type_flag;

      assert.equal(await flagOf(nonPromo), "non_promotional");
      assert.equal(await flagOf(promo), "promotional");
      assert.equal(await flagOf(custom), null, "a bespoke object type must stay unclassified");
    });
  });

  it("the backfill never overwrites a flag an admin already set", async () => {
    await withRollback(pool, async (_c, db) => {
      const { tenantId } = await tenantWithRole(db, "both");
      // Deliberately mislabelled by an admin; the migration must not touch it.
      const id = await objectType(db, tenantId, "non-promotional-material", "promotional");
      await db.run(
        "UPDATE object_types SET content_type_flag = 'non_promotional' WHERE content_type_flag IS NULL AND slug = 'non-promotional-material'",
      );
      const row = await db.get<{ content_type_flag: string }>(
        "SELECT content_type_flag FROM object_types WHERE id = ?", [id],
      );
      assert.equal(row!.content_type_flag, "promotional", "IS NULL guard must protect explicit values");
    });
  });

  it("a promotional-only role does not permit the non-promotional object type", async () => {
    await withRollback(pool, async (_c, db) => {
      const { tenantId, userId, rid } = await tenantWithRole(db, "promotional");
      await objectType(db, tenantId, `nonpromo-${rid}`, "non_promotional");
      const tdb = getTenantDb(db, tenantId);
      const scope = await getContentTypeScopeForUser(tdb, userId);
      assert.deepEqual(scope, ["promotional"]);
      // This is the check the create route performs on the object-type axis.
      assert.equal(scope!.includes("non_promotional"), false);
    });
  });

  it("an unclassified object type stays available to a restricted role", async () => {
    await withRollback(pool, async (_c, db) => {
      const { tenantId, userId, rid } = await tenantWithRole(db, "promotional");
      await objectType(db, tenantId, `unclassified-${rid}`, null);
      const tdb = getTenantDb(db, tenantId);
      const scope = await getContentTypeScopeForUser(tdb, userId);
      const rows = await tdb.all<{ id: number }>(
        `SELECT id FROM object_types
          WHERE content_type_flag IS NULL OR content_type_flag IN (${scope!.map(() => "?").join(",")})`,
        scope!,
      );
      assert.equal(rows.length, 1, "NULL flag must not be filtered out");
    });
  });

  it("a 'both' role permits either object type", async () => {
    await withRollback(pool, async (_c, db) => {
      const { tenantId, userId, rid } = await tenantWithRole(db, "both");
      await objectType(db, tenantId, `promo-${rid}`, "promotional");
      await objectType(db, tenantId, `nonpromo-${rid}`, "non_promotional");
      const scope = await getContentTypeScopeForUser(getTenantDb(db, tenantId), userId);
      assert.equal(scope, null, "'both' means unrestricted, so nothing is filtered");
    });
  });
});
