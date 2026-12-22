import pg from "pg";
import fs from "node:fs";
import path from "node:path";
import { config } from "../../config/env";
import { logger } from "../../lib/logger";
import { PG_MIGRATIONS_DIR } from "../../lib/appPaths";

// src/db/pg-migrations under tsx, backend/pg-migrations from the bundle.
const MIGRATIONS_DIR = PG_MIGRATIONS_DIR;

// COUNT(*)/SUM come back as int8/numeric strings by default — the app compares
// them as numbers everywhere.
pg.types.setTypeParser(20, (v) => parseInt(v, 10));
pg.types.setTypeParser(1700, (v) => parseFloat(v));

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: config.pg.maxConnections,
  idleTimeoutMillis: config.pg.idleTimeoutMs,
  connectionTimeoutMillis: config.pg.connectionTimeoutMs,
  ssl: config.pg.ssl,
  allowExitOnIdle: true,
});

pool.on("error", (err) => {
  logger.error({ err }, "Unexpected idle PG client error");
});

export interface RunResult {
  changes: number;
  lastInsertRowid: number;
}

type Queryable = pg.Pool | pg.PoolClient;

// Convert better-sqlite3-style `?` placeholders to `$1..$n`, skipping quoted
// strings.
export function toPgPlaceholders(sql: string): string {
  let out = "";
  let n = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    if (ch === "?" && !inSingle && !inDouble) out += `$${++n}`;
    else out += ch;
  }
  return out;
}

function isInsert(sql: string): boolean {
  return /^\s*insert\b/i.test(sql);
}
function hasReturning(sql: string): boolean {
  return /\breturning\b/i.test(sql);
}

export function normalizeMigrationSqlForPostgres(sql: string): string {
  let normalized = sql.replace(/\bcreate\s+table\b(?!\s+if\s+not\s+exists)/gi, "CREATE TABLE IF NOT EXISTS");
  normalized = normalized.replace(/\bcreate\s+(unique\s+)?index\b(?!\s+if\s+not\s+exists)/gi, (_match, unique = "") => `CREATE ${unique}INDEX IF NOT EXISTS`);
  normalized = normalized.replace(/\bcreate\s+trigger\s+([a-zA-Z0-9_]+)\b/gi, (_match, triggerName) => {
    const tableMatch = normalized.slice(normalized.indexOf(_match) + _match.length).match(/\bon\s+([a-zA-Z0-9_.]+)\b/i);
    if (!tableMatch) return _match;
    return `DROP TRIGGER IF EXISTS ${triggerName} ON ${tableMatch[1]};\nCREATE TRIGGER ${triggerName}`;
  });
  return normalized;
}

async function qAll<T>(q: Queryable, sql: string, params: unknown[]): Promise<T[]> {
  const res = await q.query(toPgPlaceholders(sql), params);
  return res.rows as T[];
}

async function qGet<T>(q: Queryable, sql: string, params: unknown[]): Promise<T | undefined> {
  const res = await q.query(toPgPlaceholders(sql), params);
  return res.rows[0] as T | undefined;
}

async function qRun(q: Queryable, sql: string, params: unknown[]): Promise<RunResult> {
  let text = sql;
  // Emulate better-sqlite3's lastInsertRowid. Most tables use an identity `id`,
  // but a few (tenant_settings, tenant_sso_settings, tenant_s3_settings) use
  // tenant_id as the primary key — so RETURNING id would fail. RETURNING *
  // works for both; prefer id, then tenant_id.
  const wantId = isInsert(sql) && !hasReturning(sql);
  if (wantId) text = `${text.replace(/;\s*$/, "")} RETURNING *`;
  const res = await q.query(toPgPlaceholders(text), params);
  const row = res.rows[0] as Record<string, unknown> | undefined;
  const lastInsertRowid = wantId
    ? Number(row?.id ?? row?.tenant_id ?? 0) || 0
    : 0;
  return {
    changes: res.rowCount ?? 0,
    lastInsertRowid,
  };
}

export interface Db {
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  get<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | undefined>;
  run(sql: string, params?: unknown[]): Promise<RunResult>;
  exec(sql: string): Promise<void>;
}

function makeDb(q: Queryable): Db {
  return {
    all: (sql, params = []) => qAll(q, sql, params),
    get: (sql, params = []) => qGet(q, sql, params),
    run: (sql, params = []) => qRun(q, sql, params),
    exec: async (sql) => {
      await q.query(sql);
    },
  };
}

export const db: Db = makeDb(pool);

export async function withTransaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(makeDb(client));
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function runMigrations(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS migrations (
      id        integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      filename  text UNIQUE NOT NULL,
      run_at    text DEFAULT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
    );
  `);
  const appliedRes = await pool.query("SELECT filename FROM migrations");
  const applied = new Set(appliedRes.rows.map((r: { filename: string }) => r.filename));
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  let ranCount = 0;
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
    const normalizedSql = normalizeMigrationSqlForPostgres(sql);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(normalizedSql);
      await client.query("INSERT INTO migrations (filename) VALUES ($1)", [file]);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
    logger.info({ migration: file }, "Migration applied");
    ranCount++;
  }
  logger.info(ranCount === 0 ? "No new migrations to run" : { count: ranCount }, "Migrations complete");
}

/** A maintenance restart may serve only a database that already has this schema. */
export async function assertCmsSchemaCurrent(): Promise<void> {
  const applied = await pool.query<{ filename: string }>("SELECT filename FROM migrations");
  const names = new Set(applied.rows.map(({ filename }) => filename));
  const pending = fs.readdirSync(MIGRATIONS_DIR).filter((file) => file.endsWith(".sql") && !names.has(file));
  if (pending.length) throw new Error(`CMS schema requires an approved migration: ${pending.join(", ")}`);
}
