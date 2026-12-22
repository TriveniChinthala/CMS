import "./loadTestEnv.js";
import pg from "pg";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  toPgPlaceholders,
  type Db,
  type RunResult,
} from "../../src/db/pg/index.js";
import { TEST_URL } from "./loadTestEnv.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PG_MIGRATIONS_DIR = path.resolve(__dirname, "../../src/db/pg-migrations");

export { TEST_URL };

/** Build a Db facade over a Pool or PoolClient (same contract as src/db/pg). */
export function makeDb(q: pg.Pool | pg.PoolClient): Db {
  return {
    all: async <T>(sql: string, params: unknown[] = []) => {
      const res = await q.query(toPgPlaceholders(sql), params);
      return res.rows as T[];
    },
    get: async <T>(sql: string, params: unknown[] = []) => {
      const res = await q.query(toPgPlaceholders(sql), params);
      return res.rows[0] as T | undefined;
    },
    run: async (sql: string, params: unknown[] = []): Promise<RunResult> => {
      let text = sql;
      // Match src/db/pg/index.ts's qRun: some tables (tenant_settings,
      // mcp_server_config, ...) use tenant_id as the primary key, so a bare
      // `RETURNING id` fails on them — RETURNING * works for both and lets
      // us fall back to tenant_id when there's no id column.
      const wantId = /^\s*insert\b/i.test(sql) && !/\breturning\b/i.test(sql);
      if (wantId) text = `${text.replace(/;\s*$/, "")} RETURNING *`;
      const res = await q.query(toPgPlaceholders(text), params);
      const row = res.rows[0] as Record<string, unknown> | undefined;
      return {
        changes: res.rowCount ?? 0,
        lastInsertRowid: wantId ? (Number(row?.id ?? row?.tenant_id ?? 0) || 0) : 0,
      };
    },
    exec: async (sql: string) => {
      await q.query(sql);
    },
  };
}

export async function ensurePgMigrations(pool: pg.Pool): Promise<void> {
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
    .readdirSync(PG_MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = fs.readFileSync(path.join(PG_MIGRATIONS_DIR, file), "utf8");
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

/**
 * `TRUNCATE TABLE tenants RESTART IDENTITY CASCADE`, retried on deadlock.
 *
 * Every fixture in this suite resets state this way, and the statement needs an
 * AccessExclusiveLock on every table in the FK cascade closure of `tenants` —
 * which is very nearly the whole schema.
 *
 * That collides with DETACHED production work. Several services deliberately
 * fire notifications after their transaction commits and do not await them:
 *
 *   setImmediate(() => { void sendNotification(...) })
 *
 * (see services/approvalCodeRegistry.ts, routes/admin/claims.ts,
 * routes/admin/reference/pi-documents.ts) — and sendNotification itself then
 * voids dispatchWebhookEvent and dispatchPushForEvent. That is correct in
 * production: a mail or webhook outage must never roll back the state change.
 * But it means work can still be running on the APP pool after a test's `await`
 * has returned, holding RowShareLocks for FK checks, while the TEST pool issues
 * the TRUNCATE. Two pools, two lock orders, one deadlock — Postgres picks a
 * victim and that test fails.
 *
 * The race has always been present; it is probabilistic, and it fires more
 * often as the cascade closure grows (migrations 069 and 070 added four tables
 * to it). Retrying on SQLSTATE 40P01 is the right fix at this layer: the
 * detached work is short, the TRUNCATE is idempotent, and the alternative —
 * making production await its own fire-and-forget notifications — would trade
 * a test-harness annoyance for a real regression.
 *
 * Only 40P01 is retried. Any other error is rethrown untouched, so this cannot
 * mask a genuine failure.
 */
export async function truncateAllTenants(
  // Accepts a client as well as a pool: documentEngine.test.ts resets through a
  // checked-out PoolClient so the truncate shares its connection.
  q: pg.Pool | pg.PoolClient,
  attempts = 5,
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await q.query("TRUNCATE TABLE tenants RESTART IDENTITY CASCADE");
      return;
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code !== "40P01" || attempt >= attempts) throw err;
      // Back off a little so the detached work can finish and release its locks.
      await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
    }
  }
}

/** Run fn inside a transaction that always rolls back. */
export async function withRollback<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient, db: Db) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    return await fn(client, makeDb(client));
  } finally {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* ignore */
    }
    client.release();
  }
}
