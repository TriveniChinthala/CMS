import crypto from "node:crypto";
import type { Readable } from "node:stream";
import type { StorageDriver } from "../storageConfig.js";
import { AgentStudioError } from "./agents.js";
/** Existing DocumentRef.sha256: opt-in byte pinning, not a claim of S3 retention. */
export async function captureAgentSourceSha256(
  driver: StorageDriver,
  path: string,
  maxBytes = 128 * 1024 * 1024,
): Promise<string> {
  if (!driver.readStream)
    throw new AgentStudioError(
      503,
      "source_verification_unavailable",
      "Storage cannot provide bounded source verification.",
    );
  let stream: Readable | undefined;
  try {
    stream = (await driver.readStream(path)) as Readable;
    const hash = crypto.createHash("sha256");
    let bytes = 0;
    for await (const chunk of stream) {
      if (!Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array))
        throw new Error("non_binary_source");
      bytes += chunk.byteLength;
      if (bytes > maxBytes)
        throw new AgentStudioError(
          413,
          "agent_source_too_large",
          "Source exceeds the 128 MiB agent verification limit.",
        );
      hash.update(chunk);
    }
    if (!bytes)
      throw new AgentStudioError(
        409,
        "empty_agent_source",
        "Source attachment is empty.",
      );
    return hash.digest("hex");
  } catch (e) {
    if (e instanceof AgentStudioError) throw e;
    throw new AgentStudioError(
      503,
      "source_verification_failed",
      "Source bytes could not be verified; no job was submitted.",
    );
  } finally {
    stream?.destroy();
  }
}

export interface PinnedAgentSourceVersion {
  s3_version_id: string;
  sha256: string;
  size_bytes: number;
}
function isMissingS3ObjectError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  const code = e.name ?? e.Code;
  return code === "NotFound" || code === "NoSuchKey" || e.$metadata?.httpStatusCode === 404;
}

/** Check retained object metadata before offering the mapped PI form. */
export async function checkAgentSourceVersion(
  driver: StorageDriver,
  path: string,
  maxBytes = 128 * 1024 * 1024,
  subjectLabel?: string,
): Promise<Omit<PinnedAgentSourceVersion, "sha256">> {
  if (driver.provider !== "s3" || !driver.getSourceVersion || !driver.readSourceVersionStream)
    throw new AgentStudioError(409, "source_versioning_required", "An approved version-capable source store is required.");
  let identity;
  try {
    identity = await driver.getSourceVersion(path);
  } catch (error) {
    if ((error as { code?: string })?.code === "source_versioning_unavailable")
      throw new AgentStudioError(409, "source_versioning_required",
        "The PDF has no retained S3 version. Attach a PDF from versioned storage.");
    if (isMissingS3ObjectError(error)) {
      const ref = driver.getObjectReference?.(path);
      const name = subjectLabel?.trim() || path;
      const where = ref?.bucket ? ` storage bucket "${ref.bucket}"` : " source storage";
      throw new AgentStudioError(
        409,
        "source_object_missing",
        `The attachment "${name}" is not present in the configured${where}. If this record was copied from another environment, copy its original file into this environment's storage or re-upload the PDF.`,
      );
    }
    throw new AgentStudioError(503, "source_version_unavailable",
      "CMS could not look up the PDF in its source storage. Ask the storage operator to verify that the attachment exists and is readable.");
  }
  if (!identity.s3_version_id || identity.s3_version_id === "null" ||
      identity.s3_version_id !== identity.s3_version_id.trim() ||
      !/^[\x20-\x7e]{1,1024}$/.test(identity.s3_version_id) ||
      !Number.isSafeInteger(identity.size_bytes) || identity.size_bytes <= 0)
    throw new AgentStudioError(409, "source_versioning_required",
      "The PDF lacks an immutable object version or has no content. Attach a non-empty PDF from versioned storage.");
  if (identity.size_bytes > maxBytes)
    throw new AgentStudioError(413, "agent_source_too_large", "Source exceeds the agent verification byte limit.");
  return identity;
}

/** Existing driver + exact immutable version; no latest-object fallback or retention claim. */
export async function captureAgentSourceVersion(
  driver: StorageDriver,
  path: string,
  sourceStillMatches: () => Promise<boolean>,
  maxBytes = 128 * 1024 * 1024,
  subjectLabel?: string,
): Promise<PinnedAgentSourceVersion> {
  const identity = await checkAgentSourceVersion(driver, path, maxBytes, subjectLabel);
  let stream: Readable | undefined;
  try {
    stream = (await driver.readSourceVersionStream!(
      path,
      identity.s3_version_id,
    )) as Readable;
    const hash = crypto.createHash("sha256");
    let bytes = 0;
    for await (const chunk of stream) {
      if (!Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array))
        throw new Error("non_binary_source");
      bytes += chunk.byteLength;
      if (bytes > maxBytes)
        throw new AgentStudioError(
          413,
          "agent_source_too_large",
          "Source exceeds the agent verification byte limit.",
        );
      hash.update(chunk);
    }
    if (bytes !== identity.size_bytes)
      throw new AgentStudioError(
        409,
        "source_size_mismatch",
        "Pinned source length changed or is incomplete.",
      );
    if (!(await sourceStillMatches()))
      throw new AgentStudioError(
        409,
        "source_revision_changed",
        "CMS source changed while its immutable identity was captured. Submit a new intent.",
      );
    return { ...identity, sha256: hash.digest("hex") };
  } catch (e) {
    if (e instanceof AgentStudioError) throw e;
    throw new AgentStudioError(
      503,
      "source_version_unavailable",
      "Pinned source could not be read and verified; no latest-version fallback is permitted.",
    );
  } finally {
    stream?.destroy();
  }
}
/** Check a pinned read before parsing or extraction. Binary hash is exact bytes. */
export async function verifyPinnedSourceRead(
  driver: StorageDriver,
  path: string,
  identity: PinnedAgentSourceVersion,
): Promise<void> {
  const captured = await captureAgentSourceVersion(
    {
      ...driver,
      provider: driver.provider,
      getSourceVersion: async () => identity,
      readSourceVersionStream: driver.readSourceVersionStream?.bind(driver),
    } as StorageDriver,
    path,
    async () => true,
  );
  if (captured.sha256 !== identity.sha256)
    throw new AgentStudioError(
      409,
      "source_checksum_mismatch",
      "Pinned source checksum does not match.",
    );
}
