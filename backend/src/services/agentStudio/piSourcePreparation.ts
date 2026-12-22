import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { UPLOADS_ROOT } from "../assetStorage.js";
import type { StorageDriver } from "../storageConfig.js";
import { AgentStudioError } from "./agents.js";
import { captureAgentSourceVersion } from "./sourceIdentity.js";

const maxBytes = 128 * 1024 * 1024;

export async function localPiSourcePath(tenantId: number, relative: string, uploadsRoot = UPLOADS_ROOT): Promise<string> {
  if (!relative.startsWith(`pi-attachments/${tenantId}/`) || !/^[A-Za-z0-9_-]+\.pdf$/i.test(path.posix.basename(relative)) ||
      path.posix.dirname(relative) !== `pi-attachments/${tenantId}`) {
    throw new AgentStudioError(409, "pi_source_path_not_supported", "The PI PDF is outside the supported tenant attachment namespace.");
  }
  try {
    const real = await fs.promises.realpath(path.join(uploadsRoot, relative));
    const root = await fs.promises.realpath(uploadsRoot);
    const expected = path.join(root, "pi-attachments", String(tenantId), path.posix.basename(relative));
    if (real !== expected || !(await fs.promises.stat(real)).isFile()) throw new Error("unexpected_path");
    return real;
  } catch {
    throw new AgentStudioError(409, "pi_source_file_unavailable", "The original PI attachment cannot be read safely from local storage.");
  }
}

export async function localAssetSourcePath(
  tenantId: number,
  documentId: number,
  relative: string,
  uploadsRoot = UPLOADS_ROOT,
): Promise<string> {
  const expectedDir = `${tenantId}/${documentId}`;
  const base = path.posix.basename(relative);
  if (
    !relative.startsWith(`${expectedDir}/`) ||
    !/^[A-Za-z0-9_.-]+\.pdf$/i.test(base) ||
    base.includes("..") ||
    path.posix.dirname(relative) !== expectedDir
  ) {
    throw new AgentStudioError(
      409,
      "asset_source_path_not_supported",
      "The PDF attachment is outside the supported tenant document namespace.",
    );
  }
  try {
    const real = await fs.promises.realpath(path.join(uploadsRoot, relative));
    const root = await fs.promises.realpath(uploadsRoot);
    const expected = path.join(root, String(tenantId), String(documentId), base);
    if (real !== expected || !(await fs.promises.stat(real)).isFile()) throw new Error("unexpected_path");
    return real;
  } catch {
    throw new AgentStudioError(
      409,
      "asset_source_file_unavailable",
      `The local PDF attachment "${base}" is not present on disk.`,
    );
  }
}

export async function prepareLocalAssetSource(
  options: {
    tenantId: number;
    documentId: number;
    documentVersionId: number;
    assetId: number;
    relative: string;
    recordedSize: number | string | null;
    driver: StorageDriver;
    account: string;
    sourceStillMatches: () => Promise<boolean>;
    resolveReference: (path: string) => { bucket: string; region: string; object_key: string };
  },
  uploadsRoot = UPLOADS_ROOT,
) {
  const { driver, account, sourceStillMatches } = options;
  if (!driver.writeAgentSource)
    throw new AgentStudioError(
      503,
      "asset_staging_unavailable",
      "No approved versioned destination is configured for this PDF attachment.",
    );
  const source = await localAssetSourcePath(
    options.tenantId,
    options.documentId,
    options.relative,
    uploadsRoot,
  );
  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "cms-doc-source-"));
  const snapshot = path.join(tempDir, "source.pdf");
  try {
    let bytes = 0;
    const hash = crypto.createHash("sha256");
    const before = await fs.promises.stat(source, { bigint: true });
    await pipeline(
      fs.createReadStream(source),
      new Transform({
        transform(chunk: Buffer, _encoding, done) {
          bytes += chunk.length;
          if (bytes > maxBytes)
            return done(new AgentStudioError(413, "agent_source_too_large", "The PDF exceeds the 128 MiB source limit."));
          hash.update(chunk);
          done(null, chunk);
        },
      }),
      fs.createWriteStream(snapshot, { flags: "wx", mode: 0o600 }),
    );
    const after = await fs.promises.stat(source, { bigint: true });
    if (
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    )
      throw new AgentStudioError(409, "source_revision_changed", "The local PDF changed while it was being read.");
    if (!bytes || (options.recordedSize != null && Number(options.recordedSize) !== bytes))
      throw new AgentStudioError(409, "source_size_mismatch", "The local PDF does not match its CMS attachment size.");
    if (!(await sourceStillMatches()))
      throw new AgentStudioError(409, "source_revision_changed", "The attachment changed while it was being prepared.");
    const sha = hash.digest("hex");
    const revision = crypto
      .createHash("sha256")
      .update(`${options.documentVersionId}\0${options.assetId}\0${options.relative}`)
      .digest("hex");
    const key = `${options.tenantId}/agent-document-sources/${options.documentId}/${revision}/${sha}.pdf`;
    const reference = options.resolveReference(key);
    await driver.writeAgentSource(key, snapshot, bytes, sha, account);
    const version = await captureAgentSourceVersion(driver, key, sourceStillMatches);
    if (version.sha256 !== sha || version.size_bytes !== bytes)
      throw new AgentStudioError(409, "source_checksum_mismatch", "The versioned PDF copy does not match the original attachment.");
    return { ...reference, ...version };
  } catch (error) {
    if (error instanceof AgentStudioError) throw error;
    throw new AgentStudioError(
      503,
      "asset_staging_failed",
      "The local PDF could not be copied into approved versioned storage. No job was submitted.",
    );
  } finally {
    await fs.promises.unlink(snapshot).catch(() => undefined);
    await fs.promises.rmdir(tempDir).catch(() => undefined);
  }
}

export async function prepareLocalPiSource(options: {
  tenantId: number; piId: number; revision: string; relative: string; recordedSize: number | string | null;
  driver: StorageDriver; account: string; sourceStillMatches: () => Promise<boolean>;
  resolveReference: (path: string) => { bucket: string; region: string; object_key: string };
}, uploadsRoot = UPLOADS_ROOT) {
  const { driver, account, sourceStillMatches } = options;
  if (!driver.writeAgentSource) throw new AgentStudioError(503, "pi_staging_unavailable", "No approved versioned destination is configured for this PI PDF.");
  const source = await localPiSourcePath(options.tenantId, options.relative, uploadsRoot);
  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "cms-pi-source-"));
  const snapshot = path.join(tempDir, "source.pdf");
  try {
    let bytes = 0;
    const hash = crypto.createHash("sha256");
    const before = await fs.promises.stat(source, { bigint: true });
    await pipeline(fs.createReadStream(source), new Transform({ transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      if (bytes > maxBytes) return done(new AgentStudioError(413, "agent_source_too_large", "The PI PDF exceeds the 128 MiB source limit."));
      hash.update(chunk);
      done(null, chunk);
    } }), fs.createWriteStream(snapshot, { flags: "wx", mode: 0o600 }));
    const after = await fs.promises.stat(source, { bigint: true });
    if (before.ino !== after.ino || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs)
      throw new AgentStudioError(409, "source_revision_changed", "The original PI attachment changed while it was being read.");
    if (!bytes || (options.recordedSize != null && Number(options.recordedSize) !== bytes))
      throw new AgentStudioError(409, "source_size_mismatch", "The original PI PDF does not match its CMS attachment size.");
    if (!(await sourceStillMatches()))
      throw new AgentStudioError(409, "source_revision_changed", "The PI attachment changed while it was being prepared.");
    const sha = hash.digest("hex");
    const revision = crypto.createHash("sha256").update(options.revision + "\0" + options.relative).digest("hex");
    const key = `${options.tenantId}/agent-pi-sources/${options.piId}/${revision}/${sha}.pdf`;
    const reference = options.resolveReference(key);
    await driver.writeAgentSource(key, snapshot, bytes, sha, account);
    const version = await captureAgentSourceVersion(driver, key, sourceStillMatches);
    if (version.sha256 !== sha || version.size_bytes !== bytes)
      throw new AgentStudioError(409, "source_checksum_mismatch", "The versioned PI copy does not match the original attachment.");
    return { ...reference, ...version };
  } catch (error) {
    if (error instanceof AgentStudioError) throw error;
    throw new AgentStudioError(503, "pi_staging_failed", "The PI PDF could not be copied into approved versioned storage. No job was submitted.");
  } finally {
    await fs.promises.unlink(snapshot).catch(() => undefined);
    await fs.promises.rmdir(tempDir).catch(() => undefined);
  }
}
