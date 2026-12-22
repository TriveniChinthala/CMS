import { PDFDocument } from "pdf-lib";
import { requireUser } from "../src/middleware/auth.js";
import piRouter from "../src/routes/admin/reference/pi-documents.js";
import { verifyPinnedSourceRead } from "../src/services/agentStudio/sourceIdentity.js";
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
import { deactivateFeatureBinding, setFeatureBinding } from "../src/services/agentStudio/bindings.js";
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
import {
  createAgentJob,
  prepareHarvestAttachmentManifest,
} from "../src/services/agentStudio/jobs.js";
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
describe("Versioned CMS source identity with controlled S3 storage", () => {
  before(async () => {
    assert.match(
      new URL(TEST_URL).pathname,
      /cms_agent_cms_integration_test$/,
      "This suite requires the isolated Codex database",
    );
    const queueBase = "http://127.0.0.1:1";
    Object.assign(config.agentStudio, {
      isolatedAwsEndpoint: queueBase,
      requestsQueueUrl: `${queueBase}/000000000000/test-requests`,
      responsesQueueUrl: `${queueBase}/000000000000/test-responses`,
      sqsRegion: "us-east-1",
    });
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
    app.use("/pi", requireUser, piRouter);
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

  let driver: StorageDriver;
  let fileVersion = "";
  let generation = 0;
  const current = new Map<string, string>();
  const versions = new Map<string, Buffer>();
  async function upload(text: string) {
    const pdf = await PDFDocument.create();
    pdf.addPage();
    pdf.setTitle(text);
    const bytes = Buffer.from(await pdf.save());
    const form = new FormData();
    form.append(
      "file",
      new Blob([bytes], { type: "application/pdf" }),
      "source.pdf",
    );
    const response = await fetch(url + `/pi/${pi}/attachment`, {
      method: "POST",
      body: form,
    });
    assert.equal(response.status, 201, await response.text());
    return bytes;
  }
  it("configures controlled versioned storage and a published canonical PDF workflow", async () => {
    assert.equal(config.agentStudio.pinS3Versions, true);
    await scoped().run(
      "INSERT INTO tenant_settings(storage_provider) VALUES('s3') ON CONFLICT(tenant_id) DO UPDATE SET storage_provider='s3'",
    );
    await scoped().run(
      "INSERT INTO tenant_s3_settings(bucket_name,region,path_prefix,access_key_id,secret_access_key_enc,enabled) VALUES('synthetic-bucket','us-east-1','tenant-prefix/','synthetic-key',?,1)",
      [encryptS3Secret("synthetic-test-only")],
    );
    invalidateStorageDriverCache(tenant);
    driver = await getDriverForAsset(tenant, scoped(), "s3");
    driver.writeFromFile = async (path, source) => {
      const v = "aws-" + ++generation;
      current.set(path, v);
      versions.set(path + "|" + v, fs.readFileSync(source));
    };
    driver.delete = async (path) => {
      current.delete(path);
    }; // Current-version delete marker; retained versions remain.
    driver.getSourceVersion = async (path) => {
      const v = current.get(path);
      if (!v) throw Error("missing current version");
      return {
        s3_version_id: v,
        size_bytes: versions.get(path + "|" + v)!.length,
      };
    };
    driver.readSourceVersionStream = async (path, v) => {
      const bytes = versions.get(path + "|" + v);
      if (!bytes) throw Error("missing pinned version");
      return Readable.from([bytes]);
    };
    const a = await createAgent(tenant, user, {
      slug: "pdf-reader-smoke",
      name: "PDF version smoke",
    });
    const v = await createDraftVersion(tenant, user, a.id, {
      yaml_spec: fs.readFileSync(
        new URL(
          "../integration-fixtures/pdf-reader-smoke.yaml",
          import.meta.url,
        ),
        "utf8",
      ),
    });
    await publishAgentVersion(tenant, user, a.id, v.id);
    fileVersion = v.id;
  });
  let original: Buffer;
  let oldPath = "";
  let pin: any;
  it("uploads original PI, freezes VersionId/size/hash separately from CMS revision", async () => {
    original = await upload("original");
    oldPath = (await scoped().get<{ file_path: string }>(
      "SELECT file_path FROM pi_documents WHERE id=?",
      [pi],
    ))!.file_path;
    const response = await api("POST", "/jobs", {
      agent_version_id: fileVersion,
      inputs: { file: { pi_document_id: pi } },
      brand_id: brand,
    });
    assert.equal(response.status, 202, JSON.stringify(response.body));
    const j = response.body.job;
    pin = j.input_manifest.references[0].storage;
    assert.equal(
      pin.sha256,
      crypto.createHash("sha256").update(original).digest("hex"),
    );
    assert.equal(pin.size_bytes, original.length);
    assert.match(pin.s3_version_id, /aws-/);
    assert.equal(j.input_manifest.inputs.file.version_id, "1");
    assert.equal(j.input_manifest.inputs.file.sha256, pin.sha256);
    assert.equal(j.input_manifest.references[0].pi_version, "1");
    assert.equal(j.input_manifest.references[0].pi_file_name, "source.pdf");
  });
  it("checks the saved PI mapping and versioned source before creating a job", async () => {
    const path = `/pi/${pi}/extraction-readiness`;
    assert.equal((await api("GET", path)).body.mode, "legacy");
    const agent = await createAgent(tenant, user, { slug: "pi-readiness", name: "PI readiness" });
    const template = fs.readFileSync(new URL("../src/assets/agent-studio/templates/pi_extraction_v2.yaml", import.meta.url), "utf8");
    const draft = await createDraftVersion(tenant, user, agent.id, { yaml_spec: template.replace(/^agent: .*$/m, "agent: pi-readiness") });
    await publishAgentVersion(tenant, user, agent.id, draft.id);
    await setFeatureBinding(tenant, user, "pi_extraction", { agent_id: agent.id, agent_version_id: draft.id });

    const initial = { ...config.agentStudio };
    const count = async () => (await pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM agent.execution_jobs WHERE tenant_id=$1", [tenant],
    )).rows[0]!.count;
    const beforeJobs = await count();
    try {
      config.agentStudio.localActivation = false;
      const gated = await api("GET", path);
      assert.equal(gated.status, 503);
      assert.equal(gated.body.error, "pi_agent_runtime_inactive");
      config.agentStudio.localActivation = true;
      config.agentStudio.requestsQueueUrl = null;
      const queues = await api("GET", path);
      assert.equal(queues.status, 503);
      assert.equal(queues.body.error, "runtime_not_configured");
      config.agentStudio.requestsQueueUrl = initial.requestsQueueUrl;

      await scoped().run("UPDATE pi_documents SET storage_provider='local' WHERE id=?", [pi]);
      const local = await api("GET", path);
      assert.equal(local.status, 409);
      assert.equal(local.body.error, "worker_requires_s3");
      await scoped().run("UPDATE pi_documents SET storage_provider='s3' WHERE id=?", [pi]);

      await pool.query("UPDATE agent.tool_registry SET is_active=false WHERE name='pi_section_extract' AND version='2.0.0'");
      const restricted = await api("GET", path);
      assert.equal(restricted.body.error, "pi_agent_dependencies_unavailable");
      assert.match(restricted.body.detail, /pi_section_extract/);
      await pool.query("UPDATE agent.tool_registry SET is_active=true WHERE name='pi_section_extract' AND version='2.0.0'");

      await pool.query("UPDATE agent.agents SET status='archived' WHERE id=$1", [agent.id]);
      assert.equal((await api("GET", path)).body.error, "mapped_version_unavailable");
      await pool.query("UPDATE agent.agents SET status='active' WHERE id=$1", [agent.id]);
      const ready = await api("GET", path);
      assert.equal(ready.status, 200);
      assert.equal(ready.body.mode, "agent");
      assert.equal(ready.body.feature.binding.agent_version_id, draft.id);
      assert.equal(ready.body.feature.compatibility.result_mode, "review_only");
      assert.equal(await count(), beforeJobs);
    } finally {
      Object.assign(config.agentStudio, initial);
      await pool.query("UPDATE agent.tool_registry SET is_active=true WHERE name='pi_section_extract' AND version='2.0.0'");
      await scoped().run("UPDATE pi_documents SET storage_provider='s3' WHERE id=?", [pi]);
      await deactivateFeatureBinding(tenant, "pi_extraction");
    }
    assert.equal((await api("GET", path)).body.mode, "legacy");
  });
  it("rejects a size mismatch between the attachment record and pinned PDF before enqueue", async () => {
    const countJobs = () => pool.query<{ jobs: number; events: number }>(
      `SELECT (SELECT count(*)::integer FROM agent.execution_jobs WHERE tenant_id=$1) AS jobs,
              (SELECT count(*)::integer FROM agent.outbox_events WHERE tenant_id=$1) AS events`, [tenant],
    );
    const previous = (await countJobs()).rows[0];
    await scoped().run("UPDATE pi_documents SET file_size=? WHERE id=?", [original.length + 1, pi]);
    try {
      const response = await api("POST", "/jobs", {
        agent_version_id: fileVersion,
        inputs: { file: { pi_document_id: pi } },
        brand_id: brand,
      });
      assert.equal(response.status, 409, JSON.stringify(response.body));
      assert.equal(response.body.error, "source_size_mismatch");
      assert.deepEqual((await countJobs()).rows[0], previous);
    } finally {
      await scoped().run("UPDATE pi_documents SET file_size=? WHERE id=?", [original.length, pi]);
    }
  });
  it("replacement uses a distinct key and original pinned bytes remain verifiable", async () => {
    const replacement = await upload("replacement");
    const path = (await scoped().get<{ file_path: string }>(
      "SELECT file_path FROM pi_documents WHERE id=?",
      [pi],
    ))!.file_path;
    assert.notEqual(path, oldPath);
    assert.notDeepEqual(original, replacement);
    await verifyPinnedSourceRead(driver, oldPath, pin);
    assert.deepEqual(versions.get(oldPath + "|" + pin.s3_version_id), original);
  });
  it("prepares ordered, immutable Harvest sources without creating a job", async () => {
    const tdb = scoped();
    const revisionId = Number((await tdb.run(
      "INSERT INTO document_versions(document_id,version_number,data_json,created_by) VALUES(?,1,'{}',?)",
      [doc, user],
    )).lastInsertRowid);
    const makeAsset = async (name: string, mime: string) => {
      const path = `${tenant}/${doc}/${name}.pdf`;
      const version = `fixture-version-${name}`;
      current.set(path, version);
      versions.set(path + "|" + version, original);
      return Number((await tdb.run(
        `INSERT INTO assets(document_id,document_version_id,file_name,mime_type,file_path,file_size,storage_provider)
         VALUES(?,?,?,?,?,?,'s3')`,
        [doc, revisionId, name + ".pdf", mime, path, original.length],
      )).lastInsertRowid);
    };
    const first = await makeAsset("first", "application/pdf");
    const second = await makeAsset("second", "application/pdf");
    const invalid = await makeAsset("invalid", "text/plain");
    const selection = { documentId: doc, revisionId, brandId: brand, assetIds: [second, first] };
    const before = await pool.query("SELECT count(*) FROM agent.execution_jobs");
    const manifest = await prepareHarvestAttachmentManifest(tdb, tenant, user, selection);
    assert.deepEqual(manifest.references.map(({ asset_id, source_index }) => [asset_id, source_index]), [
      [second, 0], [first, 1],
    ]);
    const pinned = manifest.references[0]!.storage as Record<string, unknown>;
    assert.equal(pinned.s3_version_id, "fixture-version-second");
    assert.equal(pinned.size_bytes, original.length);
    assert.equal(pinned.sha256, crypto.createHash("sha256").update(original).digest("hex"));
    await assert.rejects(prepareHarvestAttachmentManifest(tdb, tenant, user, {
      ...selection, assetIds: [first, first],
    }), /distinct PDF/);
    await assert.rejects(prepareHarvestAttachmentManifest(tdb, tenant, user, {
      ...selection, assetIds: [invalid],
    }), /selected material revision/);
    await assert.rejects(prepareHarvestAttachmentManifest(tdb, other, user, selection), /tenant contexts/);
    assert.deepEqual((await pool.query("SELECT count(*) FROM agent.execution_jobs")).rows, before.rows);
  });
  it("rejects a concurrently changed PI row before any job insertion", async () => {
    const read = driver.readSourceVersionStream!.bind(driver);
    driver.readSourceVersionStream = async (path, v) => {
      await scoped().run(
        "UPDATE pi_documents SET version='changed-during-capture' WHERE id=?",
        [pi],
      );
      return read(path, v);
    };
    const before = (
      await pool.query("SELECT count(*) FROM agent.execution_jobs")
    ).rows[0].count;
    try {
      const response = await api("POST", "/jobs", {
        agent_version_id: fileVersion,
        inputs: { file: { pi_document_id: pi } },
      });
      assert.equal(response.status, 409);
      assert.equal(response.body.error, "source_revision_changed");
      assert.equal(
        (await pool.query("SELECT count(*) FROM agent.execution_jobs")).rows[0]
          .count,
        before,
      );
    } finally {
      driver.readSourceVersionStream = read;
    }
  });
  it("rejects other-tenant inputs before a storage read", async () => {
    let called = false;
    const get = driver.getSourceVersion!.bind(driver);
    driver.getSourceVersion = async (path) => {
      called = true;
      return get(path);
    };
    try {
      await assert.rejects(() =>
        createAgentJob(getTenantDb(db, other), other, user, {
          agent_version_id: fileVersion,
          inputs: { file: { pi_document_id: pi } },
        }),
      );
      assert.equal(called, false);
    } finally {
      driver.getSourceVersion = get;
    }
  });
  it("refuses an unavailable retained version and keeps unsupported storage gated", async () => {
    versions.delete(oldPath + "|" + pin.s3_version_id);
    await assert.rejects(() => verifyPinnedSourceRead(driver, oldPath, pin));
    const head = driver.getSourceVersion!.bind(driver);
    driver.getSourceVersion = async () => ({
      s3_version_id: "null",
      size_bytes: 1,
    });
    try {
      const response = await api("POST", "/jobs", {
        agent_version_id: fileVersion,
        inputs: { file: { pi_document_id: pi } },
      });
      assert.equal(response.status, 409);
      assert.equal(response.body.error, "source_versioning_required");
    } finally {
      driver.getSourceVersion = head;
    }
  });
});
