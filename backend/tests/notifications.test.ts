import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TEST_URL } from "./helpers/loadTestEnv.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import {
  pool as appPool,
  toPgPlaceholders,
  type Db,
  type RunResult,
} from "../src/db/pg/index.js";

// Live-PG coverage for the notifications data-access path (converted from
// SQLite). Mirrors the SQL used by src/routes/notifications.ts against a
// scratch `wockhardt_test` database — NEVER the app pool.
//
// If Postgres is unreachable (common in local Windows without matching
// credentials), live cases are skipped; structural tenantDb cases still run.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, "../src/db/pg-migrations");

const pool = new pg.Pool({
  connectionString: TEST_URL,
  max: 4,
  connectionTimeoutMillis: 3000,
});

const NOW_UTC = "to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')";

let pgAvailable = false;
let pgSkipReason = "Postgres unavailable";

function makeDb(q: pg.Pool | pg.PoolClient): Db {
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
      const wantId = /^\s*insert\b/i.test(sql) && !/\breturning\b/i.test(sql);
      if (wantId) text = `${text.replace(/;\s*$/, "")} RETURNING id`;
      const res = await q.query(toPgPlaceholders(text), params);
      return {
        changes: res.rowCount ?? 0,
        lastInsertRowid: wantId ? ((res.rows[0]?.id as number) ?? 0) : 0,
      };
    },
    exec: async (sql: string) => {
      await q.query(sql);
    },
  };
}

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

interface NotificationRow {
  id: number;
  type: string;
  message: string;
  doc_id: number | null;
  read_at: string | null;
  created_at: string;
}

/** Same list/filter SQL as GET /api/notifications. */
async function listNotifications(
  tdb: ReturnType<typeof getTenantDb>,
  userId: number,
  opts: { type?: string | null; unreadOnly?: boolean; limit?: number; offset?: number } = {},
) {
  const type = opts.type ?? null;
  const unreadOnly = opts.unreadOnly ?? false;
  const limit = opts.limit ?? 50;
  const offset = opts.offset ?? 0;

  const where: string[] = ["user_id = ?"];
  const params: unknown[] = [userId];
  if (type) { where.push("type = ?"); params.push(type); }
  if (unreadOnly) { where.push("read_at IS NULL"); }
  const whereSql = where.join(" AND ");

  const rows = await tdb.all<NotificationRow>(
    `SELECT id, type, message, doc_id, read_at, created_at
       FROM in_app_notifications
      WHERE ${whereSql}
      ORDER BY created_at DESC
      LIMIT ${limit} OFFSET ${offset}`,
    params,
  );
  const total = await tdb.get<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt FROM in_app_notifications WHERE ${whereSql}`,
    params,
  );
  const unread = await tdb.get<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt FROM in_app_notifications WHERE user_id = ? AND read_at IS NULL`,
    [userId],
  );
  return {
    notifications: rows,
    unread_count: unread?.cnt ?? 0,
    total: total?.cnt ?? 0,
  };
}

before(async () => {
  try {
    await pool.query("SELECT 1");
    await ensureMigrations();
    pgAvailable = true;
  } catch (err) {
    pgAvailable = false;
    pgSkipReason = `Postgres unavailable (${(err as Error).message}); set WOCKHARDT_TEST_URL to run live cases`;
    console.warn(`[notifications.test] ${pgSkipReason}`);
  }
});

after(async () => {
  await pool.end().catch(() => undefined);
  await appPool.end().catch(() => undefined);
});

describe("notifications tenantDb SQL (structural)", () => {
  it("injects tenant_id and keeps inlined LIMIT/OFFSET", async () => {
    let captured = "";
    const db = {
      all: (sql: string) => {
        captured = sql;
        return Promise.resolve([]);
      },
      get: () => Promise.resolve(undefined),
      run: () => Promise.resolve({ changes: 0, lastInsertRowid: 0 }),
      exec: () => Promise.resolve(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;

    await getTenantDb(db, 42).all(
      `SELECT id, type, message, doc_id, read_at, created_at
         FROM in_app_notifications
        WHERE user_id = ?
        ORDER BY created_at DESC
        LIMIT 25 OFFSET 5`,
      [7],
    );

    // node-sql-parser sqlify quotes identifiers: "tenant_id" = 42
    assert.match(captured, /tenant_id"\s*=\s*42/i);
    assert.match(captured, /LIMIT\s+25/i);
    assert.match(captured, /OFFSET\s+5/i);
    assert.match(captured, /\$1/);
  });

  it("injects tenant_id on read-all / single-read UPDATE shapes", async () => {
    let captured = "";
    const db = {
      all: () => Promise.resolve([]),
      get: () => Promise.resolve(undefined),
      run: (sql: string) => {
        captured = sql;
        return Promise.resolve({ changes: 0, lastInsertRowid: 0 });
      },
      exec: () => Promise.resolve(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;

    await getTenantDb(db, 9).run(
      `UPDATE in_app_notifications
          SET read_at = ${NOW_UTC}
        WHERE user_id = ? AND read_at IS NULL`,
      [1],
    );
    assert.match(captured, /tenant_id"\s*=\s*9/i);
    assert.match(captured, /read_at/i);

    await getTenantDb(db, 9).run(
      `UPDATE in_app_notifications
          SET read_at = ${NOW_UTC}
        WHERE id = ? AND user_id = ? AND read_at IS NULL`,
      [3, 1],
    );
    assert.match(captured, /tenant_id"\s*=\s*9/i);
  });
});

describe("notifications (PG live)", () => {
  it("lists notifications with type/unread filters, read-all, and single read", async (t) => {
    if (!pgAvailable) {
      t.skip(pgSkipReason);
      return;
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const db = makeDb(client);

      const ten = await client.query(
        "INSERT INTO tenants (name, slug, status) VALUES ('notif-a','notif-a','active') RETURNING id",
      );
      const tenantId = ten.rows[0].id as number;
      const u = await client.query(
        "INSERT INTO users (tenant_id, email, password_hash, name, status) VALUES ($1,'a@t.test','x','A','active') RETURNING id",
        [tenantId],
      );
      const userId = u.rows[0].id as number;

      await client.query(
        `INSERT INTO in_app_notifications (tenant_id, user_id, type, message, created_at)
         VALUES
           ($1,$2,'workflow','w1','2026-01-03 00:00:00'),
           ($1,$2,'sla_breach','s1','2026-01-02 00:00:00'),
           ($1,$2,'workflow','w0','2026-01-01 00:00:00')`,
        [tenantId, userId],
      );
      await client.query(
        `UPDATE in_app_notifications SET read_at = '2026-01-01 12:00:00'
          WHERE tenant_id = $1 AND user_id = $2 AND message = 'w0'`,
        [tenantId, userId],
      );

      const tdb = getTenantDb(db, tenantId);

      const all = await listNotifications(tdb, userId);
      assert.equal(all.total, 3);
      assert.equal(all.unread_count, 2);
      assert.equal(all.notifications.length, 3);
      assert.equal(all.notifications[0].message, "w1");

      const byType = await listNotifications(tdb, userId, { type: "workflow" });
      assert.equal(byType.total, 2);
      assert.ok(byType.notifications.every((n) => n.type === "workflow"));

      const unreadOnly = await listNotifications(tdb, userId, { unreadOnly: true });
      assert.equal(unreadOnly.total, 2);
      assert.ok(unreadOnly.notifications.every((n) => n.read_at === null));

      const unreadWorkflow = unreadOnly.notifications.find((n) => n.message === "w1");
      assert.ok(unreadWorkflow);

      await tdb.run(
        `UPDATE in_app_notifications
            SET read_at = ${NOW_UTC}
          WHERE id = ? AND user_id = ? AND read_at IS NULL`,
        [unreadWorkflow!.id, userId],
      );

      const afterOne = await listNotifications(tdb, userId);
      assert.equal(afterOne.unread_count, 1);

      await tdb.run(
        `UPDATE in_app_notifications
            SET read_at = ${NOW_UTC}
          WHERE user_id = ? AND read_at IS NULL`,
        [userId],
      );

      const afterAll = await listNotifications(tdb, userId);
      assert.equal(afterAll.unread_count, 0);
      assert.equal(afterAll.total, 3);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("isolates notifications across tenants", async (t) => {
    if (!pgAvailable) {
      t.skip(pgSkipReason);
      return;
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const db = makeDb(client);

      const tA = await client.query(
        "INSERT INTO tenants (name, slug, status) VALUES ('notif-iso-a','notif-iso-a','active') RETURNING id",
      );
      const tB = await client.query(
        "INSERT INTO tenants (name, slug, status) VALUES ('notif-iso-b','notif-iso-b','active') RETURNING id",
      );
      const tenantA = tA.rows[0].id as number;
      const tenantB = tB.rows[0].id as number;

      const uA = await client.query(
        "INSERT INTO users (tenant_id, email, password_hash, name, status) VALUES ($1,'iso-a@t.test','x','A','active') RETURNING id",
        [tenantA],
      );
      const uB = await client.query(
        "INSERT INTO users (tenant_id, email, password_hash, name, status) VALUES ($1,'iso-b@t.test','x','B','active') RETURNING id",
        [tenantB],
      );
      const userA = uA.rows[0].id as number;
      const userB = uB.rows[0].id as number;

      await client.query(
        `INSERT INTO in_app_notifications (tenant_id, user_id, type, message)
         VALUES ($1,$2,'system','secret-a'), ($3,$4,'system','secret-b')`,
        [tenantA, userA, tenantB, userB],
      );

      const listA = await listNotifications(getTenantDb(db, tenantA), userA);
      const listB = await listNotifications(getTenantDb(db, tenantB), userB);

      assert.equal(listA.total, 1);
      assert.equal(listA.notifications[0].message, "secret-a");
      assert.equal(listB.total, 1);
      assert.equal(listB.notifications[0].message, "secret-b");

      const leaked = await getTenantDb(db, tenantA).get<{ id: number }>(
        "SELECT id FROM in_app_notifications WHERE message = ?",
        ["secret-b"],
      );
      assert.equal(leaked, undefined);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("accepts inlined LIMIT/OFFSET through tenantDb (parameterized LIMIT still avoided)", async (t) => {
    if (!pgAvailable) {
      t.skip(pgSkipReason);
      return;
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const db = makeDb(client);
      const ten = await client.query(
        "INSERT INTO tenants (name, slug, status) VALUES ('notif-lim','notif-lim','active') RETURNING id",
      );
      const tenantId = ten.rows[0].id as number;
      const u = await client.query(
        "INSERT INTO users (tenant_id, email, password_hash, name, status) VALUES ($1,'lim@t.test','x','L','active') RETURNING id",
        [tenantId],
      );
      const userId = u.rows[0].id as number;
      for (let i = 0; i < 5; i++) {
        await client.query(
          `INSERT INTO in_app_notifications (tenant_id, user_id, type, message, created_at)
           VALUES ($1,$2,'system',$3,$4)`,
          [tenantId, userId, `m${i}`, `2026-01-0${i + 1} 00:00:00`],
        );
      }
      const page = await listNotifications(getTenantDb(db, tenantId), userId, {
        limit: 2,
        offset: 1,
      });
      assert.equal(page.notifications.length, 2);
      assert.equal(page.total, 5);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
