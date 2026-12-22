import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { prepareLocalPiSource } from "../src/services/agentStudio/piSourcePreparation.js";
import type { StorageDriver } from "../src/services/storageConfig.js";

test("a local PI attachment is copied conditionally and pinned without changing its source", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cms-pi-preparation-test-"));
  t.after(async () => {
    await fs.unlink(path.join(root, "pi-attachments/2/asset.pdf"));
    await fs.rmdir(path.join(root, "pi-attachments/2"));
    await fs.rmdir(path.join(root, "pi-attachments"));
    await fs.rmdir(root);
  });
  const relative = "pi-attachments/2/asset.pdf";
  const original = Buffer.from("%PDF-synthetic\n");
  await fs.mkdir(path.join(root, "pi-attachments/2"), { recursive: true });
  await fs.writeFile(path.join(root, relative), original);
  const digest = crypto.createHash("sha256").update(original).digest("hex");
  let content = Buffer.alloc(0);
  let key = "";
  let uploads = 0;
  const driver = {
    provider: "s3",
    async writeAgentSource(objectKey, file, bytes, sha, owner) {
      uploads++;
      key = objectKey;
      assert.equal(bytes, original.length);
      assert.equal(sha, digest);
      assert.equal(owner, "123456789012");
      content = await fs.readFile(file);
    },
    async getSourceVersion() { return { s3_version_id: "version-1", size_bytes: content.length }; },
    async readSourceVersionStream(objectKey, version) {
      assert.equal(objectKey, key);
      assert.equal(version, "version-1");
      return Readable.from([content]);
    },
  } satisfies Pick<StorageDriver, "provider" | "writeAgentSource" | "getSourceVersion" | "readSourceVersionStream">;
  const options = {
    tenantId: 2, piId: 21, revision: "4", relative, recordedSize: original.length,
    account: "123456789012", driver: driver as StorageDriver, sourceStillMatches: async () => true,
    resolveReference: (objectKey: string) => ({ bucket: "source-bucket", region: "us-east-1", object_key: objectKey }),
  };
  const pinned = await prepareLocalPiSource(options, root);
  assert.equal(pinned.sha256, digest);
  assert.equal(pinned.size_bytes, original.length);
  assert.match(pinned.object_key, /^2\/agent-pi-sources\/21\//);
  assert.deepEqual(await fs.readFile(path.join(root, relative)), original);
  await assert.rejects(prepareLocalPiSource({ ...options, tenantId: 3 }, root), /tenant attachment namespace/);
  await assert.rejects(prepareLocalPiSource({ ...options, sourceStillMatches: async () => false }, root), /changed/);
  assert.equal(uploads, 1);
});
