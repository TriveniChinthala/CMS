import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { config } from "../../config/env.js";
import { AgentStudioError } from "./agents.js";
import { agentAwsClientOverrides } from "./runtimeConfig.js";
export function assertArtifactKey(
  tenantId: number,
  jobId: string,
  key: string,
): void {
  const prefix =
    config.agentStudio.artifactsPrefix + tenantId + "/" + jobId + "/";
  if (
    !key.startsWith(prefix) ||
    !key.slice(prefix.length) ||
    /[\u0000-\u001f\u007f]/.test(key) ||
    key.split("/").some((part) => !part || part === ".") ||
    key.includes("..") ||
    key.includes("\\") ||
    key.includes("%") ||
    key.includes("://")
  )
    throw new AgentStudioError(
      409,
      "invalid_artifact_key",
      "Artifact is outside the tenant/job prefix.",
    );
}
export async function signAgentArtifact(
  tenantId: number,
  jobId: string,
  key: string,
): Promise<string> {
  assertArtifactKey(tenantId, jobId, key);
  if (!config.agentStudio.artifactsBucket)
    throw new AgentStudioError(
      503,
      "artifacts_unconfigured",
      "Agent artifact bucket is not configured.",
    );
  const client = new S3Client({
    region: config.agentStudio.sqsRegion ?? undefined,
    ...agentAwsClientOverrides(config.agentStudio.isolatedAwsEndpoint),
    forcePathStyle: config.agentStudio.isolatedAwsEndpoint !== null,
  });
  try {
    return await getSignedUrl(
      client as unknown as Parameters<typeof getSignedUrl>[0],
      new GetObjectCommand({
        Bucket: config.agentStudio.artifactsBucket,
        Key: key,
      }) as unknown as Parameters<typeof getSignedUrl>[1],
      { expiresIn: 300 },
    );
  } finally {
    client.destroy();
  }
}
