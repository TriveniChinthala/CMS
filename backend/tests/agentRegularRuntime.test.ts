import assert from "node:assert/strict";
import test from "node:test";
import { resolveRegularAgentDeployment } from "../src/services/agentStudio/runtimeConfig.js";

const base = {
  enabled: true, isolated: false, account: "123456789012", tenant: 2,
  since: "2026-12-15T10:00:00.000Z", region: "us-east-1",
  pins: JSON.stringify({ "pdf_extract@2.0.0": "a".repeat(64) }),
  requests: "https://sqs.us-east-1.amazonaws.com/123456789012/requests",
  responses: "https://sqs.us-east-1.amazonaws.com/123456789012/responses",
  pinSources: true, verifySources: true, sourceBucket: "cms-pdf-sources",
  prefixTemplates: JSON.stringify(["pi-attachments/{tenant}/", "{tenant}/agent-pi-sources/"]),
};

test("regular deployment binds an exact tenant, job boundary, queues and namespace", () => {
  const deployment = resolveRegularAgentDeployment(base);
  assert.equal(deployment?.tenantId, 2);
  assert.equal(deployment?.newJobsSince, base.since);
  assert.deepEqual(deployment?.sourcePrefixes, ["pi-attachments/2/", "2/agent-pi-sources/"]);
  assert.equal(resolveRegularAgentDeployment({ ...base, enabled: false }), null);
});

test("regular deployment fails closed on test mode, queue, storage or pin drift", () => {
  for (const invalid of [
    { isolated: true }, { responses: base.requests }, { region: "eu-west-1" },
    { account: "123456789013" }, { verifySources: false }, { since: "today" },
    { pins: "{}" }, { prefixTemplates: '["pi-attachments/"]' },
    { requests: `${base.requests}?access=override` },
  ]) assert.throws(() => resolveRegularAgentDeployment({ ...base, ...invalid }));
});
