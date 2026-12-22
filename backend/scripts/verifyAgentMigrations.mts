import assert from "node:assert/strict";
import pg from "pg";
const url = new URL(process.env.DATABASE_URL ?? "");
assert.ok(["127.0.0.1", "localhost"].includes(url.hostname));
assert.equal(url.pathname, "/cms_agent_codex_migration_test");
const { runMigrations, db, pool, withTransaction } =
  await import("../src/db/pg/index.js");
const { withAgentTx } = await import("../src/services/agentStudio/agentDb.js");
try {
  await runMigrations();
  const first = await db.get<{ n: number }>(
    "SELECT count(*) AS n FROM migrations",
  );
  await runMigrations();
  assert.deepEqual(await db.get("SELECT count(*) AS n FROM migrations"), first);
  const identity = await db.get(
    "SELECT current_database() AS database,current_setting('server_version') AS version,current_user AS migration_role",
  );
  const tables = await db.all(
    "SELECT tablename FROM pg_tables WHERE schemaname='agent'",
  );
  assert.equal(tables.length, 13);
  const t1 = (await db.get<{ id: number }>(
    "INSERT INTO tenants(name,slug,status) VALUES('RLS one','rls-probe-one','active') RETURNING id",
  ))!.id;
  const t2 = (await db.get<{ id: number }>(
    "INSERT INTO tenants(name,slug,status) VALUES('RLS two','rls-probe-two','active') RETURNING id",
  ))!.id;
  const u = (await db.get<{ id: number }>(
    "INSERT INTO users(tenant_id,email,name,password_hash,status) VALUES(?,'rls@invalid','RLS','x','active') RETURNING id",
    [t1],
  ))!.id;
  await withAgentTx(t1, (tx) =>
    tx.run(
      "INSERT INTO agent.agents(tenant_id,slug,name,created_by) VALUES(?,'app-rls','App RLS',?)",
      [t1, u],
    ),
  );
  await db.exec(
    "CREATE ROLE cms_agent_codex_rls_probe NOLOGIN NOSUPERUSER NOBYPASSRLS",
  );
  try {
    await db.exec(
      "GRANT USAGE ON SCHEMA agent TO cms_agent_codex_rls_probe; GRANT SELECT ON agent.agents TO cms_agent_codex_rls_probe",
    );
    const read = async (tenant: number) =>
      withAgentTx(tenant, async (tx) => {
        await tx.exec("SET LOCAL ROLE cms_agent_codex_rls_probe");
        return tx.all("SELECT id FROM agent.agents");
      });
    assert.equal((await read(t1)).length, 1);
    assert.equal((await read(t2)).length, 0);
    await withTransaction(async (tx) => {
      await tx.exec("SET LOCAL ROLE cms_agent_codex_rls_probe");
      assert.equal((await tx.all("SELECT id FROM agent.agents")).length, 0);
    });
  } finally {
    await db.exec(
      "DROP OWNED BY cms_agent_codex_rls_probe; DROP ROLE cms_agent_codex_rls_probe",
    );
  }
  console.log(
    JSON.stringify(
      {
        identity,
        migrations: first?.n,
        agent_tables: tables.length,
        repeated_runner: "passed",
        non_superuser_app_rls: "passed",
      },
      null,
      2,
    ),
  );
} finally {
  await pool.end();
}
