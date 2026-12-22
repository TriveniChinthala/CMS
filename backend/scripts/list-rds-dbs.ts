import { config } from "../src/config/env";
import pg from "pg";

const u = new URL(config.databaseUrl);
u.pathname = "/postgres";
const pool = new pg.Pool({
  connectionString: u.toString(),
  connectionTimeoutMillis: 10000,
  ssl: config.pg.ssl,
});

try {
  const r = await pool.query(
    "SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname",
  );
  console.log("Available databases on this server:");
  for (const row of r.rows) console.log(" -", row.datname);
} catch (e) {
  console.error("FAIL:", (e as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
