import "./helpers/loadTestEnv.js";
import { it } from "node:test";
import assert from "node:assert/strict";
import app from "../src/app.js";
import { pool, db } from "../src/db/pg/index.js";
import { ensurePgMigrations } from "./helpers/pgTestDb.js";
it("mounts both API prefixes with enough JSON capacity for reviewed agent results and YAML", async () => {
  assert.match(
    new URL(process.env.DATABASE_URL!).pathname,
    /cms_agent_codex_test$/,
  );
  await ensurePgMigrations(pool);
  const floor = (await db.get<{ id: number }>(
    "SELECT COALESCE(max(id),0) AS id FROM system_audit_log",
  ))!.id;
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const url = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  try {
    for (const prefix of ["/api", "/api/v1"])
      for (const path of ["/agent-jobs", "/agent-studio/validate"]) {
        const response = await fetch(url + prefix + path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ synthetic: "x".repeat(200000) }),
        });
        assert.equal(
          response.status,
          401,
          `${prefix}${path} must reach authentication, rather than rejecting a legitimate-sized request at the old 100 KB parser`,
        );
      }
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    const deadline = Date.now() + 3000;
    let audited = 0;
    while (Date.now() < deadline) {
      audited = (await db.get<{ n: number }>(
        "SELECT count(*) AS n FROM system_audit_log WHERE id>? AND row_hash IS NOT NULL",
        [floor],
      ))!.n;
      if (audited >= 4) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(
      audited,
      4,
      "Drain detached request audit work before closing the test pool",
    );
    await pool.end();
  }
});
