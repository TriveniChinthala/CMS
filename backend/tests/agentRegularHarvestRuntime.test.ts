import "./helpers/loadTestEnv.js";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import Anthropic from "@anthropic-ai/sdk";
import { CreateBucketCommand, PutBucketVersioningCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { CreateQueueCommand, SetQueueAttributesCommand, SQSClient } from "@aws-sdk/client-sqs";
import express from "express";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { test } from "node:test";
import { config } from "../src/config/env.js";
import { db, pool } from "../src/db/pg/index.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import jobs from "../src/routes/agentJobs.js";
import approvals from "../src/routes/agentApprovals.js";
import runtime from "../src/routes/agentRuntime.js";
import { createAgent, createDraftVersion, publishAgentVersion } from "../src/services/agentStudio/agents.js";
import { setFeatureBinding } from "../src/services/agentStudio/bindings.js";
import { expireDueApprovals } from "../src/services/agentStudio/approvals.js";
import { createModelAlias, createPrompt } from "../src/services/agentStudio/modelsAndPrompts.js";
import { dispatchAgentOutbox } from "../src/services/agentStudio/outboxDispatcher.js";
import { consumeAgentResponses } from "../src/services/agentStudio/responseConsumer.js";
import { agentAwsClientOverrides, resolveRegularAgentDeployment } from "../src/services/agentStudio/runtimeConfig.js";
import { AwsSqsAdapter } from "../src/services/agentStudio/sqsAdapter.js";
import { encryptS3Secret } from "../src/services/storageConfig.js";
import { encryptAnthropicApiKey } from "../src/services/tenantAnthropic.js";

const execute = promisify(execFile);
const fixture = process.env.CMS_REGULAR_TEST_MOTO;
const python = process.env.CMS_REGULAR_TEST_PYTHON;
const account = "123456789012";
const region = "us-east-1";
const geography = `https://sqs.${region}.amazonaws.com/${account}/`;
const quote = "The synthetic product reduced scores by 25% in adults.";

test("regular CMS and Worker run pinned Anthropic, resume Harvest and import authorized claims", { skip: !fixture || !python }, async (t) => {
  assert.match(fixture!, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(config.databaseUrl, /^postgresql:\/\/[^@]+@127\.0\.0\.1:\d+\/cms_agent_regular_tls_test$/);
  assert.equal(config.agentStudio.localActivation, false);
  assert.equal(config.agentStudio.isolatedAwsEndpoint, null);
  t.after(async () => { await pool.end(); });
  const sourceBucket = "regular-harvest-source";
  const artifactBucket = "regular-harvest-artifacts";
  const sqs = new SQSClient({ region, ...agentAwsClientOverrides(fixture!) });
  const s3 = new S3Client({ region, forcePathStyle: true, ...agentAwsClientOverrides(fixture!) });
  t.after(() => { sqs.destroy(); s3.destroy(); });
  const queues = await Promise.all(["req", "res", "req-dead", "res-dead"].map(async (name) => {
    const q = await sqs.send(new CreateQueueCommand({ QueueName: name }));
    return fixture + new URL(q.QueueUrl!).pathname;
  }));
  for (let i = 0; i < 2; i++) {
    await sqs.send(new SetQueueAttributesCommand({ QueueUrl: queues[i], Attributes: {
      RedrivePolicy: JSON.stringify({ deadLetterTargetArn: `arn:aws:sqs:${region}:${account}:${i === 0 ? "req-dead" : "res-dead"}`, maxReceiveCount: 4 }),
    } }));
  }
  for (const Bucket of [sourceBucket, artifactBucket]) {
    await s3.send(new CreateBucketCommand({ Bucket }));
    await s3.send(new PutBucketVersioningCommand({ Bucket, VersioningConfiguration: { Status: "Enabled" } }));
  }
  // Replace only the cloud transport inside this disposable process.
  const originalS3 = S3Client.prototype.send;
  S3Client.prototype.send = function (command: any) { return (originalS3 as Function).call(s3, command); } as typeof originalS3;
  t.after(() => { S3Client.prototype.send = originalS3; });
  const adapter = new AwsSqsAdapter({ region, isolatedEndpoint: fixture });
  t.after(() => adapter.destroy());

  const tenant = (await pool.query("SELECT id FROM tenants WHERE slug='tls-fixture'")).rows[0].id as number;
  const other = (await pool.query("SELECT id FROM tenants WHERE slug='tls-other'")).rows[0].id as number;
  const tdb = getTenantDb(db, tenant);
  const insert = async (sql: string, params: unknown[] = []) => Number((await tdb.run(sql, params)).lastInsertRowid);
  const operator = await insert("INSERT INTO users(email,name,password_hash,status) VALUES('op@fixture.invalid','Operator','x','active')");
  const reviewer = await insert("INSERT INTO users(email,name,password_hash,status) VALUES('review@fixture.invalid','Reviewer','x','active')");
  const admin = await insert("INSERT INTO roles(name,slug,content_type_access) VALUES('Admin','tenant-admin','both')");
  const medical = await insert("INSERT INTO roles(name,slug,content_type_access) VALUES('Reviewer','medical-reviewer','both')");
  for (const id of [operator, reviewer]) {
    for (const role of [admin, medical]) await tdb.run("INSERT INTO user_roles(user_id,role_id) VALUES(?,?)", [id, role]);
  }
  await tdb.run("UPDATE tenants SET harvest_claims_enabled=true WHERE id=?", [tenant]);
  const brand = await insert("INSERT INTO brands(name) VALUES('Synthetic brand')");
  const molecule = await insert("INSERT INTO molecules(inn_name) VALUES('Synthetic molecule')");
  const type = await insert("INSERT INTO object_types(name,slug,id_prefix) VALUES('Synthetic','synthetic','SYN')");
  const lifecycle = await insert("INSERT INTO lifecycles(object_type_id,name,slug,is_active) VALUES(?,'Default','default',1)", [type]);
  const stage = await insert("INSERT INTO stages(lifecycle_id,name,slug,order_index,owner_role_id) VALUES(?,'Draft','draft',0,?)", [lifecycle, admin]);
  const material = await insert(`INSERT INTO documents(object_type_id,lifecycle_id,document_number,title,current_stage_id,created_by,brand_id,molecule_id,content_type)
    VALUES(?,?,'SYN-REG','Synthetic material',?,?,?,?,'promotional')`, [type, lifecycle, stage, operator, brand, molecule]);
  const revision = await insert("INSERT INTO document_versions(document_id,version_number,data_json,created_by) VALUES(?,1,'{}',?)", [material, operator]);
  await tdb.run("UPDATE documents SET current_version_id=? WHERE id=?", [revision, material]);
  const pi = await insert("INSERT INTO pi_documents(brand_id,version,status) VALUES(?,'1','active')", [brand]);
  const section = await insert("INSERT INTO pi_sections(pi_document_id,section_name,section_code,content,ordinal) VALUES(?,'Fixture evidence','4.4',?,0)", [pi, quote]);
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage().drawText(quote, { font, size: 12, x: 50, y: 730 });
  const bytes = Buffer.from(await pdf.save());
  const key = `${tenant}/${material}/fixture.pdf`;
  const obj = await s3.send(new PutObjectCommand({ Bucket: sourceBucket, Key: `documents/${key}`, Body: bytes, ContentType: "application/pdf" }));
  assert.ok(obj.VersionId);
  const asset = await insert(`INSERT INTO assets(document_id,document_version_id,file_name,mime_type,file_path,file_size,storage_provider)
    VALUES(?,?,'fixture.pdf','application/pdf',?,?,'s3')`, [material, revision, key, bytes.length]);
  await tdb.run("UPDATE assets SET root_asset_id=id WHERE id=?", [asset]);
  await tdb.run("INSERT INTO tenant_s3_settings(bucket_name,region,access_key_id,secret_access_key_enc,path_prefix,enabled) VALUES(?,?,?,?,?,1)",
    [sourceBucket, region, "fixture-only", encryptS3Secret("fixture-only"), "documents/"]);
  const providerKey = randomBytes(24).toString("hex");
  await pool.query("INSERT INTO tenant_anthropic_settings(tenant_id,api_key_enc,enabled,model) VALUES($1,$2,1,'synthetic-default')", [tenant, encryptAnthropicApiKey(providerKey)]);
  await createModelAlias(tenant, { alias: "default-large", provider: "anthropic", model_id: "anthropic-regular-fixture", max_tokens_limit: 8192 });
  const calls: string[] = [];
  const sdk = Anthropic.Messages.prototype;
  const originalAnthropic = sdk.create;
  sdk.create = async function (request: any, options: any) {
    assert.equal(this._client.apiKey, providerKey);
    assert.equal(request.model, "anthropic-regular-fixture");
    assert.equal(options.maxRetries, 0);
    calls.push(request.system);
    let data: any;
    try { data = JSON.parse(request.messages[0].content); } catch { data = {}; }
    const result = Array.isArray(data.excerpts) ? { claims: data.excerpts.filter((item: any) => item.text.includes(quote)).map((item: any) => ({
      claim_text: quote, claim_type: "efficacy", source_quote: quote, source_kind: "verbatim", source_block_id: item.source_block_id,
    })) } : data.claim ? { support_status: "supported", evidence: [{ pi_section_id: section, quote }] } : { fixture: true };
    return { model: request.model, content: [{ type: "tool_use", name: "return_workflow_result", input: { result } }],
      usage: { input_tokens: 11, output_tokens: 7 }, stop_reason: "tool_use" };
  } as typeof originalAnthropic;
  t.after(() => { sdk.create = originalAnthropic; });

  const app = express();
  app.use("/api/agent-runtime", runtime);
  app.use(express.json());
  app.use((req, _res, next) => {
    Object.assign(req, { session: { userType: "user", userId: Number(req.get("x-fixture-user") || operator),
      tenantId: Number(req.get("x-fixture-tenant") || tenant), passwordChangedAt: null }, log: { error() {}, info() {}, warn() {} } });
    next();
  });
  app.use("/jobs", jobs);
  app.use("/approvals", approvals);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const secret = randomBytes(32).toString("hex");
  const boundary = new Date(Date.now() - 60_000).toISOString();
  const prefix = JSON.stringify(["documents/{tenant}/"]);
  const worker = async (mode: string) => execute(python!, ["../../Agent_Worker/tests/fixtures/run_regular_harvest.py", mode], {
    timeout: 45_000, env: { ...process.env, AGENT_STUDIO_SHARED_REGULAR_ENABLED: "true",
      AGENT_STUDIO_SHARED_REGULAR_HARVEST_APPROVED: "true", AGENT_STUDIO_SHARED_REGULAR_NEW_JOBS_SINCE: boundary,
      AGENT_STUDIO_SHARED_CMS_COMPLETION_URL: origin, AGENT_STUDIO_SHARED_CMS_COMPLETION_SECRET: secret,
      AGENT_STUDIO_SHARED_AWS_ACCOUNT_ID: account, AGENT_STUDIO_SHARED_AWS_REGION: region,
      AGENT_STUDIO_SHARED_REQUEST_QUEUE_URL: geography + "req", AGENT_STUDIO_SHARED_RESPONSE_QUEUE_URL: geography + "res",
      AGENT_STUDIO_SHARED_SOURCE_BUCKET: sourceBucket, AGENT_STUDIO_SHARED_ARTIFACT_BUCKET: artifactBucket,
      AGENT_STUDIO_SHARED_SOURCE_PREFIX_TEMPLATES: prefix, AGENT_STUDIO_SHARED_WAIT_SECONDS: "0" },
  });
  const pins = JSON.parse((await worker("preflight")).stdout);
  const release = resolveRegularAgentDeployment({ enabled: true, isolated: false, account, tenant, since: boundary,
    pins: JSON.stringify(pins), requests: geography + "req", responses: geography + "res", region,
    pinSources: true, verifySources: true, sourceBucket, prefixTemplates: prefix });
  Object.assign(config.agentStudio, { regular: release, regularHarvestApproved: true, workerCompletionSecret: secret,
    workerCompletionWorkerId: "regular-tls-fixture", requestsQueueUrl: geography + "req", responsesQueueUrl: geography + "res",
    sqsRegion: region, pinS3Versions: true, verifySourceSha256: true });
  assert.ok(release);
  async function api(path: string, body: unknown, user = operator, who = tenant) {
    const response = await fetch(origin + path, { method: "POST", headers: { "content-type": "application/json",
      "x-fixture-user": String(user), "x-fixture-tenant": String(who) }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  }
  async function publish(slug: string, yaml: string) {
    const agent = await createAgent(tenant, operator, { slug, name: slug });
    const version = await createDraftVersion(tenant, operator, agent.id, { yaml_spec: yaml });
    await publishAgentVersion(tenant, operator, agent.id, version.id);
    return { agent, version };
  }
  async function deliver() {
    await dispatchAgentOutbox(adapter, queues[0], [tenant], boundary);
    await worker("once");
    await consumeAgentResponses(adapter, queues[1], [tenant], boundary);
  }
  const harvestYaml = await readFile("src/assets/agent-studio/templates/harvest_claims_approval_candidate.yaml", "utf8");
  const disconnected = await publish("disconnected-harvest", harvestYaml
    .replace("agent: harvest-claims-approval-candidate", "agent: disconnected-harvest")
    .replace("review_items: ${ground.output.evidence_claims}", "review_items: []"));
  await assert.rejects(setFeatureBinding(tenant, operator, "harvest_claims", {
    agent_id: disconnected.agent.id, agent_version_id: disconnected.version.id,
  }), { code: "incompatible_agent_version", message: /grounded claims and their scope/ });
  const { agent, version } = await publish("harvest-claims-approval-candidate", harvestYaml);
  await setFeatureBinding(tenant, operator, "harvest_claims", { agent_id: agent.id, agent_version_id: version.id });
  const harvestBody = { document_id: material, document_version_id: revision, asset_ids: [asset],
    selected_pi: { reference_id: pi, revision: "1", section_ids: [section] } };
  async function start() {
    const submitted = await api("/jobs/harvest", harvestBody);
    assert.equal(submitted.status, 202, JSON.stringify(submitted.body));
    const id = submitted.body.job.id as string;
    await deliver();
    const waiting = (await pool.query(`SELECT j.status,t.id FROM agent.execution_jobs j LEFT JOIN agent.approval_tasks t ON t.job_id=j.id WHERE j.id=$1`, [id])).rows[0];
    assert.equal(waiting.status, "WAITING_APPROVAL", JSON.stringify((await pool.query("SELECT error_code,error_message FROM agent.execution_jobs WHERE id=$1", [id])).rows));
    return { id, task: waiting.id as string };
  }
  const first = await start();
  assert.equal((await api(`/approvals/${first.task}/decide`, { decision: "approved" })).status, 403);
  assert.equal((await api(`/approvals/${first.task}/decide`, { decision: "approved" }, reviewer, other)).status, 403);
  assert.equal((await api(`/approvals/${first.task}/decide`, { decision: "approved" }, reviewer)).status, 200);
  await deliver();
  const output = (await pool.query(`SELECT j.status,j.attempt,j.fencing_token,r.* FROM agent.execution_jobs j JOIN agent.execution_results r ON r.job_id=j.id WHERE j.id=$1`, [first.id])).rows[0];
  assert.equal(output.status, "COMPLETED");
  assert.equal(output.attempt, 2);
  assert.equal(output.import_status, "pending");
  assert.match(output.result_sha256, /^[a-f0-9]{64}$/);
  const selected = output.result_payload.drafts.find((item: any) => item.import_eligibility === "eligible");
  assert.ok(selected);
  const importBody = { result_sha256: output.result_sha256, confirm_count: 1, items: [{ client_id: selected.claim_id,
    claim_text: selected.draft.claimText, claim_type: "efficacy", pi_section_links: [{ pi_section_id: section }],
    paired_claim_ids: [], paired_with_client_ids: [], source_page: 1 }] };
  const imported = await api(`/jobs/${first.id}/import-claims`, importBody);
  assert.equal(imported.status, 201, JSON.stringify(imported.body));
  assert.equal(imported.body.results[0].ok, true);
  assert.equal((await api(`/jobs/${first.id}/import-claims`, importBody)).status, 409);
  const duplicate = await start();
  assert.equal((await api(`/approvals/${duplicate.task}/decide`, { decision: "approved" }, reviewer)).status, 200);
  await deliver();
  const duplicateOutput = (await pool.query(`SELECT result_sha256, result_payload FROM agent.execution_results WHERE job_id=$1`, [duplicate.id])).rows[0];
  const duplicateDraft = duplicateOutput.result_payload.drafts.find((item: any) => item.import_eligibility === "eligible");
  assert.ok(duplicateDraft);
  const collision = await api(`/jobs/${duplicate.id}/import-claims`, { ...importBody, result_sha256: duplicateOutput.result_sha256,
    items: [{ ...importBody.items[0], client_id: duplicateDraft.claim_id }] });
  assert.equal(collision.status, 409);
  assert.equal(collision.body.error, "harvest_claim_already_exists");
  const rejected = await start();
  assert.equal((await api(`/approvals/${rejected.task}/decide`, { decision: "rejected", comment: "Synthetic rejection" }, reviewer)).status, 200);
  assert.equal((await pool.query("SELECT status FROM agent.execution_jobs WHERE id=$1", [rejected.id])).rows[0].status, "REJECTED");
  const cancelled = await start();
  assert.equal((await api(`/jobs/${cancelled.id}/cancel`, {})).status, 200);
  assert.equal((await pool.query("SELECT status FROM agent.execution_jobs WHERE id=$1", [cancelled.id])).rows[0].status, "CANCELLED");
  const expired = await start();
  await pool.query("UPDATE agent.approval_tasks SET expires_at=now()-interval '1 second' WHERE id=$1", [expired.task]);
  assert.equal((await expireDueApprovals(tenant)).expired, 1);
  assert.equal((await pool.query("SELECT status FROM agent.execution_jobs WHERE id=$1", [expired.id])).rows[0].status, "EXPIRED");

  await createPrompt(tenant, operator, { prompt_key: "regular_fixture", system_prompt: "Classify a {{subject}} fixture." });
  const llm = await publish("regular-llm", `agent: regular-llm
schema_version: 1
version: 1
trigger: {type: manual, feature: standalone}
inputs: {query: string}
steps:
  - id: check
    type: llm_task
    tool_version: "1.0.0"
    config: {model_alias: default-large, prompt_ref: regular_fixture, max_tokens: 40, output_schema: {type: object}}
    input: {data: "\${inputs.query}", variables: {subject: synthetic}}
outputs: "\${check.output}"
`);
  const submitted = await api("/jobs", { agent_version_id: llm.version.id, inputs: { query: "fixture" }, trigger_type: "test" });
  assert.equal(submitted.status, 202, JSON.stringify(submitted.body));
  await createPrompt(tenant, operator, { prompt_key: "regular_fixture", system_prompt: "This later revision must not replace the submitted pin." });
  await createModelAlias(tenant, { alias: "default-large", provider: "anthropic", model_id: "later-fixture-model", max_tokens_limit: 128 });
  await deliver();
  const modelJob = submitted.body.job.id;
  const stored = (await pool.query(`SELECT j.status, r.result_payload FROM agent.execution_jobs j LEFT JOIN agent.execution_results r ON r.job_id=j.id WHERE j.id=$1`, [modelJob])).rows[0];
  assert.equal(stored.status, "COMPLETED");
  assert.equal(stored.result_payload.parsed.fixture, true);
  assert.ok(calls.some((instructions) => instructions.startsWith("Classify a synthetic fixture.")));
  const ledger = (await pool.query("SELECT status,input_tokens,output_tokens FROM agent.completion_operations WHERE job_id=$1", [modelJob])).rows;
  assert.deepEqual(ledger, [{ status: "COMPLETED", input_tokens: 11, output_tokens: 7 }]);
  t.diagnostic(`Harvest ${first.id}, duplicate ${duplicate.id}, rejected ${rejected.id}, cancelled ${cancelled.id}, expired ${expired.id}, LLM Task ${modelJob}`);
});
