import test from "node:test";
import assert from "node:assert/strict";
import { completeViaTenantAnthropic, estimateAnthropicCostUsd } from "../src/services/agentStudio/pinnedCompletion.js";

test("estimateAnthropicCostUsd computes exact cache-aware pricing", () => {
  const cost = estimateAnthropicCostUsd("claude-sonnet-4-6", {
    input_tokens: 112,
    output_tokens: 400,
    cache_creation_input_tokens: 10500,
    cache_read_input_tokens: 0,
  });
  // (112*3.0 + 400*15.0 + 10500*3.75) / 1_000_000 = (336 + 6000 + 39375) / 1_000_000 = 0.045711
  assert.equal(cost, 0.045711);

  const cachedReadCost = estimateAnthropicCostUsd("claude-sonnet-4-6", {
    input_tokens: 112,
    output_tokens: 400,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 10500,
  });
  // (112*3.0 + 400*15.0 + 10500*0.30) / 1_000_000 = (336 + 6000 + 3150) / 1_000_000 = 0.009486
  assert.equal(cachedReadCost, 0.009486);
  assert.equal(estimateAnthropicCostUsd("unknown-model", { input_tokens: 10, output_tokens: 10 }), null);
});

test("completeViaTenantAnthropic persists cache and cost telemetry from deterministic mock", async () => {
  let capturedMessages: unknown = null;
  const mockClient = {
    messages: {
      create: async (params: { messages: unknown }) => {
        capturedMessages = params.messages;
        return {
          model: "claude-sonnet-4-6",
          stop_reason: "tool_use",
          content: [{ type: "tool_use", name: "return_workflow_result", input: { result: { ok: true } } }],
          usage: {
            input_tokens: 112,
            output_tokens: 390,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 10500,
          },
        };
      },
    },
  };

  const untrusted = '{"pi_sections": [' + '"section",'.repeat(500) + '], "claim": {"id": "c1"}}';
  const resolved = {
    tenantId: 1,
    modelId: "claude-sonnet-4-6",
    request: {
      model_alias: "default",
      instructions: "Evaluate claim.",
      untrusted_data: untrusted,
      output_schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
      max_tokens: 1024,
      temperature: 0,
    },
  } as unknown as Parameters<typeof completeViaTenantAnthropic>[0];

  const completion = await completeViaTenantAnthropic(
    resolved,
    (async () => mockClient) as unknown as Parameters<typeof completeViaTenantAnthropic>[1],
  );

  assert.equal(completion.input_tokens, 112);
  assert.equal(completion.output_tokens, 390);
  assert.equal(completion.cache_creation_input_tokens, 0);
  assert.equal(completion.cache_read_input_tokens, 10500);
  assert.equal(completion.total_input_tokens, 10612);
  assert.equal(completion.estimated_cost_usd, 0.009336);
  assert.deepEqual(completion.parsed, { ok: true });

  const msgContent = (capturedMessages as Array<{ content: Array<{ cache_control?: unknown }> }>)[0]?.content;
  assert.ok(Array.isArray(msgContent) && msgContent.length === 2);
  assert.deepEqual(msgContent[0]?.cache_control, { type: "ephemeral" });
});
