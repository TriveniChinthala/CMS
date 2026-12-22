// Roadmap #12 — category-based document security.
//
// Deliberately shaped like contentTypeScope.test.ts / divisionScope.test.ts,
// because the feature is deliberately shaped like the scopes those cover.
//
// The cases that matter most are the COMPOSITION ones: a narrowing gate that
// only narrows when it is the only gate is not a security control. So the
// suite pins that category scope denies a document brand scope would have
// allowed, and that it cannot widen anything.
//
// The SQL mirror in services/documentVisibility.ts is a second implementation
// of the same policy — documentVisibility.test.ts already asserts the two
// agree pairwise, so this file tests the policy and that file tests the
// agreement.

import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, withRollback } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import {
  canRead,
  canReadNormal,
  getBrandScopeForUser,
  getCategoryScopeForUser,
} from "../src/services/document.js";
import {
  buildVisibilityPredicate,
  resolveVisibility,
} from "../src/services/documentVisibility.js";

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

type Db = import("../src/db/pg/index.js").Db;

/**
 * A tenant with two categories, two brands, a lifecycle/stage/object type
 * skeleton (documents need real FKs), and a user holding one role whose scope
 * is supplied per test.
 */
async function fixture(db: Db, label: string, scope: Record<string, unknown> | null) {
  const t = await db.run("INSERT INTO tenants (name, slug) VALUES (?, ?)", [
    `Cat ${label}`,
    `cat-${label}-${Math.random().toString(36).slice(2, 10)}`,
  ]);
  const tenantId = Number(t.lastInsertRowid);
  const tdb = getTenantDb(db, tenantId);

  const u = await db.run(
    "INSERT INTO users (tenant_id, email, password_hash, name) VALUES (?, ?, ?, ?)",
    [tenantId, `u-${label}-${tenantId}@cat.test`, "x", "Cat User"],
  );
  const userId = Number(u.lastInsertRowid);

  const r = await db.run(
    "INSERT INTO roles (tenant_id, name, slug, content_type_access) VALUES (?, 'Author', 'author', 'both')",
    [tenantId],
  );
  const roleId = Number(r.lastInsertRowid);
  await db.run(
    "INSERT INTO user_roles (tenant_id, user_id, role_id, scope_json) VALUES (?, ?, ?, ?)",
    [tenantId, userId, roleId, scope === null ? null : JSON.stringify(scope)],
  );

  const catX = await db.run(
    "INSERT INTO document_categories (tenant_id, name) VALUES (?, 'Category X')",
    [tenantId],
  );
  const catY = await db.run(
    "INSERT INTO document_categories (tenant_id, name) VALUES (?, 'Category Y')",
    [tenantId],
  );
  const brandA = await db.run("INSERT INTO brands (tenant_id, name) VALUES (?, 'Brand A')", [tenantId]);

  // Minimal document skeleton. The stage has no permissions and the user is
  // not its owner, so every read below travels the CREATOR path — which is
  // exactly what we want: it isolates the scope gates, since the creator path
  // is the one canReadNormal grants before any role grant is consulted.
  const rid = `${label}-${tenantId}`;
  const ot = await db.run(
    "INSERT INTO object_types (tenant_id, name, slug, id_prefix, default_expiry_months, sequence_counter) VALUES (?, 'Promo', ?, 'CAT', 24, 0)",
    [tenantId, `promo-${rid}`],
  );
  const lc = await db.run(
    "INSERT INTO lifecycles (tenant_id, object_type_id, name, slug, version, is_active) VALUES (?, ?, 'Std', ?, 1, 1)",
    [tenantId, Number(ot.lastInsertRowid), `std-${rid}`],
  );
  const st = await db.run(
    `INSERT INTO stages (tenant_id, lifecycle_id, name, slug, order_index, owner_role_id,
                         layout_x, layout_y, requires_assets_before_entry, requires_claims_before_entry)
     VALUES (?, ?, 'Draft', ?, 1, NULL, 0, 0, 0, 0)`,
    [tenantId, Number(lc.lastInsertRowid), `draft-${rid}`],
  );

  let seq = 0;
  async function makeDoc(opts: { categoryId: number | null; brandId?: number | null }) {
    seq += 1;
    const d = await db.run(
      `INSERT INTO documents
         (tenant_id, object_type_id, lifecycle_id, document_number, title,
          current_stage_id, created_by, brand_id, category_id, content_type,
          created_at, updated_at, needs_re_review, expiry_notified_days,
          is_expired, version_number)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'promotional',
               '2026-01-01 00:00:00', '2026-01-01 00:00:00', 0, 0, 0, 1)`,
      [
        tenantId,
        Number(ot.lastInsertRowid),
        Number(lc.lastInsertRowid),
        `CAT-${rid}-${seq}`,
        `Doc ${seq}`,
        Number(st.lastInsertRowid),
        userId,
        opts.brandId ?? null,
        opts.categoryId,
      ],
    );
    return (await tdb.get<Record<string, unknown>>(
      "SELECT * FROM documents WHERE id = ?",
      [Number(d.lastInsertRowid)],
    ))! as never;
  }

  return {
    tenantId, userId, roleId, tdb,
    catX: Number(catX.lastInsertRowid),
    catY: Number(catY.lastInsertRowid),
    brandA: Number(brandA.lastInsertRowid),
    makeDoc,
  };
}

describe("getCategoryScopeForUser", () => {
  it("returns null for a user with no scope at all", async () => {
    await withRollback(pool, async (_c, db) => {
      const f = await fixture(db, "none", null);
      assert.equal(await getCategoryScopeForUser(f.tdb, f.userId), null);
    });
  });

  it("returns null when the assignment is scoped to BRANDS only", async () => {
    await withRollback(pool, async (_c, db) => {
      const f = await fixture(db, "brandonly", { brand_ids: [1] });
      // Brand scope must not imply category scope — the two are independent.
      assert.notEqual(await getBrandScopeForUser(f.tdb, f.userId), null);
      assert.equal(await getCategoryScopeForUser(f.tdb, f.userId), null);
    });
  });

  it("returns the ids when scoped to categories", async () => {
    await withRollback(pool, async (_c, db) => {
      const f = await fixture(db, "scoped", { category_ids: [] });
      await f.tdb.run("UPDATE user_roles SET scope_json = ? WHERE user_id = ?", [
        JSON.stringify({ category_ids: [7, 9] }),
        f.userId,
      ]);
      assert.deepEqual((await getCategoryScopeForUser(f.tdb, f.userId))!.sort(), [7, 9]);
    });
  });

  it("unions the categories across several role assignments", async () => {
    await withRollback(pool, async (_c, db) => {
      const f = await fixture(db, "union", { category_ids: [1] });
      const r2 = await db.run(
        "INSERT INTO roles (tenant_id, name, slug, content_type_access) VALUES (?, 'Reviewer', 'reviewer', 'both')",
        [f.tenantId],
      );
      await db.run(
        "INSERT INTO user_roles (tenant_id, user_id, role_id, scope_json) VALUES (?, ?, ?, ?)",
        [f.tenantId, f.userId, Number(r2.lastInsertRowid), JSON.stringify({ category_ids: [2] })],
      );
      assert.deepEqual((await getCategoryScopeForUser(f.tdb, f.userId))!.sort(), [1, 2]);
    });
  });

  it("an empty category_ids array still counts as SCOPED (to nothing)", async () => {
    await withRollback(pool, async (_c, db) => {
      const f = await fixture(db, "empty", { category_ids: [] });
      // Documented consequence: the key being present is what makes a user
      // scoped. The admin API refuses to PERSIST this state for exactly that
      // reason; the reader still has to behave predictably if it occurs.
      assert.deepEqual(await getCategoryScopeForUser(f.tdb, f.userId), []);
    });
  });

  it("tolerates malformed scope_json rather than throwing", async () => {
    await withRollback(pool, async (_c, db) => {
      const f = await fixture(db, "malformed", null);
      await f.tdb.run("UPDATE user_roles SET scope_json = ? WHERE user_id = ?", [
        "{not json",
        f.userId,
      ]);
      assert.equal(await getCategoryScopeForUser(f.tdb, f.userId), null);
    });
  });
});

describe("category scope gates reads", () => {
  it("a user scoped to X cannot read a document in Y", async () => {
    await withRollback(pool, async (_c, db) => {
      const f = await fixture(db, "xy", { category_ids: [] });
      await f.tdb.run("UPDATE user_roles SET scope_json = ? WHERE user_id = ?", [
        JSON.stringify({ category_ids: [f.catX] }),
        f.userId,
      ]);
      const inX = await f.makeDoc({ categoryId: f.catX });
      const inY = await f.makeDoc({ categoryId: f.catY });

      assert.equal(await canRead(f.tdb, [f.roleId], inX, f.userId), true);
      assert.equal(await canRead(f.tdb, [f.roleId], inY, f.userId), false);
    });
  });

  it("DENIES a document in Y even though brand scope would allow it", async () => {
    await withRollback(pool, async (_c, db) => {
      const f = await fixture(db, "compose", { category_ids: [] });
      // Scoped to brand A AND category X. The document is in brand A — so the
      // brand gate passes — but in category Y. This is the case the feature
      // exists for: a third gate that genuinely narrows.
      await f.tdb.run("UPDATE user_roles SET scope_json = ? WHERE user_id = ?", [
        JSON.stringify({ brand_ids: [f.brandA], category_ids: [f.catX] }),
        f.userId,
      ]);

      const brandOkCategoryWrong = await f.makeDoc({ categoryId: f.catY, brandId: f.brandA });
      const bothOk = await f.makeDoc({ categoryId: f.catX, brandId: f.brandA });

      assert.equal(
        await canRead(f.tdb, [f.roleId], brandOkCategoryWrong, f.userId),
        false,
        "brand scope alone must not be enough",
      );
      assert.equal(await canRead(f.tdb, [f.roleId], bothOk, f.userId), true);
    });
  });

  it("cannot WIDEN: a category match does not rescue a brand-scope failure", async () => {
    await withRollback(pool, async (_c, db) => {
      const f = await fixture(db, "nowiden", { category_ids: [] });
      await f.tdb.run("UPDATE user_roles SET scope_json = ? WHERE user_id = ?", [
        JSON.stringify({ brand_ids: [f.brandA], category_ids: [f.catX] }),
        f.userId,
      ]);
      // Right category, NO brand — brand scope excludes NULL-brand documents.
      const doc = await f.makeDoc({ categoryId: f.catX, brandId: null });
      assert.equal(await canRead(f.tdb, [f.roleId], doc, f.userId), false);
    });
  });

  it("a scoped user cannot read an UNCATEGORISED document", async () => {
    await withRollback(pool, async (_c, db) => {
      const f = await fixture(db, "nullcat", { category_ids: [] });
      await f.tdb.run("UPDATE user_roles SET scope_json = ? WHERE user_id = ?", [
        JSON.stringify({ category_ids: [f.catX] }),
        f.userId,
      ]);
      const doc = await f.makeDoc({ categoryId: null });
      // Same asymmetry brand DAC has, and deliberate: an uncategorised
      // document has not been cleared for a restricted reader.
      assert.equal(await canRead(f.tdb, [f.roleId], doc, f.userId), false);
    });
  });

  it("UNRESTRICTED users are unaffected — they read every category and none", async () => {
    await withRollback(pool, async (_c, db) => {
      const f = await fixture(db, "unrestricted", null);
      const inX = await f.makeDoc({ categoryId: f.catX });
      const inY = await f.makeDoc({ categoryId: f.catY });
      const uncategorised = await f.makeDoc({ categoryId: null });

      assert.equal(await getCategoryScopeForUser(f.tdb, f.userId), null);
      for (const d of [inX, inY, uncategorised]) {
        assert.equal(await canRead(f.tdb, [f.roleId], d, f.userId), true);
      }
    });
  });

  it("a tenant admin bypasses category scope entirely", async () => {
    await withRollback(pool, async (_c, db) => {
      const f = await fixture(db, "admin", { category_ids: [] });
      const admin = await db.run(
        "INSERT INTO roles (tenant_id, name, slug, content_type_access) VALUES (?, 'Tenant Admin', 'tenant-admin', 'both')",
        [f.tenantId],
      );
      await db.run(
        "INSERT INTO user_roles (tenant_id, user_id, role_id, scope_json) VALUES (?, ?, ?, ?)",
        [f.tenantId, f.userId, Number(admin.lastInsertRowid), JSON.stringify({ category_ids: [f.catX] })],
      );
      const inY = await f.makeDoc({ categoryId: f.catY });

      const roleIds = [f.roleId, Number(admin.lastInsertRowid)];
      // Path 0 lets them see it; canReadNormal — the "would they see it
      // without the bypass" question — still says no.
      assert.equal(await canRead(f.tdb, roleIds, inY, f.userId), true);
      assert.equal(await canReadNormal(f.tdb, roleIds, inY, f.userId), false);
    });
  });
});

describe("category scope in the SQL visibility predicate", () => {
  it("the predicate returns exactly the documents canRead allows", async () => {
    await withRollback(pool, async (_c, db) => {
      const f = await fixture(db, "sql", { category_ids: [] });
      await f.tdb.run("UPDATE user_roles SET scope_json = ? WHERE user_id = ?", [
        JSON.stringify({ category_ids: [f.catX] }),
        f.userId,
      ]);
      const inX = await f.makeDoc({ categoryId: f.catX });
      await f.makeDoc({ categoryId: f.catY });
      await f.makeDoc({ categoryId: null });

      const vis = await resolveVisibility(f.tdb, f.userId, [f.roleId]);
      assert.deepEqual(vis.categoryIds, [f.catX]);

      const { sql, params } = buildVisibilityPredicate(vis, "d");
      const rows = await f.tdb.all<{ id: number }>(
        `SELECT d.id FROM documents d WHERE ${sql} ORDER BY d.id`,
        params,
      );
      assert.deepEqual(
        rows.map((r) => r.id),
        [(inX as unknown as { id: number }).id],
        "only the in-scope document may come back",
      );
    });
  });

  it("an unrestricted user's predicate carries no category clause", async () => {
    await withRollback(pool, async (_c, db) => {
      const f = await fixture(db, "sqlnull", null);
      const vis = await resolveVisibility(f.tdb, f.userId, [f.roleId]);
      assert.equal(vis.categoryIds, null);
      assert.ok(!buildVisibilityPredicate(vis, "d").sql.includes("category_id"));
    });
  });
});

describe("category security — tenant isolation", () => {
  it("categories are not visible across tenants", async () => {
    await withRollback(pool, async (_c, db) => {
      const a = await fixture(db, "iso-a", null);
      const b = await fixture(db, "iso-b", null);

      const seenByB = await b.tdb.get("SELECT id FROM document_categories WHERE id = ?", [a.catX]);
      assert.equal(seenByB, undefined, "tenant B must not see tenant A's category");

      const ownByB = await b.tdb.all<{ id: number }>("SELECT id FROM document_categories");
      assert.deepEqual(ownByB.map((r) => r.id).sort((x, y) => x - y), [b.catX, b.catY]);
    });
  });

  it("a scope naming ANOTHER tenant's category id grants nothing", async () => {
    await withRollback(pool, async (_c, db) => {
      const a = await fixture(db, "cross-a", null);
      const b = await fixture(db, "cross-b", { category_ids: [] });

      // Tenant B's user scoped to tenant A's category id. B's own documents
      // are in B's categories, so nothing may match — and critically, the
      // user must not fall back to "unscoped".
      await b.tdb.run("UPDATE user_roles SET scope_json = ? WHERE user_id = ?", [
        JSON.stringify({ category_ids: [a.catX] }),
        b.userId,
      ]);
      const docInB = await b.makeDoc({ categoryId: b.catX });

      assert.deepEqual(await getCategoryScopeForUser(b.tdb, b.userId), [a.catX]);
      assert.equal(await canRead(b.tdb, [b.roleId], docInB, b.userId), false);
    });
  });

  it("identical category names in two tenants are distinct rows", async () => {
    await withRollback(pool, async (_c, db) => {
      const a = await fixture(db, "name-a", null);
      const b = await fixture(db, "name-b", null);
      const inA = await a.tdb.get<{ id: number }>(
        "SELECT id FROM document_categories WHERE name = 'Category X'",
      );
      const inB = await b.tdb.get<{ id: number }>(
        "SELECT id FROM document_categories WHERE name = 'Category X'",
      );
      assert.ok(inA && inB);
      assert.notEqual(inA!.id, inB!.id);
    });
  });
});
