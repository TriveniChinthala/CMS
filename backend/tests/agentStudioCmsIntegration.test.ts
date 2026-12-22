import { Readable } from "node:stream";
import fs from "node:fs";
import { config } from "../src/config/env.js";
import {
  getDriverForAsset,
  type StorageDriver,
} from "../src/services/storageConfig.js";
import { captureAgentSourceSha256 } from "../src/services/agentStudio/sourceIdentity.js";
import { agentRuntimeReadiness } from "../src/services/agentStudio/runtimeConfig.js";
import { prepareAuthorizedFeatureAgentBridge } from "../src/services/agentStudio/featureBridge.js";
import { setFeatureBinding } from "../src/services/agentStudio/bindings.js";
import { getAgentCapabilities } from "../src/services/agentStudio/permissions.js";
import authRouter from "../src/routes/auth.js";
import {
  createModelAlias,
  createPrompt,
} from "../src/services/agentStudio/modelsAndPrompts.js";
import {
  encryptS3Secret,
  invalidateStorageDriverCache,
} from "../src/services/storageConfig.js";
import { startAgentRuntime } from "../src/services/agentStudio/runtime.js";
import { prepareFeatureAgentBridge } from "../src/services/agentStudio/featureBridge.js";
import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import pg from "pg";
import express from "express";
import http from "node:http";
import {
  TEST_URL,
  ensurePgMigrations,
  truncateAllTenants,
} from "./helpers/pgTestDb.js";
import { pool as appPool, db } from "../src/db/pg/index.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { withAgentTx } from "../src/services/agentStudio/agentDb.js";
import { ensureAgentToolRegistry } from "../src/services/agentStudio/toolSeed.js";
import {
  createAgent,
  createDraftVersion,
  publishAgentVersion,
} from "../src/services/agentStudio/agents.js";
import { createAgentJob } from "../src/services/agentStudio/jobs.js";
import { FakeSqsAdapter } from "../src/services/agentStudio/sqsAdapter.js";
import { dispatchAgentOutbox } from "../src/services/agentStudio/outboxDispatcher.js";
import { consumeAgentResponses } from "../src/services/agentStudio/responseConsumer.js";
import { generateWorkflowDraft } from "../src/services/agentStudio/nlGenerator.js";
import { AiUnavailableError } from "../src/services/aiClient.js";
import { assertArtifactKey } from "../src/services/agentStudio/artifacts.js";
import jobsRouter from "../src/routes/agentJobs.js";
import approvalsRouter from "../src/routes/agentApprovals.js";
import studioRouter from "../src/routes/agentStudio.js";
const pool = new pg.Pool({ connectionString: TEST_URL, max: 4 });
let tenant = 0,
  other = 0,
  user = 0,
  viewer = 0,
  doc = 0,
  pi = 0,
  brand = 0,
  role = 0,
  versionId = "",
  server: http.Server,
  url = "";
let actor = { userId: 0, tenantId: 0 };
const checksum = "a".repeat(64);
const yaml = () => `agent: dynamic-agent
schema_version: 1
version: 1
trigger:
  type: manual
  feature: standalone
inputs:
  query: string
steps:
  - id: extract
    type: coverage_validator
    tool_version: "1.0.0"
    input:
      document_id: \${inputs.query}
      page_count: 1
outputs:
  document: \${extract.output.document_id}
`;
const scoped = () => getTenantDb(db, tenant);
async function job(extra: Record<string, unknown> = {}) {
  return (
    await createAgentJob(scoped(), tenant, user, {
      agent_version_id: versionId,
      inputs: { query: "synthetic" },
      ...extra,
    })
  ).job;
}
async function enqueueDone(
  q: FakeSqsAdapter,
  id: string,
  eventId = crypto.randomUUID(),
) {
  await pool.query(
    `INSERT INTO agent.outbox_events(id,tenant_id,job_id,queue,event_type,payload) VALUES($1,$2,$3,'agent-responses','done',$4::jsonb) ON CONFLICT DO NOTHING`,
    [
      eventId,
      tenant,
      id,
      JSON.stringify({ event_id: eventId, job_id: id, type: "done" }),
    ],
  );
  await q.sendMessage("responses", {
    event_id: eventId,
    job_id: id,
    type: "done",
  });
  return eventId;
}
async function finish(id: string, outcome = "COMPLETED", consume = true) {
  await withAgentTx(tenant, async (tx) => {
    await tx.run(
      `UPDATE agent.execution_jobs SET status='COMPLETING' WHERE id=? AND tenant_id=?`,
      [id, tenant],
    );
    const payload = {
      status: "draft_payload_only",
      import_executed: false,
      overall_eligibility: "eligible",
      drafts: ["one", "bad"].map((claim_id) => ({
        claim_id,
        import_eligibility: "eligible",
        blocking_reasons: [],
        pending_reasons: [],
        draft: {
          brandId: brand,
          moleculeId: null,
          indicationId: null,
          name: "Synthetic",
          textVariations: [],
        },
      })),
      sections: [
        { section_id: "s1", title: "Indications", content: "Synthetic text" },
      ],
    };
    await tx.run(
      `INSERT INTO agent.execution_results(tenant_id,job_id,outcome,result_payload,result_sha256) VALUES(?,?,?,?::jsonb,?)`,
      [tenant, id, outcome, JSON.stringify(payload), checksum],
    );
  });
  const q = new FakeSqsAdapter();
  const event = await enqueueDone(q, id);
  if (consume) await consumeAgentResponses(q, "responses", [tenant]);
  return { q, event };
}

async function api(method: string, path: string, body?: unknown) {
  const r = await fetch(url + path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json()) as any };
}
describe("CMS integration milestone with controlled storage and worker fixtures", () => {
  before(async () => {
  // Job submission now requires a configured queue runtime (HTTP 503 otherwise).
  // Declare a syntactically valid one; the runtime is never started here and no
  // queue is contacted: dispatch in these tests uses injected senders.
  const queueBase = "http://127.0.0.1:1";
  Object.assign(config.agentStudio, {
    isolatedAwsEndpoint: queueBase,
    requestsQueueUrl: `${queueBase}/000000000000/test-requests`,
    responsesQueueUrl: `${queueBase}/000000000000/test-responses`,
    sqsRegion: "us-east-1",
    artifactsPrefix: "agent-artifacts/",
    pinS3Versions: true,
  });
    assert.match(
      new URL(TEST_URL).pathname,
      /cms_agent_cms_integration_test$/,
      "This suite requires the isolated Codex database",
    );
    await ensurePgMigrations(pool);
    await truncateAllTenants(pool);
    await ensureAgentToolRegistry(db);
    tenant = (
      await pool.query(
        `INSERT INTO tenants(name,slug,status) VALUES('Codex','codex','active') RETURNING id`,
      )
    ).rows[0].id;
    other = (
      await pool.query(
        `INSERT INTO tenants(name,slug,status) VALUES('Other','codex-other','active') RETURNING id`,
      )
    ).rows[0].id;
    const tdb = scoped();
    const id = async (s: string, p: unknown[] = []) =>
      Number((await tdb.run(s, p)).lastInsertRowid);
    role = await id(
      `INSERT INTO roles(name,slug,is_system,content_type_access) VALUES('Admin','tenant-admin',1,'both')`,
    );
    const vrole = await id(
      `INSERT INTO roles(name,slug,is_system) VALUES('Stakeholder','stakeholder',0)`,
    );
    user = await id(
      `INSERT INTO users(email,name,password_hash,status) VALUES('agent-test@invalid','Admin','x','active')`,
    );
    viewer = await id(
      `INSERT INTO users(email,name,password_hash,status) VALUES('viewer-test@invalid','Viewer','x','active')`,
    );
    await tdb.run("INSERT INTO user_roles(user_id,role_id) VALUES(?,?)", [
      user,
      role,
    ]);
    await tdb.run("INSERT INTO user_roles(user_id,role_id) VALUES(?,?)", [
      viewer,
      vrole,
    ]);
    brand = await id(`INSERT INTO brands(name) VALUES('Synthetic')`);
    const ot = await id(
      `INSERT INTO object_types(name,slug,id_prefix) VALUES('Synthetic','synthetic','SYN')`,
    );
    const lc = await id(
      `INSERT INTO lifecycles(object_type_id,name,slug,is_active) VALUES(?,'Default','default',1)`,
      [ot],
    );
    const st = await id(
      `INSERT INTO stages(lifecycle_id,name,slug,order_index,owner_role_id) VALUES(?,'Draft','draft',0,?)`,
      [lc, role],
    );
    doc = await id(
      `INSERT INTO documents(object_type_id,lifecycle_id,document_number,title,current_stage_id,created_by,brand_id,content_type) VALUES(?,?,'SYN-1','Synthetic',?,?,?,'promotional')`,
      [ot, lc, st, user, brand],
    );
    pi = await id(
      `INSERT INTO pi_documents(brand_id,version,status) VALUES(?,'1','active')`,
      [brand],
    );
    const agent = await createAgent(tenant, user, {
      slug: "dynamic-agent",
      name: "Dynamic",
    });
    const version = await createDraftVersion(tenant, user, agent.id, {
      yaml_spec: yaml(),
    });
    versionId = version.id;
    await publishAgentVersion(tenant, user, agent.id, version.id);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).session = {
        userType: actor.userId ? "user" : undefined,
        userId: actor.userId,
        tenantId: actor.tenantId,
        passwordChangedAt: null,
        destroy: (cb: () => void) => cb(),
      };
      (req as any).log = { error() {}, warn() {}, info() {} };
      next();
    });
    app.use("/api", authRouter);
    app.use("/jobs", jobsRouter);
    app.use("/approvals", approvalsRouter);
    app.use("/studio", studioRouter);
    app.use((err: any, _req: any, res: any, _next: any) => {
      res.status(500).json({ error: err.message });
    });
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = "http://127.0.0.1:" + (server.address() as any).port;
    actor = { userId: user, tenantId: tenant };
  });
  after(async () => {
    if (server) await new Promise<void>((r) => server.close(() => r()));
    await truncateAllTenants(pool);
    await pool.end();
    await appPool.end();
  });

  let fileVersion = "",
    asset = 0,
    lastJob = "";
  let documentVersion = 0;
  let objectVersion = "fixture-version-one";
  let bytes = Buffer.from("%PDF synthetic version one");
  it("publishes the exact canonical PDF Reader fixture without requiring AI/approval", async () => {
    assert.equal(config.agentStudio.verifySourceSha256, true);
    await scoped().run(
      `INSERT INTO tenant_s3_settings(bucket_name,region,path_prefix,access_key_id,secret_access_key_enc,enabled) VALUES('synthetic-bucket','us-east-1','tenant-prefix/','synthetic-test-key',?,0)`,
      [encryptS3Secret("synthetic-test-only")],
    );
    invalidateStorageDriverCache(tenant);
    const driver = await getDriverForAsset(tenant, scoped(), "s3");
    driver.getSourceVersion = async () => ({ s3_version_id: objectVersion, size_bytes: bytes.length });
    driver.readSourceVersionStream = async (_path, version) => {
      assert.equal(version, objectVersion);
      return Readable.from([bytes]);
    };
    documentVersion = Number((await scoped().run(
      "INSERT INTO document_versions(document_id,version_number,data_json,created_by) VALUES(?,1,'{}',?)",
      [doc, user],
    )).lastInsertRowid);
    await scoped().run("UPDATE documents SET current_version_id=? WHERE id=?", [documentVersion, doc]);
    asset = Number(
      (
        await scoped().run(
          `INSERT INTO assets(document_id,document_version_id,file_name,mime_type,file_path,file_size,storage_provider) VALUES(?,?,'fixture.pdf','application/pdf',?,?,'s3')`,
          [doc, documentVersion, `${tenant}/${doc}/fixture.pdf`, bytes.length],
        )
      ).lastInsertRowid,
    );
    const a = await createAgent(tenant, user, {
      slug: "pdf-reader-smoke",
      name: "PDF Reader transport smoke",
    });
    const source = fs.readFileSync(
      new URL("../integration-fixtures/pdf-reader-smoke.yaml", import.meta.url),
      "utf8",
    );
    const v = await createDraftVersion(tenant, user, a.id, {
      yaml_spec: source,
    });
    await publishAgentVersion(tenant, user, a.id, v.id);
    fileVersion = v.id;
    const tools = (await api("GET", "/studio/tools")).body.tools;
    assert.equal(tools.length, 11);
    assert.ok(
      tools.some((t: any) => t.name === "pdf_extract" && t.version === "2.0.0"),
    );
    assert.ok(!tools.some((t: any) => t.name === "human_approval"));
  });
  it("validates the existing shared two-tool PI fixture without executing it", async()=>{
    const source=fs.readFileSync(new URL("../integration-fixtures/pi-two-tools.yaml",import.meta.url),"utf8");
    const r=await api("POST","/studio/validate",{yaml_spec:source,require_tool_version:true});assert.equal(r.status,200);assert.equal(r.body.valid,true,JSON.stringify(r.body));
  });
  it("submits an authorized file via HTTP202, pins checksum/tool revision and deduplicates", async () => {
    const input = {
      agent_version_id: fileVersion,
      idempotency_key: "pdf-intent",
      document_id: doc,
      inputs: { file: { asset_id: asset } },
    };
    const r = await api("POST", "/jobs", input);
    assert.equal(r.status, 202);
    lastJob = r.body.job.id;
    const again = await api("POST", "/jobs", input);
    assert.equal(again.status, 202);
    assert.equal(again.body.deduplicated, true);
    assert.equal(again.body.job.id, lastJob);
    const j = r.body.job;
    assert.equal(j.agent_version_id, fileVersion);
    assert.equal(
      j.input_manifest.inputs.file.sha256,
      crypto.createHash("sha256").update(bytes).digest("hex"),
    );
    assert.match(JSON.stringify(j.pinned), /pdf_extract@2.0.0/);
    assert.match(j.input_manifest.inputs.file.object_key, /tenant-prefix/);
    assert.equal(
      j.input_manifest.inputs.file.version_id,
      String(documentVersion),
      "CMS revision is not AWS VersionId",
    );
    assert.equal(j.input_manifest.references[0].storage.s3_version_id, objectVersion);
    const q = new FakeSqsAdapter();
    await dispatchAgentOutbox(q, "requests", [tenant]);
    const body = JSON.parse(
      q
        .peekQueue("requests")
        .find((m) => JSON.parse(m.rawBody).job_id === lastJob)!.rawBody,
    );
    assert.deepEqual(Object.keys(body).sort(), ["event_id", "job_id", "type"]);
    assert.equal(body.type, "start");
    assert.match(body.event_id, /^[a-f0-9-]{36}$/);
  });
  it("pins old bytes and fails closed on source replacement or unavailable source", async () => {
    const frozen = (
      await pool.query(
        "SELECT input_manifest FROM agent.execution_jobs WHERE id=$1",
        [lastJob],
      )
    ).rows[0].input_manifest.inputs.file.sha256;
    bytes = Buffer.from("%PDF replacement under same mutable key");
    objectVersion = "fixture-version-two";
    await scoped().run("UPDATE assets SET file_size=? WHERE id=?", [bytes.length, asset]);
    const changed = await api("POST", "/jobs", {
      agent_version_id: fileVersion,
      idempotency_key: "pdf-intent",
      document_id: doc,
      inputs: { file: { asset_id: asset } },
    });
    assert.equal(changed.status, 409);
    assert.notEqual(
      frozen,
      crypto.createHash("sha256").update(bytes).digest("hex"),
    );
    const old = (
      await pool.query(
        "SELECT input_manifest FROM agent.execution_jobs WHERE id=$1",
        [lastJob],
      )
    ).rows[0].input_manifest;
    assert.equal(old.inputs.file.sha256, frozen);
    const driver = await getDriverForAsset(tenant, scoped(), "s3");
    const readVersion = driver.readSourceVersionStream;
    driver.readSourceVersionStream = async () => {
      throw Error("provider secret must not leak");
    };
    const count = (
      await pool.query("SELECT count(*) FROM agent.execution_jobs")
    ).rows[0].count;
    const bad = await api("POST", "/jobs", {
      agent_version_id: fileVersion,
      document_id: doc,
      inputs: { file: { asset_id: asset } },
    });
    assert.equal(bad.status, 503);
    assert.doesNotMatch(JSON.stringify(bad.body), /provider secret/);
    assert.equal(
      (await pool.query("SELECT count(*) FROM agent.execution_jobs")).rows[0]
        .count,
      count,
    );
    driver.readSourceVersionStream = readVersion;
  });
  it("verifies PI byte checksums without changing CMS revision semantics", async () => {
    await scoped().run(
      "UPDATE pi_documents SET file_path=?,file_size=?,storage_provider='s3' WHERE id=?",
      [`pi-attachments/${tenant}/${pi}.pdf`, bytes.length, pi],
    );
    const r = await api("POST", "/jobs", {
      agent_version_id: fileVersion,
      brand_id: brand,
      inputs: { file: { pi_document_id: pi } },
    });
    assert.equal(r.status, 202);
    assert.equal(r.body.job.input_manifest.inputs.file.version_id, "1");
    assert.equal(
      r.body.job.input_manifest.inputs.file.sha256,
      crypto.createHash("sha256").update(bytes).digest("hex"),
    );
  });
  it("limits and closes source streams, rejects empty or malformed sources", async () => {
    const stream = Readable.from([Buffer.alloc(4)]);
    const fake = { readStream: async () => stream } as unknown as StorageDriver;
    await assert.rejects(
      () => captureAgentSourceSha256(fake, "fixture", 3),
      /limit/,
    );
    assert.equal(stream.destroyed, true);
    await assert.rejects(
      () =>
        captureAgentSourceSha256(
          {
            readStream: async () => Readable.from([]),
          } as unknown as StorageDriver,
          "fixture",
        ),
      /empty/,
    );
    await assert.rejects(
      () =>
        captureAgentSourceSha256(
          {
            readStream: async () => Readable.from(["text"]),
          } as unknown as StorageDriver,
          "fixture",
        ),
      /verified/,
    );
  });
  it("retains invalid completion, finalizes a controlled result once and never imports automatically", async () => {
    const q = new FakeSqsAdapter();
    const bad = crypto.randomUUID();
    await q.sendMessage("responses", {
      event_id: bad,
      job_id: lastJob,
      type: "done",
    });
    assert.equal(
      (await consumeAgentResponses(q, "responses", [tenant])).retained,
      1,
    );
    await pool.query(
      "UPDATE agent.execution_jobs SET status='COMPLETING' WHERE id=$1",
      [lastJob],
    );
    await pool.query(
      `INSERT INTO agent.execution_results(tenant_id,job_id,outcome,result_payload,result_sha256,import_status) VALUES($1,$2,'COMPLETED',$3,$4,'not_applicable')`,
      [
        tenant,
        lastJob,
        JSON.stringify({
          document: { text: "Controlled simulated extraction" },
          layout: null,
        }),
        checksum,
      ],
    );
    const event = await enqueueDone(q, lastJob);
    assert.equal(
      (await consumeAgentResponses(q, "responses", [tenant])).processed,
      1,
    );
    await q.sendMessage("responses", {
      event_id: event,
      job_id: lastJob,
      type: "done",
    });
    assert.equal(
      (await consumeAgentResponses(q, "responses", [tenant])).processed,
      1,
    );
    const j = (
      await pool.query(
        "SELECT status,import_status FROM agent.execution_jobs WHERE id=$1",
        [lastJob],
      )
    ).rows[0];
    assert.equal(j.status, "COMPLETED");
    assert.equal(j.import_status, "skipped");
    assert.equal(
      (
        await pool.query(
          "SELECT count(*) FROM agent.execution_results WHERE job_id=$1",
          [lastJob],
        )
      ).rows[0].count,
      1,
    );
    assert.equal(
      (await api("GET", `/jobs/${lastJob}/result`)).body.result.result_payload
        .document.text,
      "Controlled simulated extraction",
    );
    assert.equal(
      (await api("GET", `/jobs/${lastJob}/result/download`)).status,
      404,
    );
  });
  it("validates runtime boundaries without opening SDK clients", () => {
    assert.equal(
      agentRuntimeReadiness({
        requestsQueueUrl: null,
        responsesQueueUrl: null,
        sqsRegion: null,
      }).ready,
      false,
    );
    for (const url of [
      "http://example.invalid/q",
      "https://u:p@example.invalid/q",
      "garbage",
    ])
      assert.equal(
        agentRuntimeReadiness({
          requestsQueueUrl: url,
          responsesQueueUrl: "https://example.invalid/response",
          sqsRegion: "us-east-1",
        }).ready,
        false,
      );
    assert.equal(
      agentRuntimeReadiness({
        requestsQueueUrl: "https://example.invalid/q",
        responsesQueueUrl: "https://example.invalid/q/",
        sqsRegion: "us-east-1",
      }).ready,
      false,
    );
    assert.equal(
      agentRuntimeReadiness({
        requestsQueueUrl: "https://example.invalid/start",
        responsesQueueUrl: "https://example.invalid/done",
        sqsRegion: "us-east-1",
      }).ready,
      true,
    );
  });
  it("keeps startup polling disabled for incomplete or identical queue configuration",async()=>{
    const saved={...config.agentStudio};
    try {
      Object.assign(config.agentStudio,{requestsQueueUrl:null,responsesQueueUrl:null,sqsRegion:null});await startAgentRuntime()();
      Object.assign(config.agentStudio,{requestsQueueUrl:"https://example.invalid/same",responsesQueueUrl:"https://example.invalid/same",sqsRegion:"us-east-1"});await startAgentRuntime()();
    } finally {Object.assign(config.agentStudio,saved);}
  });
  it("rejects artifact keys with empty names, controls, traversal and other-job prefixes", () => {
    const base = `agent-artifacts/${tenant}/${lastJob}/`;
    for (const key of [
      base,
      base + "a\n.pdf",
      base + "./a.pdf",
      base + "a//b",
      base + "../other",
      `agent-artifacts/${other}/${lastJob}/a.pdf`,
    ])
      assert.throws(() => assertArtifactKey(tenant, lastJob, key));
    assert.doesNotThrow(() =>
      assertArtifactKey(tenant, lastJob, base + "safe.json"),
    );
  });
  it("prepares scoped feature routing while keeping all business activation disabled", async () => {
    const a = (
      await pool.query(
        "SELECT agent_id FROM agent.agent_versions WHERE id=$1",
        [fileVersion],
      )
    ).rows[0].agent_id;
    await setFeatureBinding(tenant, user, "synthetic_feature", {
      agent_id: a,
      agent_version_id: fileVersion,
    });
    const p = await prepareAuthorizedFeatureAgentBridge(
      scoped(),
      tenant,
      user,
      "synthetic_feature",
      { files: [{ asset_id: asset }] },
      doc,
    );
    assert.equal(p.active, false);
    await assert.rejects(() =>
      prepareAuthorizedFeatureAgentBridge(
        scoped(),
        other,
        user,
        "synthetic_feature",
        {},
        doc,
      ),
    );
    assert.equal(p.submission?.agent_version_id, fileVersion);
    assert.deepEqual(p.submission?.inputs, { files: [{ asset_id: asset }] });
    const missing = await prepareAuthorizedFeatureAgentBridge(
      scoped(),
      tenant,
      user,
      "unbound",
      {},
      doc,
    );
    assert.equal(missing.submission, null);
    await assert.rejects(() =>
      prepareAuthorizedFeatureAgentBridge(
        scoped(),
        tenant,
        viewer,
        "synthetic_feature",
        {},
        doc,
      ),
    );
  });
  it("reuses the same UUID after send-before-mark rollback without status regression", async () => {
    const target = await job();
    const q = new FakeSqsAdapter();
    await pool.query(`CREATE FUNCTION agent.cms_test_fail_marker() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'controlled_after_send'; END $$;
      CREATE TRIGGER cms_test_fail_marker BEFORE UPDATE OF published_at ON agent.outbox_events FOR EACH ROW WHEN (NEW.job_id='${target.id}'::uuid AND NEW.published_at IS NOT NULL) EXECUTE FUNCTION agent.cms_test_fail_marker()`);
    try {
      await assert.rejects(
        () => dispatchAgentOutbox(q, "requests", [tenant]),
        /controlled_after_send/,
      );
    } finally {
      await pool.query(
        "DROP TRIGGER cms_test_fail_marker ON agent.outbox_events; DROP FUNCTION agent.cms_test_fail_marker()",
      );
    }
    const row = (
      await pool.query(
        "SELECT id,published_at FROM agent.outbox_events WHERE job_id=$1",
        [target.id],
      )
    ).rows[0];
    assert.equal(row.published_at, null);
    await dispatchAgentOutbox(q, "requests", [tenant]);
    const sent = q
      .peekQueue("requests")
      .map((m) => JSON.parse(m.rawBody))
      .filter((e) => e.job_id === target.id);
    assert.equal(sent.length, 2);
    assert.equal(sent[0].event_id, sent[1].event_id);
    assert.equal(sent[0].event_id, row.id);
  });
  it("finalizes controlled failed/cancelled outcomes without a second result or business import", async () => {
    for (const outcome of ["FAILED", "CANCELLED"]) {
      const j = await job();
      await pool.query(
        "UPDATE agent.execution_jobs SET status='COMPLETING' WHERE id=$1",
        [j.id],
      );
      await pool.query(
        "INSERT INTO agent.execution_results(tenant_id,job_id,outcome,result_payload,import_status) VALUES($1,$2,$3,'{}','not_applicable')",
        [tenant, j.id, outcome],
      );
      const q = new FakeSqsAdapter();
      await enqueueDone(q, j.id);
      assert.equal(
        (await consumeAgentResponses(q, "responses", [tenant])).processed,
        1,
      );
      const row = (
        await pool.query(
          "SELECT status,import_status FROM agent.execution_jobs WHERE id=$1",
          [j.id],
        )
      ).rows[0];
      assert.equal(row.status, outcome);
      assert.equal(row.import_status, "skipped");
      assert.equal(
        (
          await pool.query(
            "SELECT count(*) FROM agent.execution_results WHERE job_id=$1",
            [j.id],
          )
        ).rows[0].count,
        1,
      );
    }
  });
  it("tests the resolver proposal under restricted role and rolls back all prototype DDL", async () => {
    const startJob = await job();
    const event = (
      await pool.query("SELECT id FROM agent.outbox_events WHERE job_id=$1", [
        startJob.id,
      ])
    ).rows[0].id;
    const resume = crypto.randomUUID();
    await pool.query(
      `INSERT INTO agent.outbox_events(id,tenant_id,job_id,queue,event_type,payload) VALUES($1,$2,$3,'agent-requests','resume',$4)`,
      [
        resume,
        tenant,
        startJob.id,
        JSON.stringify({
          event_id: resume,
          job_id: startJob.id,
          type: "resume",
        }),
      ],
    );
    // Self-contained response-discovery fixture; do not depend on earlier test cases.
    const responseJob=await job();
    await pool.query("UPDATE agent.execution_jobs SET status='COMPLETING' WHERE id=$1",[responseJob.id]);
    await pool.query("INSERT INTO agent.execution_results(tenant_id,job_id,outcome,result_payload,import_status) VALUES($1,$2,'COMPLETED','{}','not_applicable')",[tenant,responseJob.id]);
    const responseEvent=crypto.randomUUID();
    await pool.query("INSERT INTO agent.outbox_events(id,tenant_id,job_id,queue,event_type,payload) VALUES($1,$2,$3,'agent-responses','done',$4)",[responseEvent,tenant,responseJob.id,JSON.stringify({event_id:responseEvent,job_id:responseJob.id,type:'done'})]);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT set_config('cms.agent_resolver_prototype','isolated-test-only',true)",
      );
      await client.query(
        fs.readFileSync(
          new URL(
            "../proposals/agent-worker-access/tenant_resolver.PROPOSED.sql",
            import.meta.url,
          ),
          "utf8",
        ),
      );
      await client.query("SET LOCAL SESSION AUTHORIZATION agent_worker_role");
      await client.query("SELECT set_config('app.current_tenant_id','',true)");
      assert.equal(
        (await client.query("SELECT * FROM agent.execution_jobs")).rowCount,
        0,
      );
      const resolve = async (e: string, j: string, t: string) =>
        (
          await client.query(
            "SELECT agent.resolve_worker_request_proposed($1,$2,$3) AS tenant",
            [e, j, t],
          )
        ).rows[0].tenant;
      assert.equal(await resolve(event, startJob.id, "start"), tenant);
      assert.equal(await resolve(resume, startJob.id, "resume"), tenant);
      assert.equal(await resolve(event, crypto.randomUUID(), "start"), null);
      assert.equal(
        await resolve(crypto.randomUUID(), startJob.id, "start"),
        null,
      );
      assert.equal(await resolve(event, startJob.id, "resume"), null);
      const denied = async (sql: string) => {
        await client.query("SAVEPOINT denial");
        await assert.rejects(() => client.query(sql));
        await client.query("ROLLBACK TO SAVEPOINT denial");
      };
      await denied("SELECT * FROM public.tenants");
      await denied("SELECT * FROM public.claims");
      await denied("SET LOCAL ROLE agent_request_resolver_owner_proposed");
      await denied(
        "SELECT agent.resolve_worker_request_proposed(gen_random_uuid(),gen_random_uuid(),'done')",
      );
      await denied(
        "SELECT * FROM agent.worker_scan_tenants_proposed('invalid',0,10)",
      );
      await denied(
        "SELECT * FROM agent.worker_scan_tenants_proposed('recovery',0,201)",
      );
      const responses = await client.query(
        "SELECT * FROM agent.worker_scan_tenants_proposed('responses',0,10)",
      );
      assert.ok(responses.rows.some((r) => r.tenant_id === tenant));
      assert.deepEqual(Object.keys(responses.rows[0]), ["tenant_id"]);
      assert.equal(
        (
          await client.query(
            "SELECT * FROM agent.worker_scan_tenants_proposed('responses',$1,10)",
            [tenant],
          )
        ).rowCount,
        0,
      );
      const scans = await client.query(
        "SELECT * FROM agent.worker_scan_tenants_proposed('recovery',0,1)",
      );
      assert.equal(scans.rowCount, 1);
      assert.equal(scans.rows[0].tenant_id, tenant);
      await client.query("SELECT set_config('app.current_tenant_id',$1,true)", [
        String(other),
      ]);
      assert.equal(
        (
          await client.query("SELECT * FROM agent.execution_jobs WHERE id=$1", [
            startJob.id,
          ])
        ).rowCount,
        0,
      );
      await client.query("RESET ROLE");
      assert.equal(
        (
          await client.query(
            "SELECT rolbypassrls FROM pg_roles WHERE rolname='agent_request_resolver_owner_proposed'",
          )
        ).rows[0].rolbypassrls,
        false,
      );
      assert.ok(
        (
          await client.query(
            "SELECT relforcerowsecurity FROM pg_class WHERE oid='agent.execution_jobs'::regclass",
          )
        ).rows[0].relforcerowsecurity,
      );
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    assert.equal(
      (
        await pool.query(
          "SELECT 1 FROM pg_roles WHERE rolname='agent_request_resolver_owner_proposed'",
        )
      ).rowCount,
      0,
    );
  });
});
