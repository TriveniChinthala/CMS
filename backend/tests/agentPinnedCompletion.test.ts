import assert from "node:assert/strict";
import test from "node:test";
import {
  completePinnedCmsJob,
  completeViaTenantAnthropic,
  signWorkerCompletionToken,
  verifyWorkerCompletionToken,
} from "../src/services/agentStudio/pinnedCompletion.js";
import type Anthropic from "@anthropic-ai/sdk";

const id = "05394330-b83e-420e-bc8c-3424f7e84d75";
const worker = { tenantId: 2, workerId: "approved-fixture" };
const request = { model_alias: "main", instructions: "Classify", untrusted_data: "fixture", max_tokens: 30,
  temperature: 0, output_schema: { type: "object", required: ["category"], properties: { category: { type: "string" } } } };
const intent = { job_id: id, agent_version_id: id, lease_token: id, fencing_token: 1, step_id: "classify",
  model: { row_id: id, tenant_id: 2, alias: "main", version: 1, provider: "anthropic", model_id: "pinned-model", max_tokens_limit: 30 }, prompt: null, request };
const response = { text: "", model: "pinned-model", input_tokens: 8, output_tokens: 3, parsed: { category: "fixture" } };
const resolve = async () => ({ tenantId: 2, modelId: "pinned-model", promptText: undefined, request });

test("call and response remain bound to the authorized fence and exact model", async () => {
  let checks = 0;
  const authorizer: typeof resolve = async () => { checks++; return resolve(); };
  const result = await completePinnedCmsJob(worker, intent, async (binding) => {
    assert.equal(checks, 1);
    assert.equal(binding.modelId, "pinned-model");
    return response;
  }, authorizer);
  assert.equal(checks, 2);
  assert.deepEqual(result, response);
  await assert.rejects(completePinnedCmsJob(worker, intent, async () => ({ ...response, parsed: {} }), resolve), /response contract/);
  await assert.rejects(completePinnedCmsJob(worker, intent, async () => ({ ...response, model: "new-model" }), resolve), /response contract/);
});

test("a changed lease suppresses results and the intent cannot claim a tenant", async () => {
  let calls = 0;
  const authorizer: typeof resolve = async () => {
    if (calls++) throw new Error("expired lease");
    return resolve();
  };
  await assert.rejects(completePinnedCmsJob(worker, intent, async () => response, authorizer), /expired lease/);
  await assert.rejects(completePinnedCmsJob(worker, { ...intent, tenantId: 3 }, async () => response, resolve), /intent contract/);
});

test("tenant-only adapter sends the exact pin and returns actual structured output and usage", async () => {
  let calls = 0;
  const client = { messages: { create: async (args: Anthropic.MessageCreateParamsNonStreaming, options: { maxRetries: number }) => {
    calls++;
    assert.equal(args.model, "pinned-model");
    assert.equal(args.max_tokens, 30);
    assert.equal(args.system, "Classify");
    assert.deepEqual(args.messages, [{ role: "user", content: "fixture" }]);
    assert.deepEqual(args.tool_choice, { type: "tool", name: "return_workflow_result", disable_parallel_tool_use: true });
    assert.equal(options.maxRetries, 0);
    return { model: "pinned-model", content: [{ type: "tool_use", name: "return_workflow_result", input: { result: response.parsed } }],
      usage: { input_tokens: 8, output_tokens: 3 }, stop_reason: "tool_use" };
  } } } as unknown as Anthropic;
  const result = await completePinnedCmsJob(worker, intent, (binding) => completeViaTenantAnthropic(binding, async (tenantId) => {
    assert.equal(tenantId, 2);
    return client;
  }), resolve);
  assert.deepEqual(result, { ...response, stop_reason: "tool_use" });
  assert.equal(calls, 1);
});

test("workload completion token signs, verifies, and rejects forged or expired tokens", () => {
  const secret = "test-worker-completion-secret-minimum-32-chars";
  const token = signWorkerCompletionToken({ tenantId: 2, workerId: "worker-01" }, secret, 60, 1000);
  assert.deepEqual(verifyWorkerCompletionToken(`Bearer ${token}`, secret, 1030), {
    tenantId: 2,
    workerId: "worker-01",
  });
  assert.throws(() => verifyWorkerCompletionToken(`Bearer ${token}`, secret, 1061), /expired/);
  assert.throws(() => verifyWorkerCompletionToken(`Bearer ${token}tamper`, secret, 1030), /signature|Invalid/);
  assert.throws(() => verifyWorkerCompletionToken(`Bearer ${token}`, undefined, 1030), /not configured/);
});
