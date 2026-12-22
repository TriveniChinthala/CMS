import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TEST_URL } from "./helpers/loadTestEnv.js";

// Live-PG test for the append-only / immutability triggers (migration 002,
// the PG port of SQLite migration 061). Runs against a scratch `wockhardt_test`
// database — NEVER the app pool. All mutation attempts run inside a single
// transaction that is always rolled back, using savepoints so a raised
// exception doesn't abort the whole transaction.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, "../src/db/pg-migrations");

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4 });

// Apply any pg-migrations not yet recorded (mirrors src/db/pg/index.ts
// runMigrations, but against the test pool). Idempotent — safe to re-run.
async function ensureMigrations(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS migrations (
      id       integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      filename text UNIQUE NOT NULL,
      run_at   text DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
    );
  `);
  const { rows } = await pool.query("SELECT filename FROM migrations");
  const applied = new Set(rows.map((r: { filename: string }) => r.filename));
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query("INSERT INTO migrations (filename) VALUES ($1)", [file]);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
}

before(async () => {
  await ensureMigrations();
});

after(async () => {
  await pool.end();
});

// Run `sql` inside a savepoint and assert it throws with the expected message.
// Rolls the savepoint back either way so the surrounding transaction stays
// usable and nothing persists.
async function expectReject(
  client: pg.PoolClient,
  sql: string,
  expectedMessage: string,
): Promise<void> {
  await client.query("SAVEPOINT sp");
  try {
    await client.query(sql);
    await client.query("ROLLBACK TO SAVEPOINT sp");
    assert.fail(`Expected rejection but statement succeeded: ${sql}`);
  } catch (err) {
    await client.query("ROLLBACK TO SAVEPOINT sp");
    assert.equal((err as Error).message, expectedMessage);
  }
}

describe("PG append-only triggers (migration 002)", () => {
  it("system_audit_log: insert ok, update rejected, delete rejected", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const ins = await client.query(
        "INSERT INTO system_audit_log (actor_type, action) VALUES ('test','probe') RETURNING id",
      );
      const id = ins.rows[0].id as number;
      assert.ok(id > 0, "insert should succeed");

      await expectReject(
        client,
        `UPDATE system_audit_log SET action='tamper' WHERE id=${id}`,
        "system_audit_log is append-only (updates rejected)",
      );
      await expectReject(
        client,
        `DELETE FROM system_audit_log WHERE id=${id}`,
        "system_audit_log is append-only (deletes rejected)",
      );
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("approval_codes: insert ok, status-only update ok, other update rejected, delete rejected", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const t = await client.query(
        "INSERT INTO tenants (name, slug, status) VALUES ('imm-probe','imm-probe','active') RETURNING id",
      );
      const tenantId = t.rows[0].id as number;
      const ot = await client.query(
        "INSERT INTO object_types (tenant_id, name, slug, id_prefix) VALUES ($1,'ot','ot','OT') RETURNING id",
        [tenantId],
      );
      const otId = ot.rows[0].id as number;
      const tmpl = await client.query(
        "INSERT INTO approval_code_templates (tenant_id, object_type_id, name, template_string) VALUES ($1,$2,'p','P-{SEQ}') RETURNING id",
        [tenantId, otId],
      );
      const tmplId = tmpl.rows[0].id as number;
      const ac = await client.query(
        "INSERT INTO approval_codes (tenant_id, template_id, code) VALUES ($1,$2,'CODE-1') RETURNING id",
        [tenantId, tmplId],
      );
      const acId = ac.rows[0].id as number;
      assert.ok(acId > 0, "insert should succeed");

      // Permitted exception: status / superseded_at transition.
      const upd = await client.query(
        "UPDATE approval_codes SET status='superseded', superseded_at='2026-07-23' WHERE id=$1",
        [acId],
      );
      assert.equal(upd.rowCount, 1, "status-only update should be allowed");

      await expectReject(
        client,
        `UPDATE approval_codes SET code='TAMPERED' WHERE id=${acId}`,
        "approval_codes rows are immutable except status/superseded_at",
      );
      await expectReject(
        client,
        `DELETE FROM approval_codes WHERE id=${acId}`,
        "approval_codes rows cannot be deleted (append-only)",
      );
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("audit_guard toggle: disabling enforcement allows update + delete", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const ins = await client.query(
        "INSERT INTO system_audit_log (actor_type, action) VALUES ('test','probe') RETURNING id",
      );
      const id = ins.rows[0].id as number;
      await client.query("UPDATE audit_guard SET enabled=0 WHERE id=1");
      const upd = await client.query(
        `UPDATE system_audit_log SET action='corrected' WHERE id=${id}`,
      );
      assert.equal(upd.rowCount, 1, "update allowed while guard disabled");
      const del = await client.query(`DELETE FROM system_audit_log WHERE id=${id}`);
      assert.equal(del.rowCount, 1, "delete allowed while guard disabled");
    } finally {
      await client.query("ROLLBACK"); // also reverts the guard flip
      client.release();
    }
  });
});
