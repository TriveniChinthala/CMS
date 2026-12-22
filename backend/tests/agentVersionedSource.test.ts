import "./helpers/loadTestEnv.js";
import { it, mock } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import crypto from "node:crypto";
import { S3Client } from "@aws-sdk/client-s3";
import {
  buildS3DriverFromRow,
  encryptS3Secret,
  type StorageDriver,
} from "../src/services/storageConfig.js";
import {
  captureAgentSourceVersion,
  verifyPinnedSourceRead,
} from "../src/services/agentStudio/sourceIdentity.js";
const digest = (b: Buffer) =>
  crypto.createHash("sha256").update(b).digest("hex");
function store() {
  const versions = new Map([["v1", Buffer.from("original")]]);
  let latest = "v1";
  let reads: string[] = [];
  const driver = {
    provider: "s3",
    getSourceVersion: async () => ({
      s3_version_id: latest,
      size_bytes: versions.get(latest)!.length,
    }),
    readSourceVersionStream: async (_p: string, v: string) => {
      reads.push(v);
      if (!versions.has(v)) throw Error("missing secret provider detail");
      return Readable.from([versions.get(v)!]);
    },
  } as unknown as StorageDriver;
  return {
    driver,
    versions,
    reads,
    replace() {
      latest = "v2";
      versions.set("v2", Buffer.from("replaced"));
    },
  };
}
it("retains and verifies original version after current bytes are replaced", async () => {
  const s = store();
  const pinned = await captureAgentSourceVersion(
    s.driver,
    "authorized",
    async () => true,
  );
  s.replace();
  await verifyPinnedSourceRead(s.driver, "authorized", pinned);
  assert.deepEqual(s.reads, ["v1", "v1"]);
  assert.equal(pinned.sha256, digest(Buffer.from("original")));
  assert.equal(pinned.size_bytes, 8);
});
it("rejects concurrent CMS revision association changes", async () => {
  const s = store();
  await assert.rejects(
    () => captureAgentSourceVersion(s.driver, "authorized", async () => false),
    /CMS source changed/,
  );
});
it("fails if a pinned version disappears without reading latest", async () => {
  const s = store();
  const pin = await captureAgentSourceVersion(
    s.driver,
    "authorized",
    async () => true,
  );
  s.replace();
  s.versions.delete("v1");
  await assert.rejects(
    () => verifyPinnedSourceRead(s.driver, "authorized", pin),
    /no latest-version fallback/,
  );
  assert.deepEqual(s.reads, ["v1", "v1"]);
});
it("rejects wrong checksum even if VersionId and byte count match", async () => {
  const s = store();
  const pin = await captureAgentSourceVersion(
    s.driver,
    "authorized",
    async () => true,
  );
  s.versions.set("v1", Buffer.from("tampered"));
  await assert.rejects(
    () => verifyPinnedSourceRead(s.driver, "authorized", pin),
    /checksum/,
  );
});
it("rejects stores lacking immutable versions, null VersionId and unknown sizes", async () => {
  for (const identity of [
    { s3_version_id: "null", size_bytes: 8 },
    { s3_version_id: "v1", size_bytes: NaN },
    { s3_version_id: "", size_bytes: 8 },
  ]) {
    const s = store();
    s.driver.getSourceVersion = async () => identity;
    await assert.rejects(() =>
      captureAgentSourceVersion(s.driver, "authorized", async () => true),
    );
  }
  await assert.rejects(() =>
    captureAgentSourceVersion(
      { provider: "local" } as StorageDriver,
      "x",
      async () => true,
    ),
  );
});
it("checks size limit before reading and rejects truncated version data", async () => {
  const s = store();
  await assert.rejects(() =>
    captureAgentSourceVersion(s.driver, "authorized", async () => true, 7),
  );
  assert.equal(s.reads.length, 0);
  s.driver.getSourceVersion = async () => ({
    s3_version_id: "v1",
    size_bytes: 9,
  });
  await assert.rejects(
    () => captureAgentSourceVersion(s.driver, "authorized", async () => true),
    /length/,
  );
});
it("existing S3 driver requests the exact AWS VersionId and verifies returned identity", async () => {
  const requests: any[] = [];
  let wrong = false;
  let body: Readable;
  const stub = mock.method(S3Client.prototype, "send", async (command: any) => {
    requests.push(command.input);
    if (command.constructor.name === "HeadObjectCommand")
      return { VersionId: "aws-v1", ContentLength: 8 };
    body = Readable.from([Buffer.from("original")]);
    return { VersionId: wrong ? "aws-other" : "aws-v1", Body: body };
  });
  try {
    const d = buildS3DriverFromRow({
      tenant_id: 1,
      bucket_name: "synthetic-bucket",
      region: "us-east-1",
      access_key_id: "synthetic-key",
      secret_access_key_enc: encryptS3Secret("synthetic-test-only"),
      path_prefix: "tenant-prefix/",
      enabled: 1,
      updated_at: null,
    });
    const pin = await captureAgentSourceVersion(
      d,
      "1/pi.pdf",
      async () => true,
    );
    assert.equal(pin.s3_version_id, "aws-v1");
    assert.equal(requests[1].VersionId, "aws-v1");
    assert.equal(requests[1].Key, "tenant-prefix/1/pi.pdf");
    wrong = true;
    await assert.rejects(() => verifyPinnedSourceRead(d, "1/pi.pdf", pin));
    assert.equal(body!.destroyed, true);
  } finally {
    stub.mock.restore();
  }
});
