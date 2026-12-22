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
describe("Triveni capabilities and task-scoped review", () => {
  before(async () => {
    assert.match(
      new URL(TEST_URL).pathname,
      /cms_agent_triveni_test$/,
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

  let reviewer = 0,
    reviewerRole = 0,
    waiting = "",
    task = "";
  it("projects explicit custom-role capabilities, without role-name inference", async () => {
    reviewerRole = Number(
      (
        await scoped().run(
          "INSERT INTO roles(name,slug,is_system,content_type_access) VALUES('Custom approval','custom-agent-reviewer',0,'both')",
        )
      ).lastInsertRowid,
    );
    reviewer = Number(
      (
        await scoped().run(
          "INSERT INTO users(email,name,password_hash,status) VALUES('review@invalid','Reviewer','x','active')",
        )
      ).lastInsertRowid,
    );
    await scoped().run("INSERT INTO user_roles(user_id,role_id) VALUES(?,?)", [
      reviewer,
      reviewerRole,
    ]);
    await scoped().run(
      "INSERT INTO role_permissions(role_id,permission_key) VALUES(?,'agents.approve')",
      [reviewerRole],
    );
    assert.deepEqual(await getAgentCapabilities(scoped(), reviewer), {
      manage: false,
      run: false,
      approve: true,
      import_claims: false,
      import_pi_sections: false,
      // Approval decisions stay hidden outside an activated runtime.
      runtime_actions: false,
      validated_pi_import_runtime: false,
    });
    actor = { userId: reviewer, tenantId: tenant };
    const me = await api("GET", "/api/auth/me");
    assert.equal(me.status, 200);
    assert.equal(me.body.user.agent_capabilities.approve, true);
    assert.equal(me.body.user.agent_capabilities.run, false);
    assert.equal((await api("GET", "/jobs")).status, 403);
  });
  it("reflects grant revocation and new explicit run/manage grants", async () => {
    await scoped().run(
      "DELETE FROM role_permissions WHERE role_id=? AND permission_key='agents.approve'",
      [reviewerRole],
    );
    assert.equal(
      (await getAgentCapabilities(scoped(), reviewer)).approve,
      false,
    );
    assert.equal((await api("GET", "/approvals")).status, 403);
    await scoped().run(
      "INSERT INTO role_permissions(role_id,permission_key) VALUES(?,'agents.approve'),(?,'agents.run'),(?,'agents.manage')",
      [reviewerRole, reviewerRole, reviewerRole],
    );
    const c = await getAgentCapabilities(scoped(), reviewer);
    assert.equal(c.run, true);
    assert.equal(c.manage, true);
    assert.equal(c.import_claims, false);
    await scoped().run(
      "DELETE FROM role_permissions WHERE role_id=? AND permission_key IN ('agents.run','agents.manage')",
      [reviewerRole],
    );
  });
  it("preserves tenant-admin shortcut and blocks view-only/external designers", async () => {
    const c = await getAgentCapabilities(scoped(), user);
    assert.equal(c.manage, true);
    assert.equal(c.run, true);
    assert.equal(c.approve, true);
    assert.equal((await getAgentCapabilities(scoped(), viewer)).manage, false);
    const designerRole = Number(
      (
        await scoped().run(
          "INSERT INTO roles(name,slug,is_system) VALUES('Designer','designer',1)",
        )
      ).lastInsertRowid,
    );
    const designer = Number(
      (
        await scoped().run(
          "INSERT INTO users(email,name,password_hash,status,designer_type) VALUES('external@invalid','External','x','active','external')",
        )
      ).lastInsertRowid,
    );
    await scoped().run("INSERT INTO user_roles(user_id,role_id) VALUES(?,?)", [
      designer,
      designerRole,
    ]);
    await scoped().run(
      "INSERT INTO role_permissions(role_id,permission_key) VALUES(?,'agents.approve')",
      [designerRole],
    );
    assert.equal(
      (await getAgentCapabilities(scoped(), designer)).approve,
      false,
    );
    actor = { userId: designer, tenantId: tenant };
    assert.equal((await api("GET", "/approvals")).status, 403);
    actor = { userId: reviewer, tenantId: tenant };
  });
  it("allows approve-only review without exposing general job or worker secrets", async () => {
    waiting = (await job({ document_id: doc })).id;
    task = crypto.randomUUID();
    await pool.query(
      "UPDATE agent.execution_jobs SET status='WAITING_APPROVAL',pinned=$2 WHERE id=$1",
      [waiting, JSON.stringify({ secret_model: "hidden" })],
    );
    await pool.query(
      `INSERT INTO agent.approval_tasks(id,tenant_id,job_id,step_id,eligible_roles,eligible_user_ids,request_payload) VALUES($1,$2,$3,'review',$4,$5,$6)`,
      [
        task,
        tenant,
        waiting,
        JSON.stringify(["custom-agent-reviewer"]),
        JSON.stringify([reviewer]),
        JSON.stringify({
          summary: "Review synthetic proposal",
          requires_reauthentication: true,
          review_items: [
            {
              claim_id: "source-one",
              text: "Evidence",
              password: "hidden",
              config: { secret: "hidden" },
            },
          ],
          evidence_references: [
            { quote: "Synthetic evidence", api_key: "hidden" },
          ],
          model_config: { api_key: "hidden" },
          password: "hidden",
        }),
      ],
    );
    const r = await api("GET", `/approvals/${task}/review`);
    assert.equal(
      r.status,
      403,
      "source document read must be independently authorized",
    );
    await scoped().run("UPDATE documents SET created_by=? WHERE id=?", [
      reviewer,
      doc,
    ]);
    const ok = await api("GET", `/approvals/${task}/review`);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.source.id, doc);
    assert.equal(ok.body.task.requires_reauthentication, true);
    assert.equal(ok.body.review.review_items[0].claim_id, "source-one");
    assert.doesNotMatch(
      JSON.stringify(ok.body),
      /hidden|pinned|input_manifest|model_config|password/,
    );
    assert.equal((await api("GET", `/jobs/${waiting}`)).status, 403);
    const inbox = await api("GET", "/approvals");
    assert.equal(inbox.status, 200);
    assert.equal(inbox.body.tasks.length, 1);
    assert.equal(inbox.body.tasks[0].request_payload, undefined);
  });
  it("rejects wrong task eligibility including conjunctive role and user restrictions", async () => {
    await pool.query(
      "UPDATE agent.approval_tasks SET eligible_user_ids=$2 WHERE id=$1",
      [task, JSON.stringify([user])],
    );
    assert.equal((await api("GET", `/approvals/${task}/review`)).status, 403);
    await pool.query(
      "UPDATE agent.approval_tasks SET eligible_user_ids=$2,eligible_roles=$3 WHERE id=$1",
      [task, JSON.stringify([reviewer]), JSON.stringify(["tenant-admin"])],
    );
    assert.equal((await api("GET", `/approvals/${task}/review`)).status, 403);
    await pool.query(
      "UPDATE agent.approval_tasks SET eligible_roles=$2 WHERE id=$1",
      [task, JSON.stringify(["custom-agent-reviewer"])],
    );
    assert.equal(
      (await api("GET", `/approvals/${crypto.randomUUID()}/review`)).status,
      404,
    );
    assert.equal((await api("GET", "/approvals/invalid/review")).status, 400);
  });
  it("isolates other-tenant and unrelated tasks and enforces authentication", async () => {
    const otherDb = getTenantDb(db, other);
    const otherRole = Number(
      (
        await otherDb.run(
          "INSERT INTO roles(name,slug,is_system) VALUES('Admin','tenant-admin',1)",
        )
      ).lastInsertRowid,
    );
    const otherUser = Number(
      (
        await otherDb.run(
          "INSERT INTO users(email,name,password_hash,status) VALUES('other@invalid','Other','x','active')",
        )
      ).lastInsertRowid,
    );
    await otherDb.run("INSERT INTO user_roles(user_id,role_id) VALUES(?,?)", [
      otherUser,
      otherRole,
    ]);
    actor = { userId: otherUser, tenantId: other };
    assert.equal((await api("GET", `/approvals/${task}/review`)).status, 404);
    actor = { userId: 0, tenantId: tenant };
    assert.equal((await api("GET", `/approvals/${task}/review`)).status, 401);
    actor = { userId: reviewer, tenantId: tenant };
    const unrelated = crypto.randomUUID();
    await pool.query(
      `INSERT INTO agent.approval_tasks(id,tenant_id,job_id,step_id,eligible_user_ids,request_payload) VALUES($1,$2,$3,'other',$4,'{}')`,
      [unrelated, tenant, waiting, JSON.stringify([user])],
    );
    assert.equal(
      (await api("GET", `/approvals/${unrelated}/review`)).status,
      403,
    );
  });
  it("rejects changed task and job state and expiry without writes", async () => {
    await pool.query(
      "UPDATE agent.approval_tasks SET expires_at=now()-interval '1 second' WHERE id=$1",
      [task],
    );
    assert.equal(
      (await api("GET", `/approvals/${task}/review`)).body.error,
      "approval_expired",
    );
    await pool.query(
      "UPDATE agent.approval_tasks SET expires_at=null,status='APPROVED' WHERE id=$1",
      [task],
    );
    assert.equal((await api("GET", `/approvals/${task}/review`)).status, 409);
    await pool.query(
      "UPDATE agent.approval_tasks SET status='PENDING' WHERE id=$1",
      [task],
    );
    await pool.query(
      "UPDATE agent.execution_jobs SET status='RESUMING' WHERE id=$1",
      [waiting],
    );
    assert.equal((await api("GET", `/approvals/${task}/review`)).status, 409);
    await pool.query(
      "UPDATE agent.execution_jobs SET status='WAITING_APPROVAL' WHERE id=$1",
      [waiting],
    );
  });
  it("rejects disabled source access and secondary document access", async () => {
    await scoped().run("UPDATE documents SET is_disabled=1 WHERE id=?", [doc]);
    assert.equal((await api("GET", `/approvals/${task}/review`)).status, 403);
    await scoped().run("UPDATE documents SET is_disabled=0 WHERE id=?", [doc]);
    await pool.query(
      "UPDATE agent.execution_jobs SET input_manifest=$2 WHERE id=$1",
      [waiting, JSON.stringify({ references: [{ document_id: 999999 }] })],
    );
    assert.equal((await api("GET", `/approvals/${task}/review`)).status, 404);
    await pool.query(
      "UPDATE agent.execution_jobs SET input_manifest='{}' WHERE id=$1",
      [waiting],
    );
  });
  it("revokes disabled and password-revoked sessions for capabilities and review", async () => {
    await scoped().run("UPDATE users SET status='inactive' WHERE id=?", [
      reviewer,
    ]);
    assert.equal((await api("GET", "/api/auth/me")).status, 401);
    assert.equal((await api("GET", `/approvals/${task}/review`)).status, 401);
    await scoped().run(
      "UPDATE users SET status='active',password_changed_at=now() WHERE id=?",
      [reviewer],
    );
    assert.equal((await api("GET", "/api/auth/me")).status, 401);
  });
});
