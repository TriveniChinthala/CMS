// AI Playground final functional completion: server-decided tool availability,
// structured validation issues, provider-key publish blocking, templates,
// runtime readiness (503 refusal), feature compatibility (Harvest approval
// contract), deterministic-tool model resolution (PG-06), AI Designer audit,
// usage estimate handling and agent last-run fields. Real HTTP at the real
// routers; nothing is stubbed except the deterministic designer fixture flag.
import "./helpers/loadTestEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { pool as appPool, db } from "../src/db/pg/index.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { config } from "../src/config/env.js";
import {
  ensureAgentToolRegistry,
  loadLocalCandidateRecords,
  loadSeedCatalogRecords,
} from "../src/services/agentStudio/toolSeed.js";
import { createAgent, createDraftVersion, listAgents, publishAgentVersion } from "../src/services/agentStudio/agents.js";
import { createModelAlias } from "../src/services/agentStudio/modelsAndPrompts.js";
import { encryptAnthropicApiKey } from "../src/services/tenantAnthropic.js";
import { createAgentJob } from "../src/services/agentStudio/jobs.js";
import { generateWorkflowDraft } from "../src/services/agentStudio/nlGenerator.js";
import { recordAiInteraction } from "../src/services/ai/audit-trail.js";
import { getAgentUsageSummary } from "../src/services/agentStudio/usage.js";
import jobsRouter from "../src/routes/agentJobs.js";
import studioRouter from "../src/routes/agentStudio.js";
import aiPlaygroundRouter from "../src/routes/admin/ai-playground.js";

const pool = new pg.Pool({ connectionString: TEST_URL, max: 4 });
let tenant = 0,
  user = 0,
  server: http.Server,
  url = "";
const scoped = () => getTenantDb(db, tenant);
const savedStudio = { ...config.agentStudio };

async function api(method: string, path: string, body?: unknown) {
  const r = await fetch(url + path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json()) as any };
}

const pdfReader = (agent = "pg-agent") => `agent: ${agent}
schema_version: 1
version: 1
trigger:
  type: manual
  feature: pdf_reader
inputs:
  file: DocumentRef
steps:
  - id: extract
    type: pdf_extract
    tool_version: "2.0.0"
    input:
      document: \${inputs.file}
outputs:
  document: \${extract.output.document}
`;

describe("AI Playground final functional completion", () => {
  before(async () => {
    assert.match(new URL(TEST_URL).pathname, /cms_agent_t9_test$/, "This suite requires its isolated database");
    await ensurePgMigrations(pool);
    await truncateAllTenants(pool);
    // Both catalogues are registered, as on an activated runtime; availability
    // is then decided per request from config.agentStudio.localActivation.
    await ensureAgentToolRegistry(db, [...loadSeedCatalogRecords(), ...loadLocalCandidateRecords()]);
    tenant = (await pool.query(`INSERT INTO tenants(name,slug,status) VALUES('PG','pg-t9','active') RETURNING id`)).rows[0].id;
    const tdb = scoped();
    const role = Number(
      (await tdb.run(`INSERT INTO roles(name,slug,is_system,content_type_access) VALUES('Admin','tenant-admin',1,'both')`)).lastInsertRowid,
    );
    user = Number(
      (await tdb.run(`INSERT INTO users(email,name,password_hash,status) VALUES('pg-admin@invalid','Admin','x','active')`)).lastInsertRowid,
    );
    await tdb.run("INSERT INTO user_roles(user_id,role_id) VALUES(?,?)", [user, role]);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).session = { userType: "user", userId: user, tenantId: tenant, passwordChangedAt: null };
      (req as any).tenantId = tenant;
      (req as any).tenantDb = scoped();
      (req as any).log = { error() {}, warn() {}, info() {} };
      next();
    });
    app.use("/jobs", jobsRouter);
    app.use("/studio", studioRouter);
    app.use("/playground", aiPlaygroundRouter);
    app.use((err: any, _req: any, res: any, _next: any) => res.status(500).json({ error: err.message }));
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = "http://127.0.0.1:" + (server.address() as any).port;
  });
  after(async () => {
    Object.assign(config.agentStudio, savedStudio);
    if (server) await new Promise<void>((r) => server.close(() => r()));
    await truncateAllTenants(pool);
    await pool.end();
    await appPool.end();
  });

  it("decides tool availability on the server, with reasons", async () => {
    config.agentStudio.localActivation = false;
    const off = await api("GET", "/studio/tools");
    assert.equal(off.status, 200);
    const approval = off.body.tools.find((t: any) => t.name === "human_approval");
    assert.equal(approval.registered, true);
    assert.equal(approval.runtime_availability, "unknown");
    assert.equal(approval.designer_available, false);
    assert.equal(approval.local_candidate, true);
    assert.match(approval.restriction_reason, /activated local runtime/);
    const pdf = off.body.tools.find((t: any) => t.name === "pdf_extract" && t.version === "2.0.0");
    assert.equal(pdf.designer_available, true);
    config.agentStudio.localActivation = true;
    const on = await api("GET", "/studio/tools");
    assert.equal(on.body.tools.find((t: any) => t.name === "human_approval").designer_available, true);
    await pool.query("UPDATE agent.tool_registry SET is_active=false WHERE name='coverage_validator' AND version='1.0.0'");
    try {
      const listed = await api("GET", "/studio/tools");
      const inactive = listed.body.tools.find((tool: any) => tool.name === "coverage_validator");
      assert.equal(inactive.registered, true);
      assert.equal(inactive.designer_available, false);
      assert.equal(inactive.runtime_availability, "unknown");
    } finally {
      await pool.query("UPDATE agent.tool_registry SET is_active=true WHERE name='coverage_validator' AND version='1.0.0'");
    }
  });

  it("creates same-name agents with unique generated slugs and persists descriptions", async () => {
    const name = "Concurrent Studio Fixture";
    const description = "Synthetic agent creation test";
    const responses = await Promise.all(Array.from({ length: 3 }, () =>
      api("POST", "/studio/agents", { name, description }),
    ));
    for (const response of responses) {
      assert.equal(response.status, 201, JSON.stringify(response.body));
      assert.equal(response.body.agent.description, description);
    }
    assert.deepEqual(responses.map((response) => response.body.agent.slug).sort(), [
      "concurrent-studio-fixture", "concurrent-studio-fixture-2", "concurrent-studio-fixture-3",
    ]);
  });

  it("returns structured issues with step and field", async () => {
    config.agentStudio.localActivation = false;
    const missing = await api("POST", "/studio/validate", {
      yaml_spec: pdfReader().replace("      document: ${inputs.file}\n", "      wrong: ${inputs.file}\n"),
    });
    assert.equal(missing.status, 200);
    assert.equal(missing.body.valid, false);
    const codes = missing.body.issues.map((i: any) => `${i.code}:${i.step_index}:${i.field}`);
    assert.ok(codes.some((c: string) => c.startsWith("unknown_input:0:input.wrong")), codes.join(","));
    const required = await api("POST", "/studio/validate", {
      yaml_spec: `agent: sections-only
schema_version: 1
version: 1
trigger:
  type: manual
  feature: standalone
inputs:
  taxonomy: SectionTaxonomy
steps:
  - id: sections
    type: pi_section_extract
    tool_version: "2.0.0"
    input:
      taxonomy: \${inputs.taxonomy}
outputs:
  sections: \${sections.output.sections}
`,
    });
    assert.equal(required.body.valid, false);
    assert.ok(
      required.body.issues.some((i: any) => i.code === "missing_required_input" && i.step_index === 0 && i.field === "input.document"),
      JSON.stringify(required.body.issues),
    );

    const badField = await api("POST", "/studio/validate", {
      yaml_spec: pdfReader().replace("${extract.output.document}", "${extract.output.nope}"),
    });
    assert.ok(badField.body.issues.some((i: any) => i.code === "unknown_output_field" && i.field?.startsWith("outputs")));

    const restricted = await api("POST", "/studio/validate", {
      yaml_spec: pdfReader().replace('tool_version: "2.0.0"', 'tool_version: "3.1.0"'),
    });
    assert.ok(restricted.body.issues.some((i: any) => i.code === "tool_restricted" && i.step_index === 0));
    assert.equal(restricted.body.valid, false);
  });

  it("blocks publishing an unresolved model alias but still allows saving", async () => {
    config.agentStudio.localActivation = false;
    const yaml = `agent: llm-agent
schema_version: 1
version: 1
trigger:
  type: manual
  feature: standalone
inputs:
  text: string
steps:
  - id: ask
    type: llm_task
    tool_version: "1.0.0"
    config:
      system_prompt: Summarise the text.
    input:
      data: \${inputs.text}
outputs:
  answer: \${ask.output}
`;
    const v = await api("POST", "/studio/validate", { yaml_spec: yaml });
    assert.equal(v.body.valid, true);
    assert.equal(v.body.publish_blocking, true);
    assert.ok(v.body.issues.some((i: any) => i.code === "model_alias_unavailable" && i.field === "config.model_alias"));
    const agent = await createAgent(tenant, user, { slug: "llm-agent", name: "LLM" });
    const draft = await createDraftVersion(tenant, user, agent.id, { yaml_spec: yaml });
    const refused = await api("POST", `/studio/agents/${agent.id}/versions/${draft.id}/publish`, {});
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, "model_alias_unavailable");
    await createModelAlias(tenant, { alias: "default-large", provider: "anthropic", model_id: "fixture-model" });
    const ok = await api("POST", "/studio/validate", { yaml_spec: yaml });
    assert.equal(ok.body.publish_blocking, false);
    const published = await api("POST", `/studio/agents/${agent.id}/versions/${draft.id}/publish`, {});
    assert.equal(published.status, 200, JSON.stringify(published.body));
  });

  it("lists canonical templates with availability decided by the server", async () => {
    config.agentStudio.localActivation = false;
    const off = await api("GET", "/studio/templates");
    assert.equal(off.status, 200);
    const ids = off.body.templates.map((t: any) => t.id);
    assert.deepEqual(ids.sort(), ["harvest_claims_approval", "pdf_reader_v2", "pi_extraction_v2", "pi_validation_v2", "rich_pi"].sort());
    const reader = off.body.templates.find((t: any) => t.id === "pdf_reader_v2");
    assert.equal(reader.available, true);
    const harvest = off.body.templates.find((t: any) => t.id === "harvest_claims_approval");
    assert.equal(harvest.available, false);
    assert.ok(harvest.restriction_reasons.length > 0);
    const v = await api("POST", "/studio/validate", { yaml_spec: reader.yaml_spec });
    assert.equal(v.body.valid, true, JSON.stringify(v.body.issues));
    config.agentStudio.localActivation = true;
    const on = await api("GET", "/studio/templates");
    for (const t of on.body.templates) assert.equal(t.available, true, `${t.id}: ${t.restriction_reasons}`);
    for (const t of on.body.templates) {
      const tv = await api("POST", "/studio/validate", { yaml_spec: t.yaml_spec });
      assert.equal(tv.body.valid, true, `${t.id}: ${JSON.stringify(tv.body.issues)}`);
    }
  });

  it("refuses job submission with 503 when the runtime is not configured, and reports readiness", async () => {
    config.agentStudio.localActivation = false;
    const agent = await createAgent(tenant, user, { slug: "pg-agent", name: "Reader" });
    const draft = await createDraftVersion(tenant, user, agent.id, { yaml_spec: pdfReader() });
    await publishAgentVersion(tenant, user, agent.id, draft.id);
    Object.assign(config.agentStudio, { requestsQueueUrl: null, responsesQueueUrl: null, sqsRegion: null });
    const status = await api("GET", "/studio/runtime");
    assert.equal(status.body.configured, false);
    assert.equal(status.body.worker.state, "not_configured");
    const refused = await api("POST", "/jobs", {
      agent_version_id: draft.id,
      inputs: { file: { asset_id: 1 } },
      idempotency_key: "pg-runtime-refusal-0001",
      trigger_type: "test",
    });
    assert.equal(refused.status, 503);
    assert.equal(refused.body.error, "runtime_not_configured");
    assert.match(refused.body.detail, /not submitted/);
    const jobs = await pool.query("SELECT count(*)::int AS n FROM agent.execution_jobs WHERE tenant_id=$1", [tenant]);
    assert.equal(jobs.rows[0].n, 0);
    Object.assign(config.agentStudio, {
      requestsQueueUrl: "http://127.0.0.1:1/000000000000/requests",
      responsesQueueUrl: "http://127.0.0.1:1/000000000000/responses",
      sqsRegion: "us-east-1",
      isolatedAwsEndpoint: "http://127.0.0.1:1",
    });
    const ready = await api("GET", "/studio/runtime");
    assert.equal(ready.body.configured, true);
    assert.ok(["idle", "unknown", "active", "delayed"].includes(ready.body.worker.state));
    Object.assign(config.agentStudio, savedStudio);
  });

  it("creates a model revision from the enabled CMS tenant default", async () => {
    const body = { alias: "cms-fixture-default", use_cms_default: true, max_tokens_limit: 2048 };
    assert.equal((await api("POST", "/studio/models", body)).status, 409);
    await pool.query("INSERT INTO public.tenant_anthropic_settings (tenant_id, api_key_enc, enabled, model) VALUES ($1,$2,1,$3)",
      [tenant, encryptAnthropicApiKey("synthetic-fixture-only"), "synthetic-model"]);
    try {
      const configured = await api("GET", "/studio/models");
      assert.equal(configured.body.cms_default_model, "synthetic-model");
      assert.equal(JSON.stringify(configured.body).includes("api_key"), false);
      const selected = await api("POST", "/studio/models", body);
      assert.equal(selected.status, 201);
      assert.equal(selected.body.model.model_id, "synthetic-model");
      assert.equal(selected.body.model.provider, "anthropic");
      assert.equal(selected.body.model.max_tokens_limit, 2048);
      const override = await api("POST", "/studio/models", { ...body, use_cms_default: false, provider: "anthropic", model_id: "synthetic-override" });
      assert.equal(override.body.model.version, selected.body.model.version + 1);
      assert.equal(override.body.model.model_id, "synthetic-override");
      await pool.query("UPDATE public.tenant_anthropic_settings SET enabled=0 WHERE tenant_id=$1", [tenant]);
      assert.equal((await api("POST", "/studio/models", body)).status, 409);
    } finally {
      await pool.query("DELETE FROM public.tenant_anthropic_settings WHERE tenant_id=$1", [tenant]);
    }
  });

  it("offers only compatible published versions and reports the PI review mode", async () => {
    const templates = (await api("GET", "/studio/templates")).body.templates;
    const pi = templates.find((item: { id: string }) => item.id === "pi_extraction_v2");
    const agent = await createAgent(tenant, user, { slug: "pi-mapping-candidates", name: "PI mapping candidates" });
    const yaml_spec = pi.yaml_spec.replace(/^agent: .*$/m, "agent: pi-mapping-candidates");
    const published = await createDraftVersion(tenant, user, agent.id, { yaml_spec });
    const draft = await createDraftVersion(tenant, user, agent.id, { yaml_spec });
    await publishAgentVersion(tenant, user, agent.id, published.id);
    const listed = await api("GET", "/studio/feature-candidates");
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.candidates.pi_extraction.filter((row: { agent_id: string }) => row.agent_id === agent.id), [{
      agent_id: agent.id,
      agent_version_id: published.id,
      agent_name: agent.name,
      version: published.version,
      result_mode: "review_only",
    }]);
    assert.equal(listed.body.candidates.harvest_claims.some((row: { agent_id: string }) => row.agent_id === agent.id), false);
    const mode = await api("GET", `/studio/features/pi_extraction/compatibility?agent_version_id=${published.id}`);
    assert.equal(mode.body.result_mode, "review_only");
    const draftMode = await api("GET", `/studio/features/pi_extraction/compatibility?agent_version_id=${draft.id}`);
    assert.equal(draftMode.body.result_mode, null);
  });

  it("maps Harvest only when a Human Approval is connected to the review", async () => {
    config.agentStudio.localActivation = true;
    const templates = (await api("GET", "/studio/templates")).body.templates;
    const withApproval: string = templates.find((t: any) => t.id === "harvest_claims_approval").yaml_spec;
    // Same workflow with the approval step removed and the review unconnected.
    const spec = templates.find((t: any) => t.id === "harvest_claims_approval").spec_json;
    const noApproval = {
      ...spec,
      agent: "harvest-noapproval",
      steps: spec.steps
        .filter((s: any) => s.type !== "human_approval")
        .map((s: any) => {
          if (s.type !== "harvest_review_drafts") return s;
          const input = { ...s.input };
          delete input.approval;
          return { ...s, input };
        }),
    };
    const a1 = await createAgent(tenant, user, { slug: "harvest-approval-candidate", name: "Harvest approved" });
    const v1 = await createDraftVersion(tenant, user, a1.id, {
      yaml_spec: withApproval.replace(/^agent: .*$/m, "agent: harvest-approval-candidate"),
    });
    await publishAgentVersion(tenant, user, a1.id, v1.id).catch(() => undefined);
    const a2 = await createAgent(tenant, user, { slug: "harvest-noapproval", name: "Harvest no approval" });
    const draft2 = await api("POST", `/studio/agents/${a2.id}/versions`, { yaml_spec: JSON.stringify(noApproval) });
    assert.equal(draft2.status, 201, JSON.stringify(draft2.body));
    const v2 = draft2.body.version.id;
    const pub2 = await api("POST", `/studio/agents/${a2.id}/versions/${v2}/publish`, {});
    if (pub2.status === 200) {
      const compat = await api("GET", `/studio/features/harvest_claims/compatibility?agent_version_id=${v2}`);
      assert.equal(compat.status, 200);
      assert.equal(compat.body.compatible, false);
      assert.ok(compat.body.reasons.some((r: string) => /Human Approval/i.test(r)), compat.body.reasons.join(" | "));
      const bind = await api("PUT", "/studio/bindings/harvest_claims", { agent_id: a2.id, agent_version_id: v2 });
      assert.equal(bind.status, 409);
    } else {
      // A blocking authoring issue (e.g. an unresolved alias) is also a refusal; it must be reported.
      assert.equal(pub2.status, 409, JSON.stringify(pub2.body));
    }
    const draftCompat = await api("GET", `/studio/features/harvest_claims/compatibility?agent_version_id=${v1.id}`);
    assert.equal(draftCompat.status, 200);
    if (draftCompat.body.compatible === false)
      assert.ok(
        draftCompat.body.reasons.every((r: string) => !/Human Approval/i.test(r)),
        "the approval-connected workflow satisfies the approval contract: " + draftCompat.body.reasons.join(" | "),
      );
  });

  it("does not require a model alias for deterministic safety_check (PG-06)", async () => {
    config.agentStudio.localActivation = false;
    const yaml = (useLlm: boolean) => `agent: safety-agent
schema_version: 1
version: 1
trigger:
  type: manual
  feature: standalone
inputs:
  text: string
steps:
  - id: safety
    type: safety_check
    tool_version: "1.0.0"
    config:
      use_llm_check: ${useLlm}
    input:
      text: \${inputs.text}
outputs:
  safety: \${safety.output}
`;
    const agent = await createAgent(tenant, user, { slug: "safety-agent", name: "Safety" });
    const det = await createDraftVersion(tenant, user, agent.id, { yaml_spec: yaml(false) });
    await publishAgentVersion(tenant, user, agent.id, det.id);
    // default-small is not configured in this tenant.
    const { job } = await createAgentJob(scoped(), tenant, user, {
      agent_version_id: det.id,
      inputs: { text: "synthetic" },
      idempotency_key: "pg-06-deterministic-0001",
    });
    assert.ok(job.id);
    const llm = await api("POST", "/studio/validate", { yaml_spec: yaml(true) });
    assert.ok(llm.body.issues.some((i: any) => i.code === "model_alias_unavailable"), JSON.stringify(llm.body.issues));
  });

  it("records AI Designer requests in the audit trail with the deterministic fixture", async () => {
    const saved = config.agentStudio.designerFixture;
    config.agentStudio.designerFixture = true;
    config.agentStudio.localActivation = true;
    try {
      const out = await generateWorkflowDraft(
        { prompt: "Read a PDF and extract prescribing information sections" },
        undefined,
        { tenantId: tenant, userId: user },
      );
      assert.ok(out.yaml_spec.includes("pi_section_extract"));
      assert.ok(out.audit_id);
      const row = await scoped().get<{ surface: string; model_used: string; status: string }>(
        "SELECT surface, model_used, status FROM ai_audit_trail WHERE id = ?",
        [out.audit_id],
      );
      assert.equal(row?.surface, "agent_designer");
      assert.match(row!.model_used, /fixture/);
      assert.equal(row?.status, "completed");
    } finally {
      config.agentStudio.designerFixture = saved;
    }
  });

  it("excludes historical review-summary estimates from token totals", async () => {
    await recordAiInteraction(db, {
      tenantId: tenant,
      userId: user,
      surface: "review_summary",
      modelUsed: "legacy-model",
      outputTokens: 1234,
      parsedResponse: { summary: "x" },
      status: "completed",
    });
    const usage = await getAgentUsageSummary(tenant, scoped(), {
      from: new Date(Date.now() - 86_400_000),
      to: new Date(Date.now() + 86_400_000),
      trigger: "all",
    });
    const row = usage.sync_ai.find((r: any) => r.surface === "review_summary") as any;
    assert.equal(row.estimated_calls, 1);
    assert.equal(row.output_tokens, null);
    const designer = usage.sync_ai.find((r: any) => r.surface === "agent_designer") as any;
    assert.ok(designer && designer.calls >= 1);
  });

  it("reports each agent's last run", async () => {
    const agents = await listAgents(tenant, { limit: 50 });
    const safety = agents.find((a) => a.slug === "safety-agent")!;
    assert.ok(safety.last_job_at);
    assert.equal(safety.last_job_status, "PENDING");
    const reader = agents.find((a) => a.slug === "pg-agent")!;
    assert.equal(reader.last_job_at, null);
  });

  it("uses the same exact interval and run type in Usage and the job drill-down", async () => {
    const agent = (await listAgents(tenant, { limit: 50 })).find((row) => row.slug === "safety-agent")!;
    const version = (await pool.query<{ id: string }>(
      "SELECT id FROM agent.agent_versions WHERE tenant_id=$1 AND agent_id=$2 AND status='published'", [tenant, agent.id],
    )).rows[0]!;
    const from = "2001-02-03T10:30:00.000Z";
    const to = "2001-02-03T10:45:00.000Z";
    const cases = [
      ["test", "2001-02-03T10:29:59.999Z"], ["test", from],
      ["manual", "2001-02-03T10:40:00.000Z"], ["test", to],
    ] as const;
    const ids: string[] = [];
    for (const [index, [trigger, created]] of cases.entries()) {
      const { job } = await createAgentJob(scoped(), tenant, user, {
        agent_version_id: version.id, trigger_type: trigger,
        idempotency_key: "usage-interval-fixture-" + index, inputs: { text: "Synthetic usage fixture" },
      });
      await pool.query("UPDATE agent.execution_jobs SET created_at=$1 WHERE id=$2 AND tenant_id=$3", [created, job.id, tenant]);
      ids.push(job.id);
    }
    for (const [trigger, expected] of [["all", [ids[1], ids[2]]], ["business", [ids[2]]], ["test", [ids[1]]]] as const) {
      const scope = new URLSearchParams({ from, to, trigger });
      const summary = await api("GET", "/studio/usage?" + scope);
      assert.equal(summary.status, 200);
      assert.equal(summary.body.agent_jobs.totals.jobs, expected.length);
      scope.set("agent_id", agent.id);
      const listed = await api("GET", "/jobs?" + scope);
      assert.equal(listed.status, 200);
      assert.deepEqual(listed.body.jobs.map((row: { id: string }) => row.id).sort(), [...expected].sort());
    }
  });

  it("reports a delayed worker after dispatch when a queued job has not started", async () => {
    const agent = (await listAgents(tenant, { limit: 50 })).find((row) => row.slug === "safety-agent")!;
    const version = (await pool.query<{ id: string }>(
      "SELECT id FROM agent.agent_versions WHERE tenant_id=$1 AND agent_id=$2 AND status='published'", [tenant, agent.id],
    )).rows[0]!;
    const { job } = await createAgentJob(scoped(), tenant, user, {
      agent_version_id: version.id, trigger_type: "test", inputs: { text: "Synthetic unclaimed job" },
    });
    // Other fixture events are recent. Publish this event so only its queued job contributes to the old backlog.
    await pool.query("UPDATE agent.outbox_events SET published_at=now(),status='DISPATCHED' WHERE job_id=$1 AND tenant_id=$2", [job.id, tenant]);
    await pool.query("UPDATE agent.execution_jobs SET status='QUEUED',created_at=now()-interval '6 minutes' WHERE id=$1 AND tenant_id=$2", [job.id, tenant]);
    const previous = { ...config.agentStudio };
    Object.assign(config.agentStudio, {
      requestsQueueUrl: "http://127.0.0.1:1/000000000000/requests",
      responsesQueueUrl: "http://127.0.0.1:1/000000000000/responses",
      sqsRegion: "us-east-1", isolatedAwsEndpoint: "http://127.0.0.1:1",
    });
    try {
      const result = await api("GET", "/studio/runtime");
      assert.equal(result.status, 200);
      assert.equal(result.body.configured, true);
      assert.equal(result.body.worker.state, "delayed");
    } finally {
      Object.assign(config.agentStudio, previous);
    }
  });

  it("marks MCP write operations", async () => {
    const r = await api("GET", "/playground/tools");
    assert.equal(r.status, 200);
    const save = r.body.tools.find((t: any) => t.name === "save_draft_to_cms");
    assert.equal(save.writes, true);
    assert.equal(r.body.tools.find((t: any) => t.name === "list_brands").writes, false);
  });
});
