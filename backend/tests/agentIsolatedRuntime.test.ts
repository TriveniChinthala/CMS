import "./helpers/loadTestEnv.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { it } from "node:test";
import {
  CreateBucketCommand,
  PutBucketVersioningCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { CreateQueueCommand, SQSClient } from "@aws-sdk/client-sqs";
import { config } from "../src/config/env.js";
import {
  agentAwsClientOverrides,
  agentRuntimeReadiness,
  resolveIsolatedAgentAwsEndpoint,
} from "../src/services/agentStudio/runtimeConfig.js";
import { captureAgentSourceVersion } from "../src/services/agentStudio/sourceIdentity.js";
import {
  AwsSqsAdapter,
  type AgentSqsEnvelope,
} from "../src/services/agentStudio/sqsAdapter.js";
import {
  buildS3DriverFromRow,
  encryptS3Secret,
} from "../src/services/storageConfig.js";

const local = "http://127.0.0.1:9324";
const allowed = {
  nodeEnv: "test",
  isolatedTest: true,
  endpoint: local,
  metadataDisabled: true,
};

it("requires the test environment, explicit isolation and disabled metadata discovery", () => {
  assert.equal(resolveIsolatedAgentAwsEndpoint(allowed), local);
  assert.equal(
    resolveIsolatedAgentAwsEndpoint({
      ...allowed,
      nodeEnv: "production",
      isolatedTest: false,
      endpoint: null,
    }),
    null,
  );
  for (const override of [
    { nodeEnv: "production" },
    { nodeEnv: "development" },
    { isolatedTest: false },
    { metadataDisabled: false },
    { endpoint: null },
    { endpoint: "https://127.0.0.1:9324" },
    { endpoint: "http://localhost:9324" },
    { endpoint: "http://127.0.0.1:9324/path" },
    { endpoint: "http://127.0.0.1:9324?query" },
    { endpoint: "http://127.0.0.1:9324#fragment" },
    { endpoint: "http://127.0.0.1:65536" },
    { endpoint: "http://127.0.0.1.evil.invalid:9324" },
    { endpoint: "http://user@127.0.0.1:9324" },
  ]) {
    assert.throws(
      () => resolveIsolatedAgentAwsEndpoint({ ...allowed, ...override }),
      /Agent AWS isolation/,
    );
  }
});

it("requires distinct queues at the selected endpoint and preserves the standard HTTPS gate", () => {
  const queues = {
    sqsRegion: "us-east-1",
    requestsQueueUrl: local + "/123456789012/requests",
    responsesQueueUrl: local + "/123456789012/responses",
  };
  assert.equal(agentRuntimeReadiness(queues).ready, false);
  const isolated = { ...queues, isolatedAwsEndpoint: local };
  assert.equal(agentRuntimeReadiness(isolated).ready, true);
  for (const responsesQueueUrl of [
    queues.requestsQueueUrl,
    local + "/123456789012/requests/",
    local + "/",
    queues.responsesQueueUrl + "?x=1",
    "http://127.0.0.1:9325/123456789012/responses",
    "http://127.0.0.2:9324/123456789012/responses",
    "https://sqs.us-east-1.amazonaws.com/123456789012/responses",
  ]) {
    assert.equal(
      agentRuntimeReadiness({ ...isolated, responsesQueueUrl }).ready,
      false,
    );
  }
  assert.equal(
    agentRuntimeReadiness({
      ...queues,
      requestsQueueUrl:
        "https://sqs.us-east-1.amazonaws.com/123456789012/requests",
      responsesQueueUrl:
        "https://sqs.us-east-1.amazonaws.com/123456789012/responses",
    }).ready,
    true,
  );
});

const endpoint = config.agentStudio.isolatedAwsEndpoint;
it(
  "uses the existing SDK adapters to emit a CMS pin and UUID envelopes on Moto",
  { skip: endpoint === null },
  async () => {
    assert.ok(endpoint);
    const region = "us-east-1";
    const options = agentAwsClientOverrides(endpoint);
    const sqs = new SQSClient({ region, ...options });
    const s3 = new S3Client({
      region,
      ...agentAwsClientOverrides(endpoint),
      forcePathStyle: true,
    });
    const adapter = new AwsSqsAdapter({ region, isolatedEndpoint: endpoint });
    try {
      const token = randomUUID();
      const requests = (
        await sqs.send(
          new CreateQueueCommand({ QueueName: "agent-request-" + token }),
        )
      ).QueueUrl;
      const responses = (
        await sqs.send(
          new CreateQueueCommand({ QueueName: "agent-response-" + token }),
        )
      ).QueueUrl;
      assert.ok(requests && responses);
      assert.equal(
        agentRuntimeReadiness({
          requestsQueueUrl: requests,
          responsesQueueUrl: responses,
          sqsRegion: region,
          isolatedAwsEndpoint: endpoint,
        }).ready,
        true,
      );
      await assert.rejects(
        adapter.sendMessage(
          "https://sqs.us-east-1.amazonaws.com/123456789012/remote",
          {
            event_id: token,
            job_id: token,
            type: "start",
          },
        ),
        /isolated Agent AWS endpoint/,
      );
      const bucket = "cms-compat-" + token;
      await s3.send(new CreateBucketCommand({ Bucket: bucket }));
      await s3.send(
        new PutBucketVersioningCommand({
          Bucket: bucket,
          VersioningConfiguration: { Status: "Enabled" },
        }),
      );
      const driver = buildS3DriverFromRow({
        tenant_id: 1,
        bucket_name: bucket,
        region,
        access_key_id: "unused-during-isolation",
        secret_access_key_enc: encryptS3Secret("unused-during-isolation"),
        path_prefix: "documents/",
        enabled: 1,
        updated_at: null,
      });
      const path = "1/9/fixture.pdf";
      const bytes = Buffer.from(
        "Synthetic CMS-to-Worker versioned source fixture\n",
      );
      await driver.write(path, bytes);
      assert.ok(driver.getObjectReference);
      const storage = {
        ...driver.getObjectReference(path),
        ...(await captureAgentSourceVersion(driver, path, async () => true)),
      };
      assert.equal(storage.size_bytes, bytes.length);
      const latest = Buffer.from("Replacement fixture version");
      await driver.write(path, latest);
      assert.notEqual(
        (await captureAgentSourceVersion(driver, path, async () => true))
          .s3_version_id,
        storage.s3_version_id,
      );

      const events = (["start", "resume", "done"] as const).map(
        (type): AgentSqsEnvelope => ({
          event_id: randomUUID(),
          job_id: token,
          type,
        }),
      );
      for (const event of events) {
        await adapter.sendMessage(
          event.type === "done" ? responses : requests,
          event,
        );
      }
      if (process.env.INT001A_CONTRACT_FIXTURE) {
        await writeFile(
          process.env.INT001A_CONTRACT_FIXTURE,
          JSON.stringify(
            {
              endpoint,
              region,
              requests,
              responses,
              events,
              source_bytes_base64: bytes.toString("base64"),
              manifest: {
                document_id: 9,
                document_version_id: 7,
                brand_id: null,
                inputs: {
                  file: {
                    document_id: "9",
                    version_id: "7",
                    object_key: storage.object_key,
                    sha256: storage.sha256,
                  },
                },
                references: [
                  {
                    kind: "cms_asset",
                    asset_id: 1,
                    document_id: 9,
                    document_version_id: 7,
                    storage,
                  },
                ],
              },
            },
            null,
            2,
          ) + "\n",
          { flag: "wx" },
        );
      }
    } finally {
      sqs.destroy();
      s3.destroy();
      adapter.destroy();
    }
  },
);
