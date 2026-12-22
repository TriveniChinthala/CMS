// ---------------------------------------------------------------------------
// Append-only triggers (pg-migrations/002, PG port of old SQLite 061) +
// hash-chain behaviour. Runs against the real `wockhardt_test` Postgres
// database (never the app pool) — commits real fixture rows and cleans them
// up explicitly, rather than relying on an uncommitted transaction, because
// backfillAuditChains/chainRow open their OWN connection via db/pg/index.ts's
// pool and would not see rows sitting in an uncommitted transaction on a
// different connection.
//
// Asserts:
//   * UPDATE / DELETE rejected on system_audit_log, esignatures,
//     document_transitions, approval_codes
//   * the two permitted exceptions work: one-time hash backfill on
//     esignatures/document_transitions, status/superseded_at on approval_codes
//   * the audit_guard toggle (seed teardown path) suspends enforcement
//   * chainRow / backfillAuditChains / verifyChain produce a valid chain and
//     verifyChain detects tampering
// ---------------------------------------------------------------------------
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, makeDb } from "./helpers/pgTestDb.js";
import { writeAudit, chainRow, backfillAuditChains, verifyChain } from "../src/services/audit.js";

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4, connectionTimeoutMillis: 3000 });
const db = makeDb(pool);

async function setGuard(enabled: 0 | 1): Promise<void> {
  await pool.query("UPDATE audit_guard SET enabled = $1 WHERE id = 1", [enabled]);
}

interface Fixture {
  tenantId: number;
  userId: number;
  documentId: number;
  documentVersionId: number;
  fromStageId: number;
  toStageId: number;
  transitionId: number;
  templateId: number;
}

async function buildFixture(slug: string): Promise<Fixture> {
  const t = await pool.query("INSERT INTO tenants (name, slug) VALUES ($1,$1) RETURNING id", [slug]);
  const tenantId = t.rows[0].id;
  const u = await pool.query(
    "INSERT INTO users (tenant_id, email, password_hash) VALUES ($1,$2,'x') RETURNING id",
    [tenantId, `${slug}@example.test`],
  );
  const userId = u.rows[0].id;
  const ot = await pool.query(
    "INSERT INTO object_types (tenant_id, name, slug, id_prefix) VALUES ($1,'OT','ot','OT') RETURNING id",
    [tenantId],
  );
  const objectTypeId = ot.rows[0].id;
  const lc = await pool.query(
    "INSERT INTO lifecycles (tenant_id, object_type_id, name, slug) VALUES ($1,$2,'LC','lc') RETURNING id",
    [tenantId, objectTypeId],
  );
  const lifecycleId = lc.rows[0].id;
  const stages = await pool.query(
    "INSERT INTO stages (tenant_id, lifecycle_id, name, slug) VALUES ($1,$2,'From','from'), ($1,$2,'To','to') RETURNING id",
    [tenantId, lifecycleId],
  );
  const [fromStageId, toStageId] = stages.rows.map((r: { id: number }) => r.id);
  const tr = await pool.query(
    "INSERT INTO transitions (tenant_id, lifecycle_id, from_stage_id, to_stage_id, action_label) VALUES ($1,$2,$3,$4,'Go') RETURNING id",
    [tenantId, lifecycleId, fromStageId, toStageId],
  );
  const transitionId = tr.rows[0].id;
  const doc = await pool.query(
    "INSERT INTO documents (tenant_id, object_type_id, lifecycle_id, document_number, title, current_stage_id, created_by) VALUES ($1,$2,$3,'DOC-1','Probe',$4,$5) RETURNING id",
    [tenantId, objectTypeId, lifecycleId, fromStageId, userId],
  );
  const documentId = doc.rows[0].id;
  const dv = await pool.query(
    "INSERT INTO document_versions (tenant_id, document_id, version_number, data_json, created_by) VALUES ($1,$2,1,'{}',$3) RETURNING id",
    [tenantId, documentId, userId],
  );
  const documentVersionId = dv.rows[0].id;
  const tmpl = await pool.query(
    "INSERT INTO approval_code_templates (tenant_id, object_type_id, name, template_string) VALUES ($1,$2,'p','P-{SEQ}') RETURNING id",
    [tenantId, objectTypeId],
  );
  const templateId = tmpl.rows[0].id;

  return { tenantId, userId, documentId, documentVersionId, fromStageId, toStageId, transitionId, templateId };
}

async function cleanupFixture(f: Fixture): Promise<void> {
  // esignatures/document_transitions/approval_codes are append-only —
  // disable the guard for cleanup, same as the app's own seed teardown.
  await setGuard(0);
  try {
    await pool.query("DELETE FROM document_transitions WHERE tenant_id = $1", [f.tenantId]);
    await pool.query("DELETE FROM esignatures WHERE tenant_id = $1", [f.tenantId]);
    await pool.query("DELETE FROM approval_codes WHERE tenant_id = $1", [f.tenantId]);
  } finally {
    await setGuard(1);
  }
  await pool.query("DELETE FROM approval_code_templates WHERE tenant_id = $1", [f.tenantId]);
  await pool.query("DELETE FROM document_versions WHERE tenant_id = $1", [f.tenantId]);
  await pool.query("DELETE FROM documents WHERE tenant_id = $1", [f.tenantId]);
  await pool.query("DELETE FROM transitions WHERE tenant_id = $1", [f.tenantId]);
  await pool.query("DELETE FROM stages WHERE tenant_id = $1", [f.tenantId]);
  await pool.query("DELETE FROM lifecycles WHERE tenant_id = $1", [f.tenantId]);
  await pool.query("DELETE FROM object_types WHERE tenant_id = $1", [f.tenantId]);
  await pool.query("DELETE FROM users WHERE tenant_id = $1", [f.tenantId]);
  await pool.query("DELETE FROM tenants WHERE id = $1", [f.tenantId]);
}

async function insertEsig(f: Fixture): Promise<number> {
  const r = await pool.query(
    `INSERT INTO esignatures (tenant_id, document_id, document_version_id, signer_user_id,
       signer_name_snapshot, signer_email_snapshot, meaning, statement_text, binding_hash, intent)
     VALUES ($1,$2,$3,$4,'Dr X','x@t.com','general','I approve','abc','approve') RETURNING id`,
    [f.tenantId, f.documentId, f.documentVersionId, f.userId],
  );
  return r.rows[0].id;
}

async function insertTransition(f: Fixture): Promise<number> {
  const r = await pool.query(
    `INSERT INTO document_transitions (tenant_id, document_id, document_version_id, transition_id,
       from_stage_id, to_stage_id, performed_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [f.tenantId, f.documentId, f.documentVersionId, f.transitionId, f.fromStageId, f.toStageId, f.userId],
  );
  return r.rows[0].id;
}

describe("append-only enforcement (pg-migrations/002)", () => {
  let f: Fixture;
  before(async () => {
    await ensurePgMigrations(pool);
    f = await buildFixture("audittamper-enf");
  });
  after(async () => {
    await setGuard(1);
    await cleanupFixture(f);
  });

  it("system_audit_log rejects UPDATE and DELETE", async () => {
    const id = await writeAudit(db, { actorType: "user", actorId: f.userId, action: "test" });
    await assert.rejects(pool.query("UPDATE system_audit_log SET action = 'x' WHERE id = $1", [id]), /append-only/);
    await assert.rejects(pool.query("DELETE FROM system_audit_log WHERE id = $1", [id]), /append-only/);
  });

  it("esignatures reject UPDATE/DELETE but allow one-time hash backfill", async () => {
    const id = await insertEsig(f);
    await assert.rejects(pool.query("UPDATE esignatures SET meaning = 'x' WHERE id = $1", [id]), /immutable/);
    await assert.rejects(pool.query("DELETE FROM esignatures WHERE id = $1", [id]), /append-only/);
    // hash backfill allowed while row_hash IS NULL...
    await chainRow(db, "esignatures", id);
    const row = (await pool.query("SELECT prev_hash, row_hash FROM esignatures WHERE id = $1", [id])).rows[0];
    assert.equal(row.prev_hash, "GENESIS");
    assert.ok(row.row_hash);
    // ...but never again once chained
    await assert.rejects(pool.query("UPDATE esignatures SET row_hash = 'evil' WHERE id = $1", [id]), /immutable/);
  });

  it("document_transitions reject UPDATE/DELETE but allow hash backfill", async () => {
    const id = await insertTransition(f);
    await assert.rejects(pool.query("UPDATE document_transitions SET comment = 'x' WHERE id = $1", [id]), /immutable/);
    await assert.rejects(pool.query("DELETE FROM document_transitions WHERE id = $1", [id]), /append-only/);
    await chainRow(db, "document_transitions", id);
    await assert.rejects(pool.query("UPDATE document_transitions SET row_hash = 'evil' WHERE id = $1", [id]), /immutable/);
  });

  it("approval_codes allow only status/superseded_at updates; reject DELETE", async () => {
    await pool.query(
      "INSERT INTO approval_codes (tenant_id, template_id, document_id, code) VALUES ($1,$2,$3,'MED-001')",
      [f.tenantId, f.templateId, f.documentId],
    );
    const id = (await pool.query("SELECT id FROM approval_codes WHERE code = 'MED-001'")).rows[0].id;
    // default status is active
    const st = (await pool.query("SELECT status FROM approval_codes WHERE id = $1", [id])).rows[0];
    assert.equal(st.status, "active");
    // permitted: status/superseded_at
    await pool.query("UPDATE approval_codes SET status = 'superseded', superseded_at = $1 WHERE id = $2", [
      new Date().toISOString(), id,
    ]);
    // rejected: anything else
    await assert.rejects(pool.query("UPDATE approval_codes SET code = 'HACK' WHERE id = $1", [id]), /immutable/);
    await assert.rejects(pool.query("DELETE FROM approval_codes WHERE id = $1", [id]), /cannot be deleted/);
  });

  it("audit_guard=0 suspends enforcement (seed teardown path), 1 restores it", async () => {
    const id = await insertTransition(f);
    await setGuard(0);
    await pool.query("DELETE FROM document_transitions WHERE id = $1", [id]); // allowed
    await setGuard(1);
    const id2 = await insertTransition(f);
    await assert.rejects(pool.query("DELETE FROM document_transitions WHERE id = $1", [id2]), /append-only/);
  });
});

describe("hash chain — backfill + verification", () => {
  it("backfillAuditChains chains rows per tenant in id order; verifyChain passes", async () => {
    const f1 = await buildFixture("audittamper-chain1");
    const f2 = await buildFixture("audittamper-chain2");
    try {
      for (let i = 0; i < 3; i++) await insertEsig(f1);
      await insertEsig(f2); // separate tenant chain
      await backfillAuditChains(db);

      const rows = (await pool.query(
        "SELECT id, prev_hash, row_hash FROM esignatures WHERE tenant_id = $1 ORDER BY id", [f1.tenantId],
      )).rows as Array<{ id: number; prev_hash: string; row_hash: string }>;
      assert.equal(rows[0]!.prev_hash, "GENESIS");
      assert.equal(rows[1]!.prev_hash, rows[0]!.row_hash);
      assert.equal(rows[2]!.prev_hash, rows[1]!.row_hash);
      const t2 = (await pool.query(
        "SELECT prev_hash FROM esignatures WHERE tenant_id = $1", [f2.tenantId],
      )).rows[0];
      assert.equal(t2.prev_hash, "GENESIS"); // chains are per tenant

      assert.deepEqual(await verifyChain(db, "esignatures", f1.tenantId), []);
      assert.deepEqual(await verifyChain(db, "esignatures", f2.tenantId), []);
    } finally {
      await cleanupFixture(f1);
      await cleanupFixture(f2);
    }
  });

  it("rows chained out of order (background chaining race) still form one chain in id order", async () => {
    // writeAudit chains in the background: two rows written together can reach chainRow in either order. Before the
    // catch-up, chaining the later row first linked both to the same predecessor (a fork verifyChain reports).
    const f1 = await buildFixture("audittamper-race");
    try {
      const a = await insertEsig(f1);
      const b = await insertEsig(f1);
      const c = await insertEsig(f1);
      await chainRow(db, "esignatures", c);
      await chainRow(db, "esignatures", a);
      await chainRow(db, "esignatures", b);
      const rows = (await pool.query(
        "SELECT id, prev_hash, row_hash FROM esignatures WHERE tenant_id = $1 ORDER BY id", [f1.tenantId],
      )).rows as Array<{ id: number; prev_hash: string; row_hash: string }>;
      assert.deepEqual(rows.map((r) => r.id), [a, b, c]);
      assert.equal(rows[0]!.prev_hash, "GENESIS");
      assert.equal(rows[1]!.prev_hash, rows[0]!.row_hash);
      assert.equal(rows[2]!.prev_hash, rows[1]!.row_hash);
      assert.deepEqual(await verifyChain(db, "esignatures", f1.tenantId), []);
    } finally {
      await cleanupFixture(f1);
    }
  });

  it("verifyChain detects a tampered row", async () => {
    const f1 = await buildFixture("audittamper-tamper");
    try {
      const a = await insertTransition(f1);
      await insertTransition(f1);
      await backfillAuditChains(db);
      assert.deepEqual(await verifyChain(db, "document_transitions", f1.tenantId), []);
      // tamper via guard bypass (simulating out-of-band DB edit)
      await setGuard(0);
      await pool.query("UPDATE document_transitions SET comment = 'forged' WHERE id = $1", [a]);
      await setGuard(1);
      const bad = await verifyChain(db, "document_transitions", f1.tenantId);
      assert.ok(bad.includes(a));
    } finally {
      await setGuard(1);
      await cleanupFixture(f1);
    }
  });
});

after(async () => {
  await pool.end().catch(() => undefined);
});
