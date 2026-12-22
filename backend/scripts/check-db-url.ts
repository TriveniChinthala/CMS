// Quick health check for DATABASE_URL (same SSL/env as the API).
//   pnpm exec tsx scripts/check-db-url.ts
import { config } from "../src/config/env";
import pg from "pg";

function redact(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = "***";
    return u.toString();
  } catch {
    return "(bad url)";
  }
}

const url = config.databaseUrl;
const u = new URL(url);
const isLocal = u.hostname === "localhost" || u.hostname === "127.0.0.1";
const isRds = u.hostname.includes("rds.amazonaws.com");

console.log("=== CONNECTION TARGET ===");
console.log("url     :", redact(url));
console.log("host    :", u.hostname);
console.log("port    :", u.port || "5432");
console.log("db      :", decodeURIComponent(u.pathname.replace(/^\//, "")));
console.log("user    :", u.username);
console.log("target  :", isLocal ? "LOCAL" : isRds ? "AWS RDS / EC2 remote" : "REMOTE");
console.log(
  "PG_SSL  :",
  config.pg.sslEnabled,
  "rejectUnauthorized=",
  config.pg.sslRejectUnauthorized,
);

const pool = new pg.Pool({
  connectionString: url,
  connectionTimeoutMillis: 10000,
  ssl: config.pg.ssl,
});

try {
  const t0 = Date.now();
  const client = await pool.connect();
  const ms = Date.now() - t0;

  const info = await client.query<{
    database: string;
    db_user: string;
    server_ip: string | null;
    server_port: number | null;
    version: string;
  }>(`
    SELECT
      current_database() AS database,
      current_user AS db_user,
      inet_server_addr()::text AS server_ip,
      inet_server_port() AS server_port,
      version() AS version
  `);

  const tables = await client.query<{ n: number }>(`
    SELECT COUNT(*)::int AS n
    FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
  `);

  const migExists = await client.query<{ has_migrations: boolean }>(`
    SELECT EXISTS (
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = 'migrations'
    ) AS has_migrations
  `);

  let migRows: string[] = [];
  if (migExists.rows[0]?.has_migrations) {
    const r = await client.query<{ filename: string }>(
      "SELECT filename FROM migrations ORDER BY filename",
    );
    migRows = r.rows.map((x) => x.filename);
  }

  let users: number | string = "n/a";
  try {
    const ur = await client.query<{ n: number }>("SELECT COUNT(*)::int AS n FROM users");
    users = ur.rows[0].n;
  } catch {
    users = "n/a (no users table)";
  }

  client.release();

  console.log("");
  console.log("=== RESULT: OK ===");
  console.log("connect_ms :", ms);
  console.log("database   :", info.rows[0].database);
  console.log("db_user    :", info.rows[0].db_user);
  console.log("server_ip  :", info.rows[0].server_ip);
  console.log("server_port:", info.rows[0].server_port);
  console.log("version    :", String(info.rows[0].version).split(",")[0]);
  console.log("public_tables:", tables.rows[0].n);
  console.log("users_count:", users);
  console.log(
    "migrations :",
    migRows.length ? migRows.join(", ") : "(none / no migrations table)",
  );

  if (isRds && !config.pg.sslEnabled) {
    console.log("");
    console.log(
      "WARNING: Connected to RDS with PG_SSL=false. Prefer PG_SSL=true for hosted Postgres.",
    );
  }
} catch (e) {
  console.log("");
  console.log("=== RESULT: FAILED ===");
  console.log("error:", (e as Error).message);
  if (isRds && !config.pg.sslEnabled) {
    console.log("hint: set PG_SSL=true in backend/.env and retry");
  }
  if (/no pg_hba|password authentication|ECONNREFUSED|ENOTFOUND|timeout|SSL/i.test((e as Error).message)) {
    console.log("hint: check host/db/user/password, security group, and SSL settings");
  }
  process.exitCode = 1;
} finally {
  await pool.end();
}
