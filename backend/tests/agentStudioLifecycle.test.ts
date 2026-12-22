import {
  createModelAlias,
  createPrompt,
} from "../src/services/agentStudio/modelsAndPrompts.js";
import { config } from "../src/config/env.js";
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
import { spawn } from "node:child_process";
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
import { setFeatureBinding } from "../src/services/agentStudio/bindings.js";
import {
  resolveActiveModelRevision,
  resolveActivePromptRevision,
} from "../src/services/agentStudio/modelsAndPrompts.js";
import { FakeSqsAdapter } from "../src/services/agentStudio/sqsAdapter.js";
import { dispatchAgentOutbox } from "../src/services/agentStudio/outboxDispatcher.js";
import { consumeAgentResponses, finalizeDatabaseCompletions } from "../src/services/agentStudio/responseConsumer.js";
import { generateWorkflowDraft } from "../src/services/agentStudio/nlGenerator.js";
import { AiUnavailableError } from "../src/services/aiClient.js";
import { assertArtifactKey } from "../src/services/agentStudio/artifacts.js";
import jobsRouter from "../src/routes/agentJobs.js";
import approvalsRouter from "../src/routes/agentApprovals.js";
import studioRouter from "../src/routes/agentStudio.js";
import { createAgentRuntimeRouter } from "../src/routes/agentRuntime.js";
import { signWorkerCompletionToken } from "../src/services/agentStudio/pinnedCompletion.js";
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
const completionSecret = "isolated-regression-completion-secret-only";
const completionWorker = "completion-regression-worker";
let providerCalls = 0;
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
async function finish(
  id: string,
  outcome = "COMPLETED",
  consume = true,
  resultPayload?: Record<string, unknown>,
) {
  await withAgentTx(tenant, async (tx) => {
    await tx.run(
      `UPDATE agent.execution_jobs SET status='COMPLETING' WHERE id=? AND tenant_id=?`,
      [id, tenant],
    );
    const payload = resultPayload ?? {
      status: "draft_payload_only",
      import_executed: false,
      overall_eligibility: "eligible",
      drafts: ["one", "bad"].map((claim_id) => ({
        claim_id,
        import_eligibility: "eligible",
        blocking_reasons: [],
        pending_reasons: [],
        draft: {
          claimText: "Synthetic reviewed claim",
          claimType: claim_id === "bad" ? "invalid" : "safety",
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

/** A recorded, approved Human Approval task (policy C4) on a synthetic job. */
async function approved(jobId: string) {
  await pool.query(
    `INSERT INTO agent.approval_tasks(tenant_id,job_id,step_id,status,eligible_roles,request_payload,decided_by,decided_at)
     VALUES($1,$2,'approve','APPROVED','["tenant-admin"]','{}',$3,now())`,
    [tenant, jobId, viewer],
  );
}
async function api(method: string, path: string, body?: unknown) {
  const r = await fetch(url + path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json()) as any };
}
describe("CMS Agent Studio continuation: lifecycle, transport, approval and import safety", () => {
  before(async () => {
    assert.match(
      new URL(TEST_URL).pathname,
      /cms_agent_codex_test$/,
      "This suite requires the isolated Codex database",
    );
    // URLs for admission only. Queue delivery uses injected senders.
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
    app.use("/api/agent-runtime", createAgentRuntimeRouter(() => ({ secret: completionSecret, tenantId: tenant, workerId: completionWorker }), async (request) => {
      providerCalls++;
      if (request.request.untrusted_data === "uncertain") throw new Error("Synthetic unknown provider outcome");
      return { text: "Deterministic completion", model: request.modelId, input_tokens: 7, output_tokens: 3 };
    }));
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
  it("requires active authenticated non-view-only sessions and agent permission", async () => {
    actor = { userId: 0, tenantId: tenant };
    assert.equal((await api("GET", "/jobs")).status, 401);
    actor = { userId: viewer, tenantId: tenant };
    assert.equal((await api("GET", "/jobs")).status, 403);
    const vr = (await scoped().get<{ role_id: number }>(
      "SELECT role_id FROM user_roles WHERE user_id=?",
      [viewer],
    ))!.role_id;
    await scoped().run(
      `INSERT INTO role_permissions(role_id,permission_key) VALUES(?,'agents.manage')`,
      [vr],
    );
    assert.equal(
      (
        await api("POST", "/studio/agents", {
          slug: "forbidden",
          name: "Forbidden",
        })
      ).status,
      403,
    );
    actor = { userId: user, tenantId: tenant };
  });
  it("atomically creates one job/outbox under concurrent idempotent submissions", async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, () => job({ idempotency_key: "parallel" })),
    );
    assert.equal(new Set(results.map((r) => r.id)).size, 1);
    assert.equal(
      (
        await pool.query(
          "SELECT count(*) FROM agent.outbox_events WHERE job_id=$1",
          [results[0].id],
        )
      ).rows[0].count,
      1,
    );
    await assert.rejects(
      () =>
        job({ idempotency_key: "parallel", inputs: { query: "different" } }),
      /Idempotency key/,
    );
  });
  it("rejects raw, nested and forged storage references and incorrect workflow input types", async () => {
    for (const inputs of [
      { query: { object_key: "other/secret" } },
      { query: { nested: { asset_id: 999 } } },
      { query: 13 },
      { query: null },
      { query: { storage_key: "secret" } },
      { query: { url: "https://invalid" } },
    ])
      await assert.rejects(() => job({ inputs }));
  });
  it("rejects document versions without a parent document", async () => {
    await assert.rejects(() => job({ document_version_id: 1 }));
  });
  it("validates route pagination and job identifiers", async () => {
    assert.equal((await api("GET", "/jobs?limit=NaN")).status, 400);
    assert.equal((await api("GET", "/jobs/no-uuid")).status, 400);
  });
  it("retries SQS sends and preserves stable minimal envelopes", async () => {
    const j = await job();
    const q = new FakeSqsAdapter();
    q.failNextSend = true;
    const failed = await dispatchAgentOutbox(q, "requests", [tenant]);
    assert.ok(failed.failed >= 1);
    await pool.query(
      `UPDATE agent.outbox_events SET next_attempt_at=now() WHERE published_at IS NULL`,
    );
    await dispatchAgentOutbox(q, "requests", [tenant]);
    assert.ok(
      q
        .peekQueue("requests")
        .some((m) => JSON.parse(m.rawBody).job_id === j.id),
    );
    assert.equal(
      (
        await pool.query(
          "SELECT status FROM agent.execution_jobs WHERE id=$1",
          [j.id],
        )
      ).rows[0].status,
      "QUEUED",
    );
    const envelopes = q.peekQueue("requests").map((m) => JSON.parse(m.rawBody));
    assert.deepEqual(Object.keys(envelopes[0]).sort(), [
      "event_id",
      "job_id",
      "type",
    ]);
  });
  it("finalizes database-mode jobs once without a response event", async () => {
    const j = await job();
    await withAgentTx(tenant, async (tx) => {
      await tx.run(
        "UPDATE agent.execution_jobs SET status='COMPLETING', completion_mode='database' WHERE id=? AND tenant_id=?",
        [j.id, tenant],
      );
      await tx.run(
        "INSERT INTO agent.execution_results(tenant_id,job_id,outcome) VALUES(?,?,'FAILED')",
        [tenant, j.id],
      );
    });
    const polls = await Promise.all([
      finalizeDatabaseCompletions([tenant]),
      finalizeDatabaseCompletions([tenant]),
    ]);
    assert.equal(polls.reduce((count, poll) => count + poll.processed, 0), 1);
    const { rows: [row] } = await pool.query(
      `SELECT status, finalized_at,
              (SELECT count(*) FROM agent.execution_logs WHERE job_id=j.id AND event_code='CMS_FINALIZED') AS logs,
              (SELECT count(*) FROM agent.outbox_events WHERE job_id=j.id AND queue='agent-responses') AS responses
       FROM agent.execution_jobs j WHERE id=$1`, [j.id],
    );
    assert.equal(row.status, "FAILED");
    assert.ok(row.finalized_at);
    assert.equal(Number(row.logs), 1);
    assert.equal(Number(row.responses), 0);
  });

  it("retains malformed and premature responses; commits before acknowledgment and deduplicates completion", async () => {
    const j = await job();
    const q = new FakeSqsAdapter();
    q.pushRaw("responses", "not json");
    const event = {
      event_id: crypto.randomUUID(),
      job_id: j.id,
      type: "done" as const,
    };
    await q.sendMessage("responses", event);
    assert.equal(
      (await consumeAgentResponses(q, "responses", [tenant])).retained,
      2,
    );
    await finish(j.id);
    await pool.query(
      `INSERT INTO agent.outbox_events(id,tenant_id,job_id,queue,event_type,payload) VALUES($1,$2,$3,'agent-responses','done',$4::jsonb)`,
      [event.event_id, tenant, j.id, JSON.stringify(event)],
    );
    await consumeAgentResponses(q, "responses", [tenant]);
    assert.equal(q.peekQueue("responses").length, 1);
    await q.sendMessage("responses", event);
    await consumeAgentResponses(q, "responses", [tenant]);
    assert.equal(
      (
        await pool.query(
          "SELECT count(*) FROM agent.processed_events WHERE event_id=$1",
          [event.event_id],
        )
      ).rows[0].count,
      1,
    );
    const row = (
      await pool.query(
        "SELECT status,import_status,finalized_at FROM agent.execution_jobs WHERE id=$1",
        [j.id],
      )
    ).rows[0];
    assert.equal(row.status, "COMPLETED");
    assert.equal(row.import_status, "pending_review");
    assert.ok(row.finalized_at);
  });
  it("finalizes failed outcomes without claiming successful import", async () => {
    const j = await job();
    await finish(j.id, "FAILED");
    const row = (
      await pool.query(
        "SELECT status,import_status FROM agent.execution_jobs WHERE id=$1",
        [j.id],
      )
    ).rows[0];
    assert.equal(row.status, "FAILED");
    assert.equal(row.import_status, "skipped");
  });
  it("keeps tenant job details, steps, logs and results private", async () => {
    const j = await job();
    actor = { userId: user, tenantId: other };
    for (const suffix of ["", "/steps", "/logs", "/result"])
      assert.equal((await api("GET", "/jobs/" + j.id + suffix)).status, 403);
    actor = { userId: user, tenantId: tenant };
    assert.equal((await api("GET", "/jobs/" + j.id)).status, 200);
  });
  it("rejects invalid shared wire values before writing a job or outbox event", async () => {
    const count = async () => (
      await pool.query(
        "SELECT (SELECT count(*) FROM agent.execution_jobs WHERE tenant_id=$1) AS jobs, " +
          "(SELECT count(*) FROM agent.outbox_events WHERE tenant_id=$1) AS events",
        [tenant],
      )
    ).rows[0];
    const before = await count();
    for (const [inputs, code] of [
      [{ query: "synthetic", invalid: [0.125] }, "unsupported_manifest_value"],
      [{ query: "synthetic", extra: "unexpected" }, "unknown_workflow_input"],
      [{}, "missing_workflow_input"],
      [{ query: null }, "invalid_workflow_input"],
    ] as const) {
      const response = await api("POST", "/jobs", { agent_version_id: versionId, inputs });
      assert.equal(response.status, 400);
      assert.equal(response.body.error, code);
    }
    assert.deepEqual(await count(), before);
  });
  it("returns a large authoritative PI fixture to the authorized tenant without clipping content", async () => {
    const j = await job();
    const content = "synthetic text ".repeat(80000) + "final fragment";
    const payload = {
      taxonomy_id: "fixture", taxonomy_version: "1", overall_eligibility: "pending",
      sections: [{ section_id: "section-1", title: "Synthetic", content }],
      source: {
        revision: "2",
        document: { pages: [{ blocks: [{ block_id: "p1_b1", table_rows: [["Synthetic cell"]] }] }] },
      },
      authorization: "fixture-only",
    };
    await finish(j.id, "COMPLETED", true, payload);
    const response = await api("GET", "/jobs/" + j.id + "/result");
    assert.equal(response.status, 200);
    assert.equal(response.body.result.result_payload.sections[0].content, content);
    assert.equal(response.body.result.result_payload.authorization, "***REDACTED***");
    assert.equal(response.body.result.result_payload.source.document.pages[0].blocks[0].table_rows[0][0], "Synthetic cell");
    actor = { userId: user, tenantId: other };
    try {
      assert.equal((await api("GET", "/jobs/" + j.id + "/result")).status, 403);
    } finally {
      actor = { userId: user, tenantId: tenant };
    }
  });
  it("cancels undispatched jobs and prevents their dispatch", async () => {
    const j = await job();
    assert.equal(
      (await api("POST", "/jobs/" + j.id + "/cancel")).body.cancellation_state,
      "cancelled",
    );
    const q = new FakeSqsAdapter();
    await dispatchAgentOutbox(q, "requests", [tenant]);
    assert.ok(
      !q
        .peekQueue("requests")
        .some((m) => JSON.parse(m.rawBody).job_id === j.id),
    );
  });
  it("reports active cancellation as pending worker confirmation", async () => {
    const j = await job();
    await pool.query(
      `UPDATE agent.execution_jobs SET status='RUNNING',worker_id='synthetic',lease_token=$2 WHERE id=$1`,
      [j.id, crypto.randomUUID()],
    );
    assert.equal(
      (await api("POST", "/jobs/" + j.id + "/cancel")).body.cancellation_state,
      "requested_pending_worker_confirmation",
    );
  });
  it("requires eligible reviewers and makes approve/resume atomic and single-use", async () => {
    const j = await job();
    await pool.query(
      `UPDATE agent.execution_jobs SET status='WAITING_APPROVAL' WHERE id=$1`,
      [j.id],
    );
    const task = (
      await pool.query(
        `INSERT INTO agent.approval_tasks(tenant_id,job_id,step_id,eligible_roles,eligible_user_ids,request_payload) VALUES($1,$2,'review','["tenant-admin"]',$3::jsonb,'{}') RETURNING id`,
        [tenant, j.id, JSON.stringify([user])],
      )
    ).rows[0].id;
    assert.ok(
      (await api("GET", "/approvals")).body.tasks.some(
        (t: any) => t.id === task,
      ),
    );
    // C4: the submitter cannot decide their own job's approval.
    assert.equal(
      (await api("POST", "/approvals/" + task + "/decide", { decision: "approved" })).body.error,
      "submitter_cannot_decide",
    );
    await pool.query(`UPDATE agent.execution_jobs SET triggered_by=$2 WHERE id=$1`, [j.id, viewer]);
    // C4: a rejection without a comment is refused and persists nothing.
    assert.equal(
      (
        await api("POST", "/approvals/" + task + "/decide", {
          decision: "rejected",
          comment: "   ",
        })
      ).body.error,
      "comment_required",
    );
    const decisions = await Promise.all(["approved", "approved"].map((decision) =>
      api("POST", "/approvals/" + task + "/decide", {
        decision, decision_payload: { resume_event_id: "caller-controlled" },
      }),
    ));
    assert.deepEqual(decisions.map((response) => response.status).sort(), [200, 409]);
    assert.equal(
      (
        await api("POST", "/approvals/" + task + "/decide", {
          decision: "approved",
        })
      ).status,
      409,
    );
    const resume = await pool.query(
      `SELECT e.id, e.payload->>'event_id' AS envelope_id,
              t.decision_payload->>'resume_event_id' AS bound_id
         FROM agent.outbox_events e
         JOIN agent.approval_tasks t ON t.job_id=e.job_id AND t.tenant_id=e.tenant_id
        WHERE e.job_id=$1 AND e.event_type='resume' AND t.id=$2`,
      [j.id, task],
    );
    assert.equal(resume.rowCount, 1);
    assert.equal(resume.rows[0].envelope_id, resume.rows[0].id);
    assert.equal(resume.rows[0].bound_id, resume.rows[0].id);
    assert.notEqual(resume.rows[0].bound_id, "caller-controlled");
  });
  it("rejects expired and regulated tasks without persisting decisions", async () => {
    for (const regulated of [false, true]) {
      const j = await job();
      await pool.query(
        `UPDATE agent.execution_jobs SET status='WAITING_APPROVAL' WHERE id=$1`,
        [j.id],
      );
      await pool.query(`UPDATE agent.execution_jobs SET triggered_by=$2 WHERE id=$1`, [j.id, viewer]);
      const task = (
        await pool.query(
          `INSERT INTO agent.approval_tasks(tenant_id,job_id,step_id,eligible_user_ids,request_payload,expires_at) VALUES($1,$2,'review',$3::jsonb,$4::jsonb,$5) RETURNING id`,
          [
            tenant,
            j.id,
            JSON.stringify([user]),
            JSON.stringify({ requires_reauthentication: regulated }),
            regulated ? null : new Date(0),
          ],
        )
      ).rows[0].id;
      const r = await api("POST", "/approvals/" + task + "/decide", {
        decision: "approved",
      });
      assert.equal(
        r.body.error,
        regulated ? "password_required" : "approval_expired",
      );
      // D06: expiry stops the job; a regulated task without re-authentication stays pending.
      const state = (
        await pool.query(
          `SELECT j.status, j.import_status, t.status AS task_status,
                  (SELECT count(*)::int FROM agent.outbox_events e WHERE e.job_id=j.id AND e.event_type='resume') AS resumes
             FROM agent.execution_jobs j JOIN agent.approval_tasks t ON t.job_id=j.id WHERE t.id=$1`,
          [task],
        )
      ).rows[0];
      assert.deepEqual(
        state,
        regulated
          ? { status: "WAITING_APPROVAL", import_status: "not_started", task_status: "PENDING", resumes: 0 }
          : { status: "EXPIRED", import_status: "skipped", task_status: "EXPIRED", resumes: 0 },
      );
    }
  });
  it("stops the job on a commented rejection, without resume, and refuses late decisions (D06)", async () => {
    const j = await job();
    await pool.query(
      `UPDATE agent.execution_jobs SET status='WAITING_APPROVAL', triggered_by=$2 WHERE id=$1`,
      [j.id, viewer],
    );
    const task = (
      await pool.query(
        `INSERT INTO agent.approval_tasks(tenant_id,job_id,step_id,eligible_user_ids,request_payload) VALUES($1,$2,'review',$3::jsonb,'{}') RETURNING id`,
        [tenant, j.id, JSON.stringify([user])],
      )
    ).rows[0].id;
    const r = await api("POST", "/approvals/" + task + "/decide", {
      decision: "rejected",
      comment: "Synthetic rejection reason",
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.status, "REJECTED");
    const state = (
      await pool.query(
        `SELECT j.status, j.import_status, j.error_code, t.status AS task_status, t.decision_comment,
                (SELECT count(*)::int FROM agent.outbox_events e WHERE e.job_id=j.id AND e.event_type='resume') AS resumes,
                (SELECT count(*)::int FROM agent.execution_logs l WHERE l.job_id=j.id AND l.event_code='APPROVAL_REJECTED') AS logs
           FROM agent.execution_jobs j JOIN agent.approval_tasks t ON t.job_id=j.id WHERE t.id=$1`,
        [task],
      )
    ).rows[0];
    assert.deepEqual(state, {
      status: "REJECTED",
      import_status: "skipped",
      error_code: "approval_rejected",
      task_status: "REJECTED",
      decision_comment: "Synthetic rejection reason",
      resumes: 0,
      logs: 1,
    });
    for (const decision of ["approved", "rejected"])
      assert.equal(
        (await api("POST", "/approvals/" + task + "/decide", { decision, comment: "late" })).body.error,
        "already_decided",
      );
    assert.equal(
      (await api("POST", "/jobs/" + j.id + "/cancel")).body.cancellation_state,
      "already_terminal",
    );
  });
  it("expires overdue approvals from the sweep and keeps the first terminal outcome (D06)", async () => {
    const j = await job();
    await pool.query(
      `UPDATE agent.execution_jobs SET status='WAITING_APPROVAL', triggered_by=$2 WHERE id=$1`,
      [j.id, viewer],
    );
    await pool.query(
      `INSERT INTO agent.approval_tasks(tenant_id,job_id,step_id,eligible_user_ids,request_payload,expires_at) VALUES($1,$2,'review',$3::jsonb,'{}',now() - interval '1 minute')`,
      [tenant, j.id, JSON.stringify([user])],
    );
    assert.equal((await api("GET", "/jobs/" + j.id)).body.job.status, "EXPIRED");
    assert.equal(
      (await api("POST", "/jobs/" + j.id + "/cancel")).body.cancellation_state,
      "already_terminal",
    );
    assert.ok(!(await api("GET", "/approvals")).body.tasks.some((t: any) => t.job_id === j.id));
  });
  it("requires confirmation and current checksum, appends PI sections once, and blocks replay", async () => {
    const j = await job({ brand_id: brand });
    await finish(j.id);
    const body = {
      pi_document_id: pi,
      result_sha256: checksum,
      confirm_count: 1,
      source_indices: [0],
      sections: [{ section_name: "Indications", content: "Synthetic text" }],
    };
    assert.equal(
      (
        await api("POST", "/jobs/" + j.id + "/import-pi-sections", {
          ...body,
          confirm_count: 2,
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await api("POST", "/jobs/" + j.id + "/import-pi-sections", {
          ...body,
          result_sha256: "b".repeat(64),
        })
      ).status,
      409,
    );
    // Policy C3/C7: a proposal without an affirmative eligibility marker is refused.
    await pool.query(
      `UPDATE agent.execution_results SET result_payload=result_payload-'overall_eligibility' WHERE job_id=$1`,
      [j.id],
    );
    const unmarked = await api("POST", "/jobs/" + j.id + "/import-pi-sections", body);
    assert.equal(unmarked.status, 409);
    assert.equal(unmarked.body.error, "result_blocked");
    await pool.query(
      `UPDATE agent.execution_results SET result_payload=jsonb_set(result_payload,'{overall_eligibility}','"eligible"') WHERE job_id=$1`,
      [j.id],
    );
    // Policy C3: no edits before import.
    for (const edited of [
      { section_name: "Indications", content: "Edited text" },
      { section_name: "Renamed", content: "Synthetic text" },
      { section_name: "Indications", section_code: "9.9", content: "Synthetic text" },
    ])
      assert.equal(
        (await api("POST", "/jobs/" + j.id + "/import-pi-sections", { ...body, sections: [edited] })).body.error,
        "reviewed_content_changed",
      );
    const importPath = "/jobs/" + j.id + "/import-pi-sections";
    actor = { userId: viewer, tenantId: tenant };
    assert.equal((await api("POST", importPath, body)).status, 403);
    const otherDb = getTenantDb(db, other);
    const otherAdmin = await otherDb.run(`INSERT INTO users(email,name,password_hash,status) VALUES('other-agent-test@invalid','Other Admin','x','active')`);
    const otherRole = await otherDb.run(`INSERT INTO roles(name,slug,is_system,content_type_access) VALUES('Admin','tenant-admin',1,'both')`);
    await otherDb.run("INSERT INTO user_roles(user_id,role_id) VALUES(?,?)", [otherAdmin.lastInsertRowid, otherRole.lastInsertRowid]);
    actor = { userId: Number(otherAdmin.lastInsertRowid), tenantId: other };
    assert.equal((await api("GET", "/jobs/" + j.id + "/result")).status, 404);
    assert.equal((await api("POST", importPath, body)).status, 404);
    actor = { userId: user, tenantId: tenant };
    const imports = await Promise.all([api("POST", importPath, body), api("POST", importPath, body)]);
    assert.deepEqual(imports.map((response) => response.status).sort(), [201, 409]);
    const r = imports.find((response) => response.status === 201)!;
    assert.equal(r.body.created.length, 1);
    assert.equal(
      (await api("POST", "/jobs/" + j.id + "/import-pi-sections", body)).status,
      409,
    );
  });
  it("rolls back an entire failed claims import and preserves draft-only lifecycle on success", async () => {
    const j = await job({ document_id: doc });
    await finish(j.id);
    // Approval enforcement still applies whenever a job has an unapproved approval
    // task (e.g. historical or opt-in human_approval workflows).
    await pool.query(
      `INSERT INTO agent.approval_tasks(tenant_id,job_id,step_id,status,eligible_roles,request_payload)
       VALUES($1,$2,'approve','PENDING','["tenant-admin"]','{}')`,
      [tenant, j.id],
    );
    const unapproved = await api("POST", "/jobs/" + j.id + "/import-claims", {
      result_sha256: checksum,
      confirm_count: 1,
      items: [
        {
          client_id: "one",
          claim_text: "Synthetic reviewed claim",
          claim_type: "safety",
          pi_section_links: [],
          paired_claim_ids: [],
          paired_with_client_ids: [],
        },
      ],
    });
    assert.equal(unapproved.status, 409);
    assert.equal(unapproved.body.error, "human_approval_required");
    await pool.query(
      `UPDATE agent.approval_tasks SET status='APPROVED', decided_by=$3, decided_at=now()
        WHERE tenant_id=$1 AND job_id=$2`,
      [tenant, j.id, viewer],
    );
    const item = {
      client_id: "one",
      claim_text: "Synthetic reviewed claim",
      claim_type: "safety",
      pi_section_links: [],
      paired_claim_ids: [],
      paired_with_client_ids: [],
    };
    const path = "/jobs/" + j.id + "/import-claims";
    const before = (await pool.query("SELECT count(*) FROM claims")).rows[0]
      .count;
    const failure = await api("POST", path, {
      result_sha256: checksum,
      confirm_count: 2,
      items: [item, { ...item, client_id: "bad", claim_type: "invalid" }],
    });
    assert.equal(failure.status, 422, JSON.stringify(failure.body));
    assert.equal(
      (await pool.query("SELECT count(*) FROM claims")).rows[0].count,
      before,
    );
    assert.equal(
      (
        await api("POST", path, {
          result_sha256: checksum,
          confirm_count: 1,
          items: [{ ...item, submit: true }],
        })
      ).status,
      400,
    );
    const r = await api("POST", path, {
      result_sha256: checksum,
      confirm_count: 1,
      items: [item],
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(
      (
        await pool.query("SELECT approval_status FROM claims WHERE id=$1", [
          r.body.results[0].claim_id,
        ])
      ).rows[0].approval_status,
      "draft",
    );
  });
  it("atomically prevents the same harvested claim from distinct approved jobs", async () => {
    const claimText = "A fixture claim from two separate Harvest jobs";
    const prepared = [];
    for (const run of [1, 2]) {
      const execution = await job({ document_id: doc, idempotency_key: `distinct-harvest-${run}` });
      await pool.query("UPDATE agent.execution_jobs SET feature_key='harvest_claims' WHERE id=$1", [execution.id]);
      await finish(execution.id, "COMPLETED", true, {
        status: "draft_payload_only", import_executed: false, overall_eligibility: "eligible",
        drafts: [{ claim_id: "one", import_eligibility: "eligible", blocking_reasons: [], pending_reasons: [],
          draft: { claimText, claimType: "safety", brandId: brand, moleculeId: null, piLinks: [], pairedClaimIds: [] } }],
      });
      await approved(execution.id);
      prepared.push(execution.id);
    }
    const body = { result_sha256: checksum, confirm_count: 1, items: [{
      client_id: "one", claim_text: claimText, claim_type: "safety", pi_section_links: [], paired_claim_ids: [], paired_with_client_ids: [],
    }] };
    const replies = await Promise.all(prepared.map((id) => api("POST", `/jobs/${id}/import-claims`, body)));
    assert.deepEqual(replies.map((reply) => reply.status).sort(), [201, 409], JSON.stringify(replies));
    assert.equal(replies.find((reply) => reply.status === 409)?.body.error, "harvest_claim_already_exists");
    assert.equal((await scoped().get<{ count: number }>("SELECT count(*)::int AS count FROM claims WHERE claim_text=?", [claimText]))?.count, 1);
  });
  it("validates generated drafts using the catalog and never persists or publishes them", async () => {
    const before = (await pool.query("SELECT count(*) FROM agent.agents"))
      .rows[0].count;
    assert.equal(
      (
        await generateWorkflowDraft(
          { prompt: "Synthetic request" },
          async (opts) => {
            assert.match(opts.system, /pdf_extract/);
            return { text: yaml() };
          },
        )
      ).valid,
      true,
    );
    assert.equal(
      (
        await generateWorkflowDraft({ prompt: "Synthetic" }, async () => ({
          text: yaml().replace("coverage_validator", "unknown_tool"),
        }))
      ).valid,
      false,
    );
    await assert.rejects(
      () =>
        generateWorkflowDraft({ prompt: "Synthetic" }, async () => {
          throw new AiUnavailableError();
        }),
      /not configured/,
    );
    assert.equal(
      (await pool.query("SELECT count(*) FROM agent.agents")).rows[0].count,
      before,
    );
  });
  it("rejects artifacts outside the tenant/job prefix", () => {
    const id = crypto.randomUUID();
    assertArtifactKey(
      tenant,
      id,
      "agent-artifacts/" + tenant + "/" + id + "/result.json",
    );
    for (const key of [
      "other/result.json",
      "agent-artifacts/" + tenant + "/" + id + "/../secret",
      "s3://secret",
    ])
      assert.throws(() => assertArtifactKey(tenant, id, key));
  });
  it("rejects blocked claims, forged source selections and missing PI provenance", async () => {
    const j = await job({ document_id: doc });
    await finish(j.id);
    const item = {
      client_id: "not-from-result",
      claim_text: "Synthetic",
      claim_type: "safety",
      pi_section_links: [],
      paired_claim_ids: [],
      paired_with_client_ids: [],
    };
    const path = "/jobs/" + j.id + "/import-claims";
    assert.equal(
      (
        await api("POST", path, {
          result_sha256: checksum,
          confirm_count: 1,
          items: [item],
        })
      ).body.error,
      "ineligible_source_claim",
    );
    await pool.query(
      `UPDATE agent.execution_results SET result_payload=jsonb_set(result_payload,'{overall_eligibility}','"blocked"') WHERE job_id=$1`,
      [j.id],
    );
    assert.equal(
      (
        await api("POST", path, {
          result_sha256: checksum,
          confirm_count: 1,
          items: [{ ...item, client_id: "one" }],
        })
      ).body.error,
      "result_blocked",
    );
    const p = await job({ brand_id: brand });
    await finish(p.id);
    assert.equal(
      (
        await api("POST", "/jobs/" + p.id + "/import-pi-sections", {
          result_sha256: checksum,
          confirm_count: 1,
          pi_document_id: pi,
          source_indices: [99],
          sections: [{ section_name: "Invalid" }],
        })
      ).body.error,
      "invalid_source_selection",
    );
  });
  it("does not regress fast-worker RUNNING state after a successful SQS send", async () => {
    const j = await job();
    const q = new FakeSqsAdapter();
    const send = q.sendMessage.bind(q);
    q.sendMessage = async (queue, body) => {
      if (body.job_id === j.id)
        await pool.query(
          `UPDATE agent.execution_jobs SET status='RUNNING',worker_id='fast-worker' WHERE id=$1`,
          [j.id],
        );
      return send(queue, body);
    };
    await dispatchAgentOutbox(q, "requests", [tenant]);
    assert.equal(
      (
        await pool.query(
          "SELECT status FROM agent.execution_jobs WHERE id=$1",
          [j.id],
        )
      ).rows[0].status,
      "RUNNING",
    );
  });
  it("retains mismatched event IDs and survives acknowledgment failure without duplicating completion", async () => {
    const j = await job();
    await finish(j.id);
    const q = new FakeSqsAdapter();
    await q.sendMessage("responses", {
      event_id: crypto.randomUUID(),
      job_id: j.id,
      type: "done",
    });
    assert.equal(
      (await consumeAgentResponses(q, "responses", [tenant])).retained,
      1,
    );
    const event = await enqueueDone(q, j.id);
    const del = q.deleteMessage.bind(q);
    q.deleteMessage = async () => {
      throw Error("simulated_ack_failure");
    };
    await assert.rejects(
      () => consumeAgentResponses(q, "responses", [tenant]),
      /ack_failure/,
    );
    q.deleteMessage = del;
    await consumeAgentResponses(q, "responses", [tenant]);
    assert.equal(
      (
        await pool.query(
          "SELECT count(*) FROM agent.processed_events WHERE event_id=$1",
          [event],
        )
      ).rows[0].count,
      1,
    );
  });
  it("rolls back a job insert failure without leaving an outbox event", async () => {
    const before = (
      await pool.query("SELECT count(*) FROM agent.execution_jobs")
    ).rows[0].count;
    await assert.rejects(() =>
      createAgentJob(scoped(), tenant, 2147483647, {
        agent_version_id: versionId,
        inputs: { query: "synthetic" },
      }),
    );
    assert.equal(
      (await pool.query("SELECT count(*) FROM agent.execution_jobs")).rows[0]
        .count,
      before,
    );
  });
  it("retrieves operational retry counts and reports unknown token usage as null", async () => {
    const j = await job();
    assert.equal(
      (await api("GET", "/jobs/" + j.id + "/usage")).body.input_tokens,
      null,
    );
    const r = await api("GET", "/studio/operations");
    assert.equal(r.status, 200);
    assert.ok("pending" in r.body.outbox);
  });
  it("rejects unpinned S3 DocumentRef values without accessing AWS", async () => {
    await pool.query(
      `INSERT INTO tenant_s3_settings(tenant_id,bucket_name,region,path_prefix,access_key_id,secret_access_key_enc,enabled) VALUES($1,'synthetic-bucket','us-east-1','tenant-prefix/','test-key',$2,0)`,
      [tenant, encryptS3Secret("synthetic-not-real")],
    );
    invalidateStorageDriverCache(tenant);
    const asset = (
      await pool.query(
        `INSERT INTO assets(tenant_id,document_id,file_name,mime_type,file_path,file_size,storage_provider) VALUES($1,$2,'synthetic.pdf','application/pdf',$3,20,'s3') RETURNING id`,
        [tenant, doc, tenant + "/" + doc + "/synthetic.pdf"],
      )
    ).rows[0].id;
    const agent = await createAgent(tenant, user, {
      slug: "file-agent",
      name: "File",
    });
    const source = yaml()
      .replace("agent: dynamic-agent", "agent: file-agent")
      .replace("query: string", "query: DocumentRef")
      .replace("type: coverage_validator", "type: pdf_extract")
      .replace('"1.0.0"', '"2.0.0"')
      .replace("      document_id:", "      document:")
      .replace("      page_count: 1\n", "")
      .replace("extract.output.document_id", "extract.output.document");
    const v = await createDraftVersion(tenant, user, agent.id, {
      yaml_spec: source,
    });
    await publishAgentVersion(tenant, user, agent.id, v.id);
    await assert.rejects(
      () => createAgentJob(scoped(), tenant, user, {
        agent_version_id: v.id,
        inputs: { query: { asset_id: asset } },
      }),
      { code: "source_pinning_not_configured" },
    );
    await assert.rejects(() =>
      createAgentJob(getTenantDb(db, other), other, user, {
        agent_version_id: v.id,
        inputs: { query: { asset_id: asset } },
      }),
    );
  });
  it("keeps the feature bridge inactive and stops an unconfigured runtime without network work", async () => {
    const bridge = await prepareFeatureAgentBridge(tenant, "pi_extraction");
    assert.equal(bridge.active, false);
    await startAgentRuntime()();
  });
  it("omits an archived agent from a previously valid feature mapping", async () => {
    const agent = await createAgent(tenant, user, { slug: "mapping-fixture", name: "Mapping fixture" });
    const draft = await createDraftVersion(tenant, user, agent.id, {
      yaml_spec: yaml().replace("agent: dynamic-agent", "agent: mapping-fixture"),
    });
    await publishAgentVersion(tenant, user, agent.id, draft.id);
    await setFeatureBinding(tenant, user, "mapping_fixture", {
      agent_id: agent.id,
      agent_version_id: draft.id,
    });
    const initial = await prepareFeatureAgentBridge(tenant, "mapping_fixture");
    assert.equal(initial.binding?.agent_version_id, draft.id);
    await pool.query("UPDATE agent.agents SET status='archived' WHERE tenant_id=$1 AND id=$2", [tenant, agent.id]);
    const bridge = await prepareFeatureAgentBridge(tenant, "mapping_fixture");
    assert.equal(bridge.active, false);
    assert.equal(bridge.binding, undefined);
  });
  it("stops outbox retry after the bounded attempt budget", async () => {
    const j = await job();
    await pool.query(
      `UPDATE agent.outbox_events SET attempts=7 WHERE job_id=$1 AND queue='agent-requests'`,
      [j.id],
    );
    const q = new FakeSqsAdapter();
    q.sendMessage = async () => {
      throw Error("synthetic");
    };
    await dispatchAgentOutbox(q, "requests", [tenant]);
    const event = (
      await pool.query(
        `SELECT status,attempts,published_at FROM agent.outbox_events WHERE job_id=$1 AND queue='agent-requests'`,
        [j.id],
      )
    ).rows[0];
    assert.equal(event.status, "FAILED");
    assert.equal(event.attempts, 8);
    assert.equal(event.published_at, null);
  });
  it("returns persisted worker token usage and duration, without model cost estimates", async () => {
    const j = await job();
    await pool.query(
      `INSERT INTO agent.execution_steps(tenant_id,job_id,step_id,step_index,tool_name,tool_version,fencing_token,status,output_payload,started_at,completed_at) VALUES($1,$2,'extract',0,'llm_task','1.0.0',0,'COMPLETED','{"input_tokens":10,"output_tokens":5}',now()-interval '2 seconds',now())`,
      [tenant, j.id],
    );
    const r = await api("GET", "/jobs/" + j.id + "/usage");
    assert.equal(r.body.input_tokens, 10);
    assert.equal(r.body.output_tokens, 5);
    assert.ok(r.body.steps[0].duration_ms >= 1900);
  });
  it("rolls back failed completion processing and safely handles redelivery", async () => {
    const j = await job();
    const { q, event } = await finish(j.id, "COMPLETED", false);
    await pool.query(`CREATE FUNCTION agent.codex_fail_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic_transaction_failure'; END $$;
    CREATE TRIGGER codex_fail_event BEFORE INSERT ON agent.processed_events FOR EACH ROW EXECUTE FUNCTION agent.codex_fail_event()`);
    try {
      await assert.rejects(
        () => consumeAgentResponses(q, "responses", [tenant]),
        /synthetic_transaction_failure/,
      );
      const state = (
        await pool.query(
          "SELECT status,finalized_at FROM agent.execution_jobs WHERE id=$1",
          [j.id],
        )
      ).rows[0];
      assert.equal(state.status, "COMPLETING");
      assert.equal(state.finalized_at, null);
      assert.equal(q.peekQueue("responses").length, 1);
      assert.equal(
        (
          await pool.query(
            "SELECT count(*) FROM agent.processed_events WHERE event_id=$1",
            [event],
          )
        ).rows[0].count,
        0,
      );
    } finally {
      await pool.query(
        "DROP TRIGGER codex_fail_event ON agent.processed_events; DROP FUNCTION agent.codex_fail_event()",
      );
    }
    assert.equal(
      (await consumeAgentResponses(q, "responses", [tenant])).processed,
      1,
    );
    assert.equal(q.peekQueue("responses").length, 0);
  });
  it("pins default model aliases and prompt revisions without hardcoded model fallback", async () => {
    const agent = await createAgent(tenant, user, {
      slug: "llm-agent",
      name: "LLM",
    });
    const source = yaml()
      .replace("agent: dynamic-agent", "agent: llm-agent")
      .replace("type: coverage_validator", "type: llm_task")
      .replace(
        "    input:",
        "    config:\n      prompt_ref: extraction\n    input:",
      )
      .replace("      document_id:", "      data:")
      .replace("      page_count: 1\n", "")
      .replace("extract.output.document_id", "extract.output.text");
    const v = await createDraftVersion(tenant, user, agent.id, {
      yaml_spec: source,
    });
    // Publishing is refused while the default alias or the prompt is missing
    // (there is no hardcoded model fallback at publish or at job time).
    await assert.rejects(
      () => publishAgentVersion(tenant, user, agent.id, v.id),
      /model alias/i,
    );
    await createModelAlias(tenant, {
      alias: "default-large",
      model_id: "synthetic-model-one",
    });
    await createPrompt(tenant, user, {
      prompt_key: "extraction",
      system_prompt: "Synthetic instructions",
    });
    await publishAgentVersion(tenant, user, agent.id, v.id);
    const input = { agent_version_id: v.id, inputs: { query: "Synthetic" } };
    const j = (await createAgentJob(scoped(), tenant, user, input)).job;
    const model = await createModelAlias(tenant, {
      alias: "default-large",
      model_id: "synthetic-model-two",
      max_tokens_limit: 512,
    });
    const prompt = await createPrompt(tenant, user, {
      prompt_key: "extraction",
      system_prompt: "Changed instructions",
    });
    await withAgentTx(tenant, async (tx) => {
      assert.deepEqual(await resolveActiveModelRevision(tx, tenant, "default-large"), {
        row_id: model.id,
        tenant_id: tenant,
        alias: "default-large",
        version: 2,
        provider: model.provider,
        model_id: model.model_id,
        max_tokens_limit: 512,
      });
      assert.deepEqual(await resolveActivePromptRevision(tx, tenant, "extraction"), {
        row_id: prompt.id,
        tenant_id: tenant,
        key: "extraction",
        version: 2,
        prompt_sha256: prompt.prompt_sha256,
      });
    });
    await withAgentTx(other, async (tx) => {
      assert.equal(await resolveActiveModelRevision(tx, other, "default-large"), undefined);
      assert.equal(await resolveActivePromptRevision(tx, other, "extraction"), undefined);
    });
    const persisted = (
      await pool.query("SELECT pinned FROM agent.execution_jobs WHERE id=$1", [
        j.id,
      ])
    ).rows[0].pinned;
    assert.equal(persisted.models["default-large"].version, 1);
    // Exact row identity (decision 1), not just alias and revision number.
    const first = persisted.models["default-large"];
    assert.notEqual(first.row_id, model.id);
    assert.equal(first.tenant_id, tenant);
    assert.equal(first.alias, "default-large");
    assert.equal(first.max_tokens_limit, null);
    assert.equal(persisted.prompts.extraction.key, "extraction");
    assert.match(persisted.prompts.extraction.row_id, /^[0-9a-f-]{36}$/);
    assert.equal(
      persisted.models["default-large"].model_id,
      "synthetic-model-one",
    );
    assert.equal(persisted.prompts.extraction.version, 1);
  });
  it("authenticates private completion against the exact claim and safely replays its durable result", async () => {
    const a = await createAgent(tenant, user, { slug: "completion-regression", name: "Completion regression" });
    await createModelAlias(tenant, { alias: "completion-test", provider: "anthropic", model_id: "fixture-pinned-provider", max_tokens_limit: 50 });
    const spec = yaml().replace("agent: dynamic-agent", "agent: completion-regression")
      .replace("type: coverage_validator", "type: llm_task")
      .replace("    input:\n      document_id:", "    config:\n      model_alias: completion-test\n      system_prompt: Classify\n    input:\n      data:")
      .replace("      page_count: 1\n", "").replace("extract.output.document_id", "extract.output.text");
    const v = await createDraftVersion(tenant, user, a.id, { yaml_spec: spec });
    await publishAgentVersion(tenant, user, a.id, v.id);
    const execution = (await createAgentJob(scoped(), tenant, user, { agent_version_id: v.id, inputs: { query: "synthetic" } })).job;
    const lease = crypto.randomUUID();
    await pool.query(`UPDATE agent.execution_jobs SET status='RUNNING',worker_id=$2,lease_token=$3,
      fencing_token=1,lease_expires_at=now()+interval '90 seconds' WHERE id=$1`, [execution.id, completionWorker, lease]);
    const model = await withAgentTx(tenant, (tx) => resolveActiveModelRevision(tx, tenant, "completion-test"));
    const intent = { operation_id: "call-1", job_id: execution.id, agent_version_id: v.id,
      lease_token: lease, fencing_token: 1, step_id: "extract", model, prompt: null,
      request: { model_alias: "completion-test", instructions: "Classify", untrusted_data: "synthetic", max_tokens: 30, temperature: 0 } };
    const invoke = async (body: object, tokenWorker = { tenantId: tenant, workerId: completionWorker }) => {
      const res = await fetch(url + "/api/agent-runtime/completions", { method: "POST", headers: {
        "content-type": "application/json", authorization: `Bearer ${signWorkerCompletionToken(tokenWorker, completionSecret)}`,
      }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    };
    assert.equal((await invoke(intent, { tenantId: other, workerId: completionWorker })).status, 403);
    assert.equal((await invoke({ ...intent, lease_token: crypto.randomUUID() })).status, 403);
    const tooLarge = { ...intent, request: { ...intent.request, untrusted_data: "x".repeat(2 * 1024 * 1024) } };
    assert.equal((await invoke(tooLarge, { tenantId: other, workerId: completionWorker })).status, 403);
    assert.equal((await invoke(tooLarge)).body.error, "completion_request_too_large");
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM agent.completion_operations WHERE job_id=$1", [execution.id])).rows[0].n, 0);
    const baseline = providerCalls;
    const first = await invoke(intent);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.deepEqual(first.body, { replayed: false, completion: { text: "Deterministic completion", model: "fixture-pinned-provider", input_tokens: 7, output_tokens: 3 } });
    const replay = await invoke(intent);
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.body, { ...first.body, replayed: true });
    assert.equal((await invoke({ ...intent, request: { ...intent.request, untrusted_data: "changed" } })).body.error, "completion_operation_conflict");
    assert.equal(providerCalls, baseline + 1);
    const uncertain = { ...intent, operation_id: "call-2", request: { ...intent.request, untrusted_data: "uncertain" } };
    assert.equal((await invoke(uncertain)).status, 500);
    assert.equal((await invoke(uncertain)).body.error, "completion_operation_failed");
    assert.equal(providerCalls, baseline + 2);
    const python = process.env.AGENT_STUDIO_COMPLETION_TEST_PYTHON;
    if (python) {
      const script = `
import asyncio, json, sys
from agent_studio.ports.llm import LLMRequest
from agent_studio.worker.cms_completion_client import CmsHttpCompletionPort

fixture = json.load(sys.stdin)
request = LLMRequest.model_validate(fixture.pop("request"))
port = CmsHttpCompletionPort(**fixture)
result = asyncio.run(port.generate(request))
print(result.model_dump_json())
`;
      const payload = {
        base_url: url, secret: completionSecret, tenant_id: tenant, worker_id: completionWorker,
        job_id: execution.id, agent_version_id: v.id, lease_token: lease, fencing_token: 1,
        step_id: "extract", model_pin: model, request: { ...intent.request, untrusted_data: "x".repeat(110_000) },
      };
      const actual = await new Promise<string>((resolve, reject) => {
        const child = spawn(python, ["-c", script], { timeout: 20_000 });
        let stdout = "";
        let stderr = "";
        child.on("error", reject);
        child.stdin.on("error", reject);
        child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
        child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
        child.on("close", (code) => code === 0 ? resolve(stdout) : reject(new Error(stderr || `Python completion returned ${code}`)));
        child.stdin.end(JSON.stringify(payload));
      });
      assert.deepEqual(JSON.parse(actual), { ...first.body.completion, parsed: null, stop_reason: null });
      assert.equal(providerCalls, baseline + 3);
    }
    await pool.query("UPDATE agent.execution_jobs SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [execution.id]);
    assert.equal((await invoke(intent)).status, 403);
  });
  it("rolls back imports when required audit insertion fails", async () => {
    const j = await job({ document_id: doc });
    await finish(j.id);
    await approved(j.id);
    const item = {
      client_id: "one",
      claim_text: "Synthetic reviewed claim",
      claim_type: "safety",
      pi_section_links: [],
      paired_claim_ids: [],
      paired_with_client_ids: [],
    };
    const count = (await pool.query("SELECT count(*) FROM claims")).rows[0]
      .count;
    await pool.query(
      `CREATE FUNCTION public.codex_fail_import_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='agent.claims_imported' THEN RAISE EXCEPTION 'synthetic_required_audit_failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER codex_fail_import_audit BEFORE INSERT ON system_audit_log FOR EACH ROW EXECUTE FUNCTION public.codex_fail_import_audit()`,
    );
    try {
      const response = await api("POST", "/jobs/" + j.id + "/import-claims", {
        result_sha256: checksum,
        confirm_count: 1,
        items: [item],
      });
      assert.ok(
        response.status >= 400,
        "An aborted audit transaction must not return import success",
      );
      assert.equal(
        (await pool.query("SELECT count(*) FROM claims")).rows[0].count,
        count,
      );
      assert.equal(
        (
          await pool.query(
            "SELECT import_status FROM agent.execution_results WHERE job_id=$1",
            [j.id],
          )
        ).rows[0].import_status,
        "pending",
      );
    } finally {
      await pool.query(
        "DROP TRIGGER codex_fail_import_audit ON system_audit_log; DROP FUNCTION public.codex_fail_import_audit()",
      );
    }
  });
  it("never imports from an AI Playground test run (backend-enforced)", async () => {
    const created = await api("POST", "/jobs", {
      agent_version_id: versionId,
      inputs: { query: "synthetic" },
      brand_id: brand,
      trigger_type: "test",
    });
    assert.equal(created.status, 202, JSON.stringify(created.body));
    assert.equal(created.body.job.trigger_type, "test");
    await finish(created.body.job.id);
    assert.equal((await api("GET", "/jobs/" + created.body.job.id)).body.job.import_status, "skipped");
    assert.equal((await api("GET", "/jobs/" + created.body.job.id + "/result")).body.result.import_status, "not_applicable");
    const r = await api("POST", "/jobs/" + created.body.job.id + "/import-pi-sections", {
      pi_document_id: pi,
      result_sha256: checksum,
      confirm_count: 1,
      source_indices: [0],
      sections: [{ section_name: "Indications", content: "Synthetic text" }],
    });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, "test_run_not_importable");
    assert.equal(
      (await pool.query("SELECT count(*)::int AS n FROM pi_sections WHERE pi_document_id=$1 AND section_name='Indications'", [pi])).rows[0].n <= 1,
      true,
    );
  });
  it("refuses edited claim drafts before import (C3)", async () => {
    const j = await job({ document_id: doc });
    await finish(j.id);
    const item = {
      client_id: "one",
      claim_text: "Synthetic reviewed claim",
      claim_type: "safety",
      pi_section_links: [],
      paired_claim_ids: [],
      paired_with_client_ids: [],
    };
    for (const edited of [
      { ...item, claim_text: "Edited claim" },
      { ...item, claim_type: "efficacy" },
      { ...item, pi_section_links: [{ pi_section_id: 999 }] },
      { ...item, paired_claim_ids: [999] },
    ])
      assert.equal(
        (await api("POST", "/jobs/" + j.id + "/import-claims", {
          result_sha256: checksum,
          confirm_count: 1,
          items: [edited],
        })).body.error,
        "reviewed_content_changed",
      );
  });
  it("imports confirmed sections of a validated pending PI result with structured tables (C7)", async () => {
    const piC7 = (
      await pool.query(
        `INSERT INTO pi_documents(tenant_id,brand_id,version,status) VALUES($1,$2,'c7','active') RETURNING id`,
        [tenant, brand],
      )
    ).rows[0].id;
    const payload = (validated: boolean) => ({
      overall_eligibility: "pending",
      pi_validation: { validated, review_required: true, overall_eligibility: "pending" },
      sections: [
        {
          section_id: "s-dose",
          section_number: "4.2",
          taxonomy_code: "4.2",
          title: "Posology",
          content: "Take one tablet.",
          source_block_ids: ["b1", "b2"],
        },
      ],
      source: {
        document: {
          pages: [
            {
              page_number: 3,
              blocks: [
                { block_id: "b1", type: "paragraph", text: "Take one tablet.", page_number: 3 },
                { block_id: "b2", type: "table", text: "", page_number: 3, table_rows: [["Dose", "Frequency"], ["1 mg", "Daily"]] },
              ],
            },
          ],
        },
      },
    });
    const body = {
      pi_document_id: piC7,
      result_sha256: checksum,
      confirm_count: 1,
      source_indices: [0],
      sections: [{ section_name: "Posology", section_code: "4.2", content: "Take one tablet." }],
    };
    const unvalidated = await job({ brand_id: brand });
    await finish(unvalidated.id, "COMPLETED", true, payload(false));
    assert.equal(
      (await api("POST", "/jobs/" + unvalidated.id + "/import-pi-sections", body)).body.error,
      "result_blocked",
    );
    const j = await job({ brand_id: brand });
    await finish(j.id, "COMPLETED", true, payload(true));
    const r = await api("POST", "/jobs/" + j.id + "/import-pi-sections", body);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.created[0].content_block_count, 2);
    const row = (
      await pool.query("SELECT section_code, content, content_blocks FROM pi_sections WHERE pi_document_id=$1", [piC7])
    ).rows[0];
    assert.equal(row.section_code, "4.2");
    assert.equal(row.content, "Take one tablet.");
    assert.deepEqual(row.content_blocks[0], { kind: "text", content: "Take one tablet." });
    assert.equal(row.content_blocks[1].kind, "table");
    assert.equal(row.content_blocks[1].table.page, 3);
    assert.equal(row.content_blocks[1].table.row_count, 2);
    assert.equal(row.content_blocks[1].table.column_count, 2);
    assert.deepEqual(
      row.content_blocks[1].table.cells.map((c: any) => c.text),
      ["Dose", "Frequency", "1 mg", "Daily"],
    );
    assert.equal(
      (await api("POST", "/jobs/" + j.id + "/import-pi-sections", body)).status,
      409,
    );
  });
  it("lists the two supported features, refuses incompatible mappings and keeps activation gated", async () => {
    const features = await api("GET", "/studio/features");
    assert.equal(features.status, 200);
    assert.deepEqual(
      features.body.features.map((f: any) => f.feature_key),
      ["pi_extraction", "harvest_claims"],
    );
    assert.ok(features.body.features.every((f: any) => f.active === false));
    const bound = await pool.query(
      "SELECT agent_id FROM agent.agent_versions WHERE id=$1",
      [versionId],
    );
    const put = await api("PUT", "/studio/bindings/pi_extraction", {
      agent_id: bound.rows[0].agent_id,
      agent_version_id: versionId,
    });
    assert.equal(put.status, 409);
    assert.match(JSON.stringify(put.body), /incompatible_agent_version/);
    // LLM Providers: only what the shared Worker serves; no credential handling.
    const providers = await api("GET", "/studio/providers");
    assert.equal(providers.status, 200);
    assert.deepEqual(providers.body.providers.map((p: any) => p.provider), ["anthropic"]);
    assert.equal(providers.body.secret_store.approved, false);
    assert.doesNotMatch(JSON.stringify(providers.body), /api[_-]?key"\s*:/i);
    const unsupported = await api("POST", "/studio/models", {
      alias: "unsupported-provider",
      provider: "openai",
      model_id: "synthetic",
    });
    assert.equal(unsupported.status, 400);
    assert.equal(unsupported.body.error, "unsupported_provider");
    // Business-page submissions are refused server-side while the integration is inactive.
    const run = await api("POST", "/jobs", {
      feature_key: "pi_extraction",
      inputs: {},
      idempotency_key: "inactive-feature-run",
    });
    assert.equal(run.status, 409, JSON.stringify(run.body));
    assert.equal(run.body.error, "feature_binding_not_found");
  });
  it("aggregates tenant usage by status, agent, version and model without prices", async () => {
    const j = await job();
    await pool.query(
      `INSERT INTO agent.execution_steps(tenant_id,job_id,step_id,step_index,tool_name,tool_version,attempt,fencing_token,status,output_payload,started_at,completed_at)
       VALUES($1,$2,'llm',0,'llm_task','1.0.0',1,0,'COMPLETED',$3::jsonb,now(),now())`,
      [tenant, j.id, JSON.stringify({ model: "synthetic-model", input_tokens: 11, output_tokens: 7 })],
    );
    const r = await api("GET", "/studio/usage?trigger=all");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.pricing, null);
    assert.ok(r.body.agent_jobs.totals.jobs >= 1);
    const model = r.body.agent_jobs.by_model.find((m: any) => m.model === "synthetic-model");
    assert.deepEqual(
      { input: model.input_tokens, output: model.output_tokens, total: model.total_tokens },
      { input: 11, output: 7, total: 18 },
    );
    assert.ok(Array.isArray(r.body.sync_ai));
    const otherTenant = await (async () => {
      actor = { userId: user, tenantId: other };
      try {
        return await api("GET", "/studio/usage");
      } finally {
        actor = { userId: user, tenantId: tenant };
      }
    })();
    assert.ok(otherTenant.status === 403 || otherTenant.body.agent_jobs.totals.jobs === 0);
  });
  it("keeps deprecated published versions immutable at the database boundary", async () => {
    await pool.query(
      `UPDATE agent.agent_versions SET status='deprecated' WHERE id=$1`,
      [versionId],
    );
    await assert.rejects(
      () =>
        pool.query(
          `UPDATE agent.agent_versions SET yaml_spec='changed' WHERE id=$1`,
          [versionId],
        ),
      /immutable/,
    );
  });
});
