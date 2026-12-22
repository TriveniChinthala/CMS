import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb, truncateAllTenants } from "./helpers/pgTestDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import { withAgentTx, setAgentTenantContext } from "../src/services/agentStudio/agentDb.js";
import {
  ensureAgentToolRegistry,
  loadSeedCatalogRecords,
  RegistrySeedConflictError,
} from "../src/services/agentStudio/toolSeed.js";

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });

const EXPECTED_AGENT_TABLES = [
  "agent_versions",
  "agents",
  "approval_tasks",
  "completion_operations",
  "execution_jobs",
  "execution_logs",
  "execution_results",
  "execution_steps",
  "feature_agent_bindings",
  "model_aliases",
  "outbox_events",
  "processed_events",
  "prompts",
  "tool_registry",
];

describe("Agent Studio Phase A — PostgreSQL Foundation, Seed, Immutability, RLS & Worker Role", () => {
  let t1 = 0;
  let t2 = 0;
  let u1 = 0;
  let u2 = 0;

  before(async () => {
    await ensurePgMigrations(pool);
    await truncateAllTenants(pool);

    const db = makeDb(pool);
    const r1 = await db.get<{ id: number }>(
      "INSERT INTO tenants (name, slug, status) VALUES ('Agent T1', 'agent-t1', 'active') RETURNING id",
    );
    const r2 = await db.get<{ id: number }>(
      "INSERT INTO tenants (name, slug, status) VALUES ('Agent T2', 'agent-t2', 'active') RETURNING id",
    );
    t1 = r1!.id;
    t2 = r2!.id;

    const ur1 = await db.get<{ id: number }>(
      "INSERT INTO users (tenant_id, email, password_hash, name, status) VALUES (?, 'u1@t1.com', 'x', 'U1', 'active') RETURNING id",
      [t1],
    );
    const ur2 = await db.get<{ id: number }>(
      "INSERT INTO users (tenant_id, email, password_hash, name, status) VALUES (?, 'u2@t2.com', 'x', 'U2', 'active') RETURNING id",
      [t2],
    );
    u1 = ur1!.id;
    u2 = ur2!.id;
  });

  after(async () => {
    await pool.query("TRUNCATE TABLE agent.tool_registry CASCADE").catch(() => undefined);
    await truncateAllTenants(pool).catch(() => undefined);
    await pool.end();
    await appPool.end().catch(() => undefined);
  });

  it("creates the full Agent schema including the completion ledger and both scoped CMS views", async () => {
    const tablesRes = await pool.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'agent' AND table_type = 'BASE TABLE' ORDER BY table_name",
    );
    assert.deepEqual(
      tablesRes.rows.map((r) => r.table_name),
      EXPECTED_AGENT_TABLES,
    );

    const viewsRes = await pool.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.views WHERE table_schema = 'agent' ORDER BY table_name",
    );
    assert.deepEqual(
      viewsRes.rows.map((r) => r.table_name),
      ["v_claims", "v_pi_sections"],
    );
    const ledgerScope = await pool.query(`SELECT relrowsecurity, relforcerowsecurity,
      has_table_privilege('agent_worker_role', oid, 'SELECT') AS worker_can_read
      FROM pg_class WHERE oid = 'agent.completion_operations'::regclass`);
    assert.deepEqual(ledgerScope.rows, [{ relrowsecurity: true, relforcerowsecurity: true, worker_can_read: false }]);
  });

  it("idempotently seeds all 11 production tools, excludes human_approval, and rejects metadata drift", async () => {
    await pool.query("TRUNCATE TABLE agent.tool_registry CASCADE");
    const db = makeDb(pool);

    const first = await ensureAgentToolRegistry(db);
    assert.equal(first.discovered.length, 11);
    assert.equal(first.inserted.length, 11);
    assert.equal(first.unchanged.length, 0);
    assert.equal(first.discovered.some((k) => k.startsWith("human_approval@")), false);

    const second = await ensureAgentToolRegistry(db);
    assert.equal(second.inserted.length, 0);
    assert.equal(second.unchanged.length, 11);

    const seedRecords = loadSeedCatalogRecords();
    const drifted = seedRecords.map((r, i) =>
      i === 0 ? { ...r, metadata_sha256: "0".repeat(64) } : r,
    );
    await assert.rejects(
      () => ensureAgentToolRegistry(db, drifted),
      RegistrySeedConflictError,
    );
  });

  it("enforces published agent_versions immutability trigger", async () => {
    const agent = await withAgentTx(t1, async (tx) => {
      const a = await tx.get<{ id: string }>(
        "INSERT INTO agent.agents (tenant_id, slug, name, created_by) VALUES (?, 'imm-agent', 'Imm Agent', ?) RETURNING id",
        [t1, u1],
      );
      const v = await tx.get<{ id: string }>(
        `INSERT INTO agent.agent_versions (
           tenant_id, agent_id, version, status, yaml_spec, spec_json, spec_sha256, published_at, published_by, created_by
         ) VALUES (?, ?, 1, 'published', 'agent: imm-agent', '{}'::jsonb, 'abc', now(), ?, ?) RETURNING id`,
        [t1, a!.id, u1, u1],
      );
      return { agentId: a!.id, versionId: v!.id };
    });

    await assert.rejects(
      () =>
        withAgentTx(t1, (tx) =>
          tx.run("UPDATE agent.agent_versions SET yaml_spec = 'tampered' WHERE id = ?", [agent.versionId]),
        ),
      /immutable/i,
    );

    await assert.rejects(
      () =>
        withAgentTx(t1, (tx) =>
          tx.run("DELETE FROM agent.agent_versions WHERE id = ?", [agent.versionId]),
        ),
      /cannot be deleted/i,
    );

    // Permitted transition: published -> deprecated
    await withAgentTx(t1, (tx) =>
      tx.run("UPDATE agent.agent_versions SET status = 'deprecated' WHERE id = ?", [agent.versionId]),
    );
    const row = await withAgentTx(t1, (tx) =>
      tx.get<{ status: string }>("SELECT status FROM agent.agent_versions WHERE id = ?", [agent.versionId]),
    );
    assert.equal(row?.status, "deprecated");
  });

  it("enforces FORCE ROW LEVEL SECURITY and least-privilege restrictions under agent_worker_role", async () => {
    // Seed claims in tenant 1 and tenant 2
    await pool.query(
      "INSERT INTO public.claims (tenant_id, claim_text, claim_type, approval_status, created_by) VALUES ($1, 'T1 efficacy claim', 'efficacy', 'approved', $2)",
      [t1, u1],
    );
    await pool.query(
      "INSERT INTO public.claims (tenant_id, claim_text, claim_type, approval_status, created_by) VALUES ($1, 'T2 safety claim', 'safety', 'approved', $2)",
      [t2, u2],
    );
    await withAgentTx(t1, (tx) =>
      tx.run(
        "INSERT INTO agent.agents (tenant_id, slug, name, created_by) VALUES (?, 'rls-agent-t1', 'RLS T1', ?)",
        [t1, u1],
      ),
    );
    await withAgentTx(t2, (tx) =>
      tx.run(
        "INSERT INTO agent.agents (tenant_id, slug, name, created_by) VALUES (?, 'rls-agent-t2', 'RLS T2', ?)",
        [t2, u2],
      ),
    );

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE agent_worker_role");

      // Unset tenant context -> 0 rows
      const unsetAgents = await client.query("SELECT id FROM agent.agents");
      assert.equal(unsetAgents.rows.length, 0);
      const unsetClaims = await client.query("SELECT id FROM agent.v_claims");
      assert.equal(unsetClaims.rows.length, 0);

      // Direct public table access denied
      await client.query("SAVEPOINT sp_priv");
      await assert.rejects(() => client.query("SELECT id FROM public.claims"), /permission denied/i);
      await client.query("ROLLBACK TO SAVEPOINT sp_priv");

      await client.query("SAVEPOINT sp_priv2");
      await assert.rejects(() => client.query("SELECT id FROM public.documents"), /permission denied/i);
      await client.query("ROLLBACK TO SAVEPOINT sp_priv2");

      // Scoped to tenant 1 via parameterized set_config
      const txDb = makeDb(client);
      await setAgentTenantContext(txDb, t1);
      const t1Agents = await client.query<{ slug: string }>("SELECT slug FROM agent.agents ORDER BY slug");
      assert.deepEqual(t1Agents.rows.map((r) => r.slug), ["imm-agent", "rls-agent-t1"]);

      const t1Claims = await client.query<{ claim_text: string }>("SELECT claim_text FROM agent.v_claims");
      assert.deepEqual(t1Claims.rows.map((r) => r.claim_text), ["T1 efficacy claim"]);

      // Live pg_trgm similarity check through agent.v_claims
      const trgm = await client.query<{ claim_text: string; sim: number }>(
        "SELECT claim_text, similarity(claim_text, 'T1 efficacy claim') AS sim FROM agent.v_claims",
      );
      assert.equal(trgm.rows.length, 1);
      assert.ok(Number(trgm.rows[0]!.sim) > 0.9);

      // Negative permission: DELETE denied on execution_jobs, UPDATE denied on tool_registry
      await client.query("SAVEPOINT sp_del");
      await assert.rejects(() => client.query("DELETE FROM agent.execution_jobs"), /permission denied/i);
      await client.query("ROLLBACK TO SAVEPOINT sp_del");

      await client.query("SAVEPOINT sp_upd");
      await assert.rejects(() => client.query("UPDATE agent.tool_registry SET is_active = false"), /permission denied/i);
      await client.query("ROLLBACK TO SAVEPOINT sp_upd");

      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  });
});
