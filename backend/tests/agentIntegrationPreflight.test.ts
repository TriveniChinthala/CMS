import { it } from "node:test";
import assert from "node:assert/strict";
import {
  integrationPreflight,
  type IntegrationReadiness,
} from "../src/services/agentStudio/integrationPreflight.js";
function receipts() {
  const a: IntegrationReadiness = {
    schema_version: 1,
    database: {
      host: "127.0.0.1",
      port: 5432,
      name: "cms_agent_cms_integration_test",
      role: "cms_test_login",
      server_major: 16,
    },
    queues: {
      requests_url: "https://sqs.us-east-1.amazonaws.com/000000000000/requests",
      responses_url: "https://sqs.us-east-1.amazonaws.com/000000000000/responses",
      region: "us-east-1",
    },
    artifacts: {
      bucket: "synthetic-artifacts",
      region: "us-east-1",
      prefix: "agent-artifacts/",
    },
    source: {
      bucket: "synthetic-source",
      region: "us-east-1",
      prefixes: ["tenant-prefix/1/"],
    },
    tools: [
      {
        name: "pdf_extract",
        version: "2.0.0",
        metadata_sha256: "a".repeat(64),
      },
    ],
    pin_s3_versions: true,
    approvals: {
      resolver: { approved: true, evidence: "synthetic approval" },
      source_contract: { approved: true, evidence: "synthetic approval" },
      retention: { approved: true, evidence: "synthetic approval" },
    },
  };
  const b = structuredClone(a);
  b.database.role = "worker_test_login";
  b.worker = {
    revision: "synthetic-test",
    canonical_workflow: true,
    rls_store: true,
    fenced_checkpoints: true,
    response_outbox: true,
    versioned_source_reads: true,
  };
  return { a, b };
}
it("compares matching isolated config without contacting any service", () => {
  const { a, b } = receipts();
  assert.equal(integrationPreflight(a, b, a.database.name).ready, true);
});
it("accepts matching loopback queues only through the explicit isolation configuration", () => {
  const { a, b } = receipts();
  const endpoint = "http://127.0.0.1:9324";
  a.queues.requests_url = b.queues.requests_url = endpoint + "/123456789012/requests";
  a.queues.responses_url = b.queues.responses_url = endpoint + "/123456789012/responses";
  assert.equal(integrationPreflight(a, b, a.database.name).ready, false);
  assert.equal(integrationPreflight(a, b, a.database.name, 16, endpoint).ready, true);
  b.approvals.resolver.approved = false;
  assert.equal(integrationPreflight(a, b, a.database.name, 16, endpoint).ready, false);
});
for (const [name, mutate] of Object.entries({
  database: (b: IntegrationReadiness) => (b.database.name = "other_test"),
  queue: (b: IntegrationReadiness) =>
    (b.queues.requests_url = "https://example.invalid/other"),
  region: (b: IntegrationReadiness) => (b.source.region = "different"),
  artifact: (b: IntegrationReadiness) => (b.artifacts.prefix = "other/"),
  metadata: (b: IntegrationReadiness) =>
    (b.tools[0]!.metadata_sha256 = "b".repeat(64)),
  approval: (b: IntegrationReadiness) =>
    (b.approvals.resolver.approved = false),
  retention: (b: IntegrationReadiness) => (b.approvals.retention.evidence = ""),
  versionMode: (b: IntegrationReadiness) => (b.pin_s3_versions = false),
  worker: (b: IntegrationReadiness) => (b.worker!.rls_store = false),
  target: (b: IntegrationReadiness) => (b.database.server_major = 19),
}))
  it(`blocks mismatched or unapproved ${name}`, () => {
    const { a, b } = receipts();
    mutate(b);
    assert.equal(integrationPreflight(a, b, a.database.name).ready, false);
  });
it("fails closed on unknown secret-bearing shape and non-test database intent", () => {
  const { a, b } = receipts();
  assert.equal(
    integrationPreflight({ ...a, password: "do-not-print" }, b, a.database.name)
      .ready,
    false,
  );
  assert.equal(integrationPreflight(a, b, "production").ready, false);
  assert.doesNotMatch(
    JSON.stringify(
      integrationPreflight(
        { ...a, password: "do-not-print" },
        b,
        a.database.name,
      ),
    ),
    /do-not-print/,
  );
});

it("rejects leftover source and role placeholders even when two receipts match",()=>{const {a,b}=receipts();a.source.bucket=b.source.bucket='REPLACE_WITH_BUCKET';b.database.role='REPLACE_WITH_WORKER';assert.equal(integrationPreflight(a,b,a.database.name).ready,false);});
