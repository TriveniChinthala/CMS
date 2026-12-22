import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, withRollback } from "./helpers/pgTestDb.js";
import { getTenantDb, TENANT_SCOPED_TABLES } from "../src/db/pg/tenantDb.js";
import nodeSqlParser from "node-sql-parser";

const { Parser } = nodeSqlParser;
const PARSE_OPT = { database: "postgresql" } as const;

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

// The AST-based tests below assert against table/column names that aren't part
// of the real schema yet (documents, claim_references, claims). Register them
// as tenant-scoped for the duration of this test file so the injector treats
// them like real tenant tables.
for (const t of ["documents", "claim_references", "claims"]) {
  TENANT_SCOPED_TABLES.add(t);
}

// ---------------------------------------------------------------------------
// Capture harness: a mock Db whose all/get/run record the prepared SQL that
// tenantDb emits. No live database is needed — every assertion checks the
// rewritten SQL structurally (predicate present, correct tenant id, subqueries
// covered), which is exactly the isolation guarantee tenantDb provides.
// ---------------------------------------------------------------------------

function captureDb(): { db: import("../src/db/pg/index.js").Db; last: () => string } {
  let captured = "";
  const db = {
    all: (sql: string) => { captured = sql; return Promise.resolve([]); },
    get: (sql: string) => { captured = sql; return Promise.resolve(undefined); },
    run: (sql: string) => { captured = sql; return Promise.resolve({ changes: 0, lastInsertRowid: 0 }); },
    exec: () => Promise.resolve(),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
  return { db, last: () => captured };
}

async function rewriteAll(sql: string, tenantId: number, params: unknown[] = []): Promise<string> {
  const { db, last } = captureDb();
  await getTenantDb(db, tenantId).all(sql, params);
  return last();
}

async function rewriteRun(sql: string, tenantId: number, params: unknown[] = []): Promise<string> {
  const { db, last } = captureDb();
  await getTenantDb(db, tenantId).run(sql, params);
  return last();
}

// Re-parse rewritten SQL and count tenant_id predicates scoped to a table ref.
// More robust than substring matching against quoted identifiers. Handles the
// PG grammar's column-ref shape ({ column: { expr: { value } } }).
function countTenantPredicates(sql: string, tableRef: string): number {
  const parser = new Parser();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ast: any = parser.astify(sql, PARSE_OPT);
  let n = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function colName(c: any): string | undefined {
    if (c == null) return undefined;
    if (typeof c === "string") return c;
    return c.expr?.value ?? c.value ?? c.column;
  }
  function visit(node: unknown): void {
    if (!node || typeof node !== "object") return;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const x = node as any;
    if (
      x.type === "binary_expr" &&
      x.operator === "=" &&
      x.left?.type === "column_ref" &&
      colName(x.left?.column) === "tenant_id" &&
      (x.left?.table === tableRef || (tableRef === "" && x.left?.table == null))
    ) {
      n++;
    }
    for (const k of Object.keys(x)) {
      const v = x[k];
      if (Array.isArray(v)) for (const item of v) visit(item);
      else if (v && typeof v === "object") visit(v);
    }
  }
  visit(ast);
  return n;
}

// ---------------------------------------------------------------------------
// TENANT_SCOPED_TABLES
// ---------------------------------------------------------------------------

describe("PG TENANT_SCOPED_TABLES", () => {
  it("includes the four core tenant-scoped tables", () => {
    for (const table of ["users", "roles", "user_roles", "permissions"]) {
      assert.ok(
        TENANT_SCOPED_TABLES.has(table),
        `Expected TENANT_SCOPED_TABLES to contain '${table}'`,
      );
    }
  });

  it("includes wockhardt-specific tenant tables absent from the reference", () => {
    for (const table of [
      "divisions", "business_units", "languages", "document_states",
      "in_app_notifications", "tenant_settings", "role_permissions",
    ]) {
      assert.ok(
        TENANT_SCOPED_TABLES.has(table),
        `Expected TENANT_SCOPED_TABLES to contain wockhardt table '${table}'`,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// Basic injection — the tenant predicate carries the wrapper's tenant id and
// preserves any caller-supplied WHERE. Placeholders converted to $n.
// ---------------------------------------------------------------------------

describe("PG getTenantDb — SQL injection", () => {
  it("injects WHERE tenant_id = N on a bare SELECT", async () => {
    const sql = await rewriteAll("SELECT * FROM users", 99);
    assert.equal(countTenantPredicates(sql, "users"), 1, `users predicate missing in: ${sql}`);
    assert.match(sql, /"users"\."tenant_id"\s*=\s*99/, `wrong tenant id in: ${sql}`);
  });

  it("appends AND tenant_id = N when WHERE already exists (placeholder preserved)", async () => {
    const sql = await rewriteAll("SELECT * FROM users WHERE status = ?", 1, ["active"]);
    assert.equal(countTenantPredicates(sql, "users"), 1, `users predicate missing in: ${sql}`);
    // Caller's placeholder survives untouched as $1 (not renumbered/dropped).
    assert.match(sql, /status\s*=\s*\$1/, `original placeholder predicate missing in: ${sql}`);
    assert.match(sql, /"users"\."tenant_id"\s*=\s*1/, `wrong tenant id in: ${sql}`);
  });

  it("carries the correct tenant id per wrapper (no cross-tenant leakage)", async () => {
    const sqlA = await rewriteAll("SELECT * FROM users", 1);
    const sqlB = await rewriteAll("SELECT * FROM users", 2);
    assert.match(sqlA, /"users"\."tenant_id"\s*=\s*1/);
    assert.match(sqlB, /"users"\."tenant_id"\s*=\s*2/);
    assert.doesNotMatch(sqlA, /tenant_id"\s*=\s*2/);
    assert.doesNotMatch(sqlB, /tenant_id"\s*=\s*1/);
  });

  it("scopes COUNT with a quoted alias", async () => {
    const sql = await rewriteAll('SELECT COUNT(*) AS "count" FROM users', 2);
    assert.equal(countTenantPredicates(sql, "users"), 1, `users predicate missing in: ${sql}`);
    assert.match(sql, /"count"/, `quoted alias lost in: ${sql}`);
  });

  it("CRITICAL: placeholder numbering is untouched by predicate injection", async () => {
    const sql = await rewriteAll("SELECT * FROM users WHERE email = ? AND status = ?", 7);
    assert.match(sql, /email\s*=\s*\$1/, `$1 missing/misplaced in: ${sql}`);
    assert.match(sql, /status\s*=\s*\$2/, `$2 missing/misplaced in: ${sql}`);
    assert.doesNotMatch(sql, /\$3/, `injection wrongly introduced $3 in: ${sql}`);
    assert.match(sql, /"users"\."tenant_id"\s*=\s*7/, `tenant literal missing in: ${sql}`);
  });

  it("passthrough (non-scoped table) still converts ? -> $n", async () => {
    const sql = await rewriteAll("SELECT * FROM tenants WHERE slug = ?", 7, ["acme"]);
    assert.match(sql, /slug\s*=\s*\$1/, `placeholder not converted in passthrough: ${sql}`);
  });
});

// ---------------------------------------------------------------------------
// Structural cases — assert the generated SQL contains a tenant predicate
// against the correct table reference at each nesting depth.
// ---------------------------------------------------------------------------

describe("PG AST injector — structural cases", () => {
  it("(a) subquery with its own WHERE: both tables get tenant_id at correct depth", async () => {
    const sql = await rewriteAll(
      "SELECT * FROM documents WHERE id IN (SELECT document_id FROM claim_references WHERE status = 'active')",
      7,
    );
    assert.equal(countTenantPredicates(sql, "documents"), 1, `documents predicate missing in: ${sql}`);
    assert.equal(countTenantPredicates(sql, "claim_references"), 1, `claim_references predicate missing in: ${sql}`);
    assert.match(sql, /status.*=.*'active'/i);
  });

  it("(b) JOIN with aliases: both d and b tenant-filtered using their aliases", async () => {
    const sql = await rewriteAll(
      "SELECT d.id, b.name FROM documents d JOIN brands b ON d.brand_id = b.id",
      7,
    );
    assert.equal(countTenantPredicates(sql, "d"), 1, `d alias predicate missing in: ${sql}`);
    assert.equal(countTenantPredicates(sql, "b"), 1, `b alias predicate missing in: ${sql}`);
    assert.match(sql, /brand_id/);
  });

  it("(b2) LEFT JOIN: outer-joined table's predicate goes in ON, not WHERE (regression: silently became an INNER JOIN)", async () => {
    // documents.current_version_id can be NULL (no version row yet). Before
    // the fix, the tenant predicate for the LEFT-joined table was appended to
    // WHERE, and `v.tenant_id = 7` evaluates to NULL (falsy) when v is all
    // NULL from an unmatched LEFT JOIN — dropping the base `documents` row
    // entirely instead of keeping it with NULL version columns.
    const sql = await rewriteAll(
      "SELECT d.id, v.data_json FROM documents d LEFT JOIN document_versions v ON v.id = d.current_version_id WHERE d.id = 1",
      7,
    );
    const parser = new Parser();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ast: any = parser.astify(sql, PARSE_OPT);
    const joinRef = ast.from.find((r: { as?: string }) => r.as === "v");
    assert.ok(joinRef?.join, "expected v to still be a JOIN ref");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    function colName(c: any): string | undefined {
      if (c == null) return undefined;
      if (typeof c === "string") return c;
      return c.expr?.value ?? c.value ?? c.column;
    }
    function hasVTenantPredicate(node: unknown): boolean {
      if (!node || typeof node !== "object") return false;
      const x = node as { type?: string; operator?: string; left?: { type?: string; table?: string; column?: unknown }; [k: string]: unknown };
      if (x.type === "binary_expr" && x.operator === "=" && x.left?.type === "column_ref" && x.left.table === "v" &&
          colName(x.left.column) === "tenant_id") {
        return true;
      }
      return Object.values(x).some((v) => Array.isArray(v) ? v.some(hasVTenantPredicate) : hasVTenantPredicate(v));
    }

    assert.ok(hasVTenantPredicate(joinRef.on), `v.tenant_id predicate missing from ON clause: ${JSON.stringify(joinRef.on)}`);
    assert.ok(!hasVTenantPredicate(ast.where), `v.tenant_id predicate leaked into WHERE (would break LEFT JOIN semantics): ${JSON.stringify(ast.where)}`);
    assert.equal(countTenantPredicates(sql, "d"), 1, `d predicate missing in: ${sql}`);
  });

  it("(c) UNION: both branches tenant-filtered", async () => {
    const sql = await rewriteAll(
      "SELECT * FROM users WHERE status='active' UNION SELECT * FROM users WHERE status='pending'",
      7,
    );
    assert.equal(countTenantPredicates(sql, "users"), 2, `Expected 2 users-predicates in: ${sql}`);
    assert.match(sql, /UNION/i);
  });

  it("(d) UPDATE with WHERE: tenant_id appended", async () => {
    const sql = await rewriteRun("UPDATE documents SET status='approved' WHERE id=?", 7);
    assert.equal(countTenantPredicates(sql, "documents"), 1, `documents predicate missing in: ${sql}`);
    assert.match(sql, /^UPDATE/i);
  });

  it("(e) DELETE with subquery: both outer and inner tenant-filtered", async () => {
    const sql = await rewriteRun(
      "DELETE FROM claims WHERE id IN (SELECT claim_id FROM claim_references WHERE document_id=?)",
      7,
    );
    assert.equal(countTenantPredicates(sql, "claims"), 1, `claims predicate missing in: ${sql}`);
    assert.equal(countTenantPredicates(sql, "claim_references"), 1, `claim_references predicate missing in: ${sql}`);
    assert.match(sql, /^DELETE/i);
  });
});

// ---------------------------------------------------------------------------
// Live behavior tests — execute against the real PostgreSQL schema.
// ---------------------------------------------------------------------------

describe("PG tenant isolation — live behavior", () => {
  it("filters rows per tenant and preserves tenant_id", async () => {
    await withRollback(pool, async (client) => {
      const db = makeDb(client);

      const tenantAId = await db.run("INSERT INTO tenants (name, slug) VALUES (?, ?)", [
        "Tenant A",
        "tenant-a",
      ]).then((res) => res.lastInsertRowid);
      const tenantBId = await db.run("INSERT INTO tenants (name, slug) VALUES (?, ?)", [
        "Tenant B",
        "tenant-b",
      ]).then((res) => res.lastInsertRowid);

      const insertUser = async (tenantId: number, email: string) => {
        await db.run("INSERT INTO users (tenant_id, email, password_hash) VALUES (?, ?, ?)", [
          tenantId,
          email,
          "hash",
        ]);
      };
      await insertUser(tenantAId, "a1@test.com");
      await insertUser(tenantAId, "a2@test.com");
      await insertUser(tenantBId, "b1@test.com");
      await insertUser(tenantBId, "b2@test.com");
      await insertUser(tenantBId, "b3@test.com");

      const tenantADb = getTenantDb(db, tenantAId);
      const tenantBDb = getTenantDb(db, tenantBId);

      const rowsA = await tenantADb.all<{ tenant_id: number }>("SELECT id, tenant_id FROM users ORDER BY id");
      const rowsB = await tenantBDb.all<{ tenant_id: number }>("SELECT id, tenant_id FROM users ORDER BY id");

      assert.equal(rowsA.length, 2);
      assert.equal(rowsB.length, 3);
      for (const row of rowsA) assert.equal(row.tenant_id, tenantAId);
      for (const row of rowsB) assert.equal(row.tenant_id, tenantBId);
    });
  });

  it("an OR-rooted WHERE never leaks another tenant's rows through the un-scoped branch", async () => {
    await withRollback(pool, async (client) => {
      const db = makeDb(client);
      const tenantAId = await db.run("INSERT INTO tenants (name, slug) VALUES (?, ?)", [
        "Tenant OR-A", "tenant-or-a",
      ]).then((res) => res.lastInsertRowid);
      const tenantBId = await db.run("INSERT INTO tenants (name, slug) VALUES (?, ?)", [
        "Tenant OR-B", "tenant-or-b",
      ]).then((res) => res.lastInsertRowid);

      // Both tenants get an object_type with a NULL content_type_flag — the
      // shape that used to leak (see the structural test above).
      const insertOt = async (tenantId: number, slug: string) =>
        db.run(
          `INSERT INTO object_types (tenant_id, name, slug, id_prefix, default_expiry_months, sequence_counter, content_type_flag)
           VALUES (?, ?, ?, 'OT', 24, 0, NULL)`,
          [tenantId, slug, slug],
        );
      await insertOt(tenantAId, "or-leak-a");
      await insertOt(tenantBId, "or-leak-b");

      const tenantADb = getTenantDb(db, tenantAId);
      const rows = await tenantADb.all<{ id: number }>(
        "SELECT id FROM object_types WHERE content_type_flag IS NULL OR content_type_flag = ?",
        ["promotional"],
      );
      assert.equal(rows.length, 1, "tenant B's NULL-flag object_type must not leak through the OR's left branch");
    });
  });

  it("injects tenant_id into live INSERTs", async () => {
    await withRollback(pool, async (client) => {
      const db = makeDb(client);
      const tenantId = await db.run("INSERT INTO tenants (name, slug) VALUES (?, ?)", [
        "Tenant A",
        "tenant-a",
      ]).then((res) => res.lastInsertRowid);

      await getTenantDb(db, tenantId).run(
        "INSERT INTO users (email, password_hash) VALUES (?, ?)",
        ["inserted@test.com", "hash"],
      );

      const row = await db.get<{ tenant_id: number }>(
        "SELECT tenant_id FROM users WHERE email = ?",
        ["inserted@test.com"],
      );
      assert.ok(row);
      assert.equal(row.tenant_id, tenantId);
    });
  });

  it("updates only the current tenant's rows", async () => {
    await withRollback(pool, async (client) => {
      const db = makeDb(client);

      const tenantAId = await db.run("INSERT INTO tenants (name, slug) VALUES (?, ?)", [
        "Tenant A",
        "tenant-a",
      ]).then((res) => res.lastInsertRowid);
      const tenantBId = await db.run("INSERT INTO tenants (name, slug) VALUES (?, ?)", [
        "Tenant B",
        "tenant-b",
      ]).then((res) => res.lastInsertRowid);

      for (const [tenantId, email] of [
        [tenantAId, "a1@test.com"],
        [tenantAId, "a2@test.com"],
        [tenantBId, "b1@test.com"],
        [tenantBId, "b2@test.com"],
        [tenantBId, "b3@test.com"],
      ] as Array<[number, string]>) {
        await db.run("INSERT INTO users (tenant_id, email, password_hash) VALUES (?, ?, ?)", [
          tenantId,
          email,
          "hash",
        ]);
      }

      const result = await getTenantDb(db, tenantAId).run(
        "UPDATE users SET name = ? WHERE email LIKE ?",
        ["Updated", "%@test.com"],
      );
      assert.equal(result.changes, 2);

      const aRows = await db.all<{ n: number }>(
        "SELECT COUNT(*) AS n FROM users WHERE tenant_id = ? AND name = ?",
        [tenantAId, "Updated"],
      );
      const bRows = await db.all<{ n: number }>(
        "SELECT COUNT(*) AS n FROM users WHERE tenant_id = ? AND name = ?",
        [tenantBId, "Updated"],
      );
      assert.equal(aRows[0]?.n, 2);
      assert.equal(bRows[0]?.n, 0);
    });
  });

  it("deletes only the current tenant's rows", async () => {
    await withRollback(pool, async (client) => {
      const db = makeDb(client);

      const tenantAId = await db.run("INSERT INTO tenants (name, slug) VALUES (?, ?)", [
        "Tenant A",
        "tenant-a",
      ]).then((res) => res.lastInsertRowid);
      const tenantBId = await db.run("INSERT INTO tenants (name, slug) VALUES (?, ?)", [
        "Tenant B",
        "tenant-b",
      ]).then((res) => res.lastInsertRowid);

      for (const [tenantId, email] of [
        [tenantAId, "a1@test.com"],
        [tenantAId, "a2@test.com"],
        [tenantBId, "b1@test.com"],
        [tenantBId, "b2@test.com"],
        [tenantBId, "b3@test.com"],
      ] as Array<[number, string]>) {
        await db.run("INSERT INTO users (tenant_id, email, password_hash) VALUES (?, ?, ?)", [
          tenantId,
          email,
          "hash",
        ]);
      }

      const result = await getTenantDb(db, tenantAId).run(
        "DELETE FROM users WHERE email = ?",
        ["a1@test.com"],
      );
      assert.equal(result.changes, 1);

      const remainingA = await db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM users WHERE tenant_id = ?",
        [tenantAId],
      );
      const remainingB = await db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM users WHERE tenant_id = ?",
        [tenantBId],
      );
      assert.equal(remainingA?.n, 1);
      assert.equal(remainingB?.n, 3);
    });
  });
});

// ---------------------------------------------------------------------------
// Round-trip coverage — every scoped table should rewrite for SELECT/DELETE.
// ---------------------------------------------------------------------------

describe("PG structural round-trip", () => {
  for (const table of Array.from(TENANT_SCOPED_TABLES).sort()) {
    it(`SELECT on '${table}' gets a tenant predicate`, async () => {
      const sql = await rewriteAll(`SELECT * FROM ${table}`, 42);
      assert.equal(countTenantPredicates(sql, table), 1, `no tenant predicate for '${table}' in: ${sql}`);
      assert.match(sql, /tenant_id"\s*=\s*42/i, `tenant literal missing for '${table}' in: ${sql}`);
    });

    it(`DELETE on '${table}' gets a tenant predicate`, async () => {
      const sql = await rewriteRun(`DELETE FROM ${table}`, 42);
      assert.equal(countTenantPredicates(sql, table), 1, `no tenant predicate for '${table}' in: ${sql}`);
      assert.match(sql, /tenant_id"\s*=\s*42/i, `tenant literal missing for '${table}' in: ${sql}`);
    });
  }
});

// ---------------------------------------------------------------------------
// Hardening tests
// ---------------------------------------------------------------------------

describe("PG AST injector — hardening", () => {
  it("REJECTS INSERT into tenant-scoped table that includes tenant_id in the column list", async () => {
    await assert.rejects(
      () => rewriteRun("INSERT INTO users (tenant_id, email, password_hash) VALUES (?, ?, ?)", 1, [2, "x@test.com", "hash"]),
      /must NOT include tenant_id/i,
      "Caller cannot smuggle a different tenant_id into a tenant-scoped INSERT",
    );
  });

  it("INSERT auto-injects tenant_id column + literal value (placeholders preserved)", async () => {
    const sql = await rewriteRun("INSERT INTO users (email, password_hash) VALUES (?, ?)", 1);
    assert.match(sql, /INSERT INTO "users"\s*\(email\s*,\s*password_hash\s*,\s*tenant_id\)/i, `column list not injected in: ${sql}`);
    assert.match(sql, /VALUES\s*\(\$1\s*,\s*\$2\s*,\s*1\)/i, `tenant value/placeholders wrong in: ${sql}`);
  });

  it("UPDATE SET with scalar subquery — inner SELECT is tenant-scoped (no cross-tenant read)", async () => {
    const sql = await rewriteRun(
      "UPDATE users SET name=(SELECT email FROM users WHERE id=?) WHERE id=?",
      7,
    );
    assert.equal(countTenantPredicates(sql, "users"), 2, `Expected 2 users-predicates (outer + inner subquery), got SQL: ${sql}`);
  });

  it("INSERT ... SELECT into tenant-scoped table — inner SELECT scoped AND tenant_id literal appended to projection", async () => {
    const sql = await rewriteRun(
      "INSERT INTO users (email, password_hash) SELECT email, password_hash FROM users WHERE id=?",
      7,
    );
    assert.match(sql, /tenant_id/, "tenant_id should appear in rewritten SQL");
    assert.match(sql, /INSERT INTO "users"\s*\(email\s*,\s*password_hash\s*,\s*tenant_id\)/i);

    const parser = new Parser();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ast: any = parser.astify(sql, PARSE_OPT);
    assert.equal(ast.type, "insert");
    const inner = ast.values;
    assert.equal(inner?.type, "select");
    assert.equal(countTenantPredicates(sql, "users"), 1, `Inner SELECT must have exactly 1 tenant_id predicate. SQL: ${sql}`);
    assert.equal(inner.columns.length, 3, `Inner SELECT projection should be 3 columns (originals + literal tenant_id), got ${inner.columns.length}`);
  });

  it("OR-rooted WHERE clause is parenthesized before ANDing the tenant predicate (no partial-scope leak)", async () => {
    // Regression: andWith() used to produce `existing AND extra` with no
    // parens around `existing`. When `existing` is itself `a OR b`, AND
    // binds tighter than OR, so the naive output `a OR b AND tenant_id = ?`
    // parses as `a OR (b AND tenant_id = ?)` — the tenant predicate then
    // scopes only the right-hand branch, leaking every other tenant's rows
    // through the left-hand branch. Found via objectTypeContentFlag.test.ts
    // (a real `content_type_flag IS NULL OR content_type_flag IN (...)`
    // query) returning another tenant's NULL-flag row.
    const sql = await rewriteAll("SELECT id FROM users WHERE email IS NULL OR email = ?", 5, ["x@test.com"]);
    const parser = new Parser();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ast: any = parser.astify(sql, PARSE_OPT);
    const where = ast.where;
    assert.equal(where?.type, "binary_expr");
    assert.equal(where?.operator, "AND", `top-level WHERE operator must be AND, got: ${sql}`);
    assert.equal(where?.left?.operator, "OR", `left side must be the original OR expression, got: ${sql}`);
    assert.equal(where?.left?.parentheses, true, `original OR expression must be parenthesized, got: ${sql}`);
    assert.equal(countTenantPredicates(sql, "users"), 1, `expected exactly 1 tenant predicate, got SQL: ${sql}`);
  });
});

// ---------------------------------------------------------------------------
// Fail-closed tests — a tenant-scoped table referenced in a statement the
// walker cannot scope must THROW, never run unscoped.
// ---------------------------------------------------------------------------

describe("PG prepareSql — fail closed", () => {
  it("THROWS when a scoped table is referenced but no predicate could be injected", async () => {
    // CREATE TABLE ... AS SELECT is either unparseable or an unhandled type in
    // the PG grammar; either way it must fail closed rather than run unscoped.
    await assert.rejects(
      () => rewriteRun("CREATE TABLE tmp_copy AS SELECT * FROM users"),
      /fail closed|without a tenant_id predicate|unparseable/i,
      "Unhandled statement referencing a scoped table must not run unscoped",
    );
  });

  it("does NOT throw for statements that touch no tenant-scoped table", async () => {
    await assert.doesNotReject(() => rewriteAll("SELECT 1 AS x"));
    await assert.doesNotReject(() => rewriteAll("SELECT * FROM tenants WHERE slug = ?", 7, ["acme"]));
  });

  it("scoped SELECT still rewrites on the happy path", async () => {
    const sql = await rewriteAll("SELECT * FROM users WHERE id = ?", 7, [1]);
    assert.equal(countTenantPredicates(sql, "users"), 1, `users predicate missing in: ${sql}`);
  });

  it("INSERT into a NON-scoped table with a SELECT from a scoped table — inner SELECT gets tenant-scoped", async () => {
    const sql = await rewriteRun(
      "INSERT INTO audit_log (doc_id) SELECT id FROM documents WHERE status = 'approved'",
      7,
    );
    assert.equal(countTenantPredicates(sql, "documents"), 1, `documents predicate missing in: ${sql}`);
  });

  it("INSERT INTO scoped table with scalar subquery in VALUES — subquery gets tenant-scoped", async () => {
    const sql = await rewriteRun(
      "INSERT INTO users (email, password_hash) VALUES (?, (SELECT title FROM documents WHERE id = ?))",
      7,
    );
    assert.equal(countTenantPredicates(sql, "documents"), 1, `documents predicate missing in: ${sql}`);
    assert.match(sql, /tenant_id/);
  });
});
