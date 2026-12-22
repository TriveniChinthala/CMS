import assert from "node:assert/strict";
import fs from "node:fs";
import { mock } from "node:test";
import { PG_MIGRATIONS_DIR } from "../src/lib/appPaths.js";
import { runMigrations, pool, db } from "../src/db/pg/index.js";
const url = new URL(process.env.DATABASE_URL ?? "");
assert.ok(["localhost", "127.0.0.1"].includes(url.hostname));
assert.ok(
  ["/cms_agent_cms_fresh_test", "/cms_agent_cms_upgrade_test"].includes(
    url.pathname,
  ),
);
const upgrade = url.pathname.endsWith("upgrade_test");
try {
  const expectedIndex = process.argv.indexOf("--expected-major");
  if (expectedIndex >= 0) {
    const expected = Number(process.argv[expectedIndex + 1]);
    assert.ok(
      [15, 16].includes(expected),
      "Target compatibility probe must name15 or16",
    );
    const actual = await db.get<{ major: number }>(
      "SELECT current_setting('server_version_num')::integer / 10000 AS major",
    );
    assert.equal(
      actual?.major,
      expected,
      "Target PostgreSQL is unavailable; do not run migrations on another major and claim target compatibility.",
    );
  }

  const exists = await db.get<{ n: number }>(
    "SELECT count(*) AS n FROM pg_tables WHERE schemaname='public' AND tablename='migrations'",
  );
  assert.equal(
    exists?.n,
    0,
    "Use the newly provisioned empty isolated database; never reset an existing database.",
  );
  if (upgrade) {
    const original = fs.readdirSync;
    const patch = mock.method(fs, "readdirSync", ((
      path: unknown,
      ...opts: unknown[]
    ) => {
      const names = (original as Function)(path, ...opts);
      return String(path) === PG_MIGRATIONS_DIR
        ? names.filter((n: string) => n < "200_")
        : names;
    }) as typeof fs.readdirSync);
    try {
      await runMigrations();
    } finally {
      patch.mock.restore();
    }
    assert.equal(
      (
        await db.get<{ n: number }>(
          "SELECT count(*) AS n FROM pg_tables WHERE schemaname='agent'",
        )
      )?.n,
      0,
    );
  }
  await runMigrations();
  const count = await db.get<{ n: number }>(
    "SELECT count(*) AS n FROM migrations",
  );
  await runMigrations();
  assert.deepEqual(await db.get("SELECT count(*) AS n FROM migrations"), count);
  assert.equal(
    (
      await db.get<{ n: number }>(
        "SELECT count(*) AS n FROM pg_tables WHERE schemaname='agent'",
      )
    )?.n,
    13,
  );
  const forced = await db.get<{ n: number }>(
    "SELECT count(*) AS n FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='agent' AND c.relkind='r' AND c.relforcerowsecurity",
  );
  assert.equal(
    forced?.n,
    12,
    "Global tool registry is intentionally unscoped; all tenant tables force RLS",
  );
  for (const n of [
    "fk_job_version_parent",
    "fk_binding_version_parent",
    "uq_agent_version_parent",
  ])
    assert.ok(await db.get("SELECT 1 FROM pg_constraint WHERE conname=?", [n]));
  assert.ok(await db.get("SELECT 1 FROM pg_extension WHERE extname='pg_trgm'"));
  assert.ok(
    await db.get(
      "SELECT 1 FROM pg_trigger WHERE tgname='trg_agent_versions_immutable' OR tgfoid='agent.enforce_published_version_immutability()'::regprocedure",
    ),
  );
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL SESSION AUTHORIZATION agent_worker_role");
    assert.equal(
      (await client.query("SELECT * FROM agent.execution_jobs")).rowCount,
      0,
    );
    for (const sql of [
      "SELECT * FROM public.claims",
      "UPDATE public.pi_sections SET content='forbidden'",
      "DELETE FROM agent.execution_jobs",
    ]) {
      await client.query("SAVEPOINT deny");
      await assert.rejects(() => client.query(sql));
      await client.query("ROLLBACK TO SAVEPOINT deny");
    }
    assert.equal(
      (
        await client.query(
          "SELECT rolbypassrls FROM pg_roles WHERE rolname=current_user",
        )
      ).rows[0].rolbypassrls,
      false,
    );
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
  console.log(
    JSON.stringify(
      {
        scenario: upgrade ? "existing_CMS_upgrade" : "fresh_CMS",
        runtime: await db.get(
          "SELECT current_database() AS database,current_setting('server_version') AS version",
        ),
        migrations: count?.n,
        agent_tables: 13,
        forced_tenant_tables: 12,
        composite_constraints: "passed",
        restricted_worker: "passed",
        extension: "pg_trgm",
        repeat_runner: "passed",
        resolver_proposal_not_applied: !(await db.get(
          "SELECT 1 FROM pg_proc WHERE proname='resolve_worker_request_proposed'",
        )),
      },
      null,
      2,
    ),
  );
} finally {
  await pool.end();
}
