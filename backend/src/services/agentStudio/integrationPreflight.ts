import { z } from "zod";
import { agentRuntimeReadiness } from "./runtimeConfig.js";
const proof = z
  .object({ approved: z.boolean(), evidence: z.string() })
  .strict();
export const readinessSchema = z
  .object({
    schema_version: z.literal(1),
    database: z
      .object({
        host: z.string().min(1),
        port: z.number().int().positive(),
        name: z.string().min(1),
        role: z.string().min(1),
        server_major: z.number().int().positive().nullable(),
      })
      .strict(),
    queues: z
      .object({
        requests_url: z.string(),
        responses_url: z.string(),
        region: z.string(),
      })
      .strict(),
    artifacts: z
      .object({ bucket: z.string(), region: z.string(), prefix: z.string() })
      .strict(),
    source: z
      .object({
        bucket: z.string(),
        region: z.string(),
        prefixes: z.array(z.string()),
      })
      .strict(),
    tools: z.array(
      z
        .object({
          name: z.string(),
          version: z.string(),
          metadata_sha256: z.string().regex(/^[a-f0-9]{64}$/i),
        })
        .strict(),
    ),
    pin_s3_versions: z.boolean(),
    approvals: z
      .object({ resolver: proof, source_contract: proof, retention: proof })
      .strict(),
    worker: z
      .object({
        revision: z.string(),
        canonical_workflow: z.boolean(),
        rls_store: z.boolean(),
        fenced_checkpoints: z.boolean(),
        response_outbox: z.boolean(),
        versioned_source_reads: z.boolean(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type IntegrationReadiness = z.infer<typeof readinessSchema>;
export interface PreflightCheck {
  code: string;
  passed: boolean;
}
const configured=(s:string)=>s.trim().length>0&&!/REPLACE|PLACEHOLDER|example\.invalid|[<>]/i.test(s);
const normHost = (s: string) =>
  ["localhost", "127.0.0.1", "::1"].includes(s.toLowerCase())
    ? "loopback"
    : s.toLowerCase();
const prefix = (s: string) => (s.endsWith("/") ? s : s + "/");
const safePrefix = (s: string) =>
  !!s &&
  s !== "/" &&
  !s.startsWith("/") &&
  !s.includes("..") &&
  !/[\\%\u0000-\u001f]/.test(s);
export function integrationPreflight(
  cmsValue: unknown,
  workerValue: unknown,
  expectedDatabase: string,
  expectedMajor = 16,
  isolatedAwsEndpoint: string | null = null,
) {
  const cms = readinessSchema.safeParse(cmsValue),
    worker = readinessSchema.safeParse(workerValue);
  const checks: PreflightCheck[] = [];
  const check = (code: string, passed: boolean) =>
    checks.push({ code, passed });
  if (!cms.success || !worker.success)
    return {
      ready: false,
      checks: [
        { code: "invalid_or_secret_bearing_readiness_shape", passed: false },
      ],
      scope: "offline receipt comparison only",
    };
  const a = cms.data,
    b = worker.data;
  check(
    "explicit_isolated_database",
    /^[a-z][a-z0-9_]*(?:_test|_integration)$/.test(expectedDatabase),
  );
  check(
    "same_database",
    normHost(a.database.host) === normHost(b.database.host) &&
      a.database.port === b.database.port &&
      a.database.name === expectedDatabase &&
      b.database.name === expectedDatabase,
  );
  check(
    "target_postgresql_runtime",
    a.database.server_major === expectedMajor &&
      b.database.server_major === expectedMajor,
  );
  check(
    "worker_identity_distinct_from_cms",
    configured(b.database.role) && a.database.role !== b.database.role &&
      !["postgres", "root", "agent_worker_role"].includes(b.database.role),
  );
  check(
    "queue_configuration_valid",
    configured(a.queues.requests_url) && configured(a.queues.responses_url) && configured(a.queues.region) && agentRuntimeReadiness({
      requestsQueueUrl: a.queues.requests_url,
      responsesQueueUrl: a.queues.responses_url,
      sqsRegion: a.queues.region,
      isolatedAwsEndpoint,
    }).ready,
  );
  check("same_request_queue", a.queues.requests_url === b.queues.requests_url);
  check(
    "same_response_queue",
    a.queues.responses_url === b.queues.responses_url,
  );
  check(
    "same_queue_region",
    !!a.queues.region && a.queues.region === b.queues.region,
  );
  check(
    "same_artifact_storage",
    configured(a.artifacts.bucket) && configured(a.artifacts.region) &&
      a.artifacts.bucket === b.artifacts.bucket &&
      !!a.artifacts.region &&
      a.artifacts.region === b.artifacts.region &&
      safePrefix(a.artifacts.prefix) &&
      prefix(a.artifacts.prefix) === prefix(b.artifacts.prefix),
  );
  check(
    "same_source_storage",
    configured(a.source.bucket) && configured(a.source.region) &&
      a.source.bucket === b.source.bucket &&
      !!a.source.region &&
      a.source.region === b.source.region &&
      a.source.prefixes.length > 0 &&
      a.source.prefixes.every(s=>safePrefix(s)&&configured(s)) &&
      JSON.stringify(a.source.prefixes.map(prefix).sort()) ===
        JSON.stringify(b.source.prefixes.map(prefix).sort()),
  );
  const at = a.tools.filter(
      (t) => t.name === "pdf_extract" && t.version === "2.0.0",
    ),
    bt = b.tools.filter(
      (t) => t.name === "pdf_extract" && t.version === "2.0.0",
    );
  check(
    "exact_pdf_v2_metadata",
    at.length === 1 &&
      bt.length === 1 &&
      at[0]!.metadata_sha256 === bt[0]!.metadata_sha256,
  );
  check(
    "immutable_manifest_enabled_on_both",
    a.pin_s3_versions && b.pin_s3_versions,
  );
  for (const decision of ["resolver", "source_contract", "retention"] as const)
    check(
      decision + "_approval_receipts",
      a.approvals[decision].approved &&
        b.approvals[decision].approved &&
        a.approvals[decision].evidence.trim().length > 0 &&
        b.approvals[decision].evidence.trim().length > 0,
    );
  check(
    "reported_worker_capabilities",
    !!b.worker &&
      !!b.worker.revision &&
      b.worker.canonical_workflow &&
      b.worker.rls_store &&
      b.worker.fenced_checkpoints &&
      b.worker.response_outbox &&
      b.worker.versioned_source_reads,
  );
  return {
    ready: checks.every((c) => c.passed),
    checks,
    scope:
      "Offline receipt comparison only; operator approvals and reported worker capabilities require actual DBA/owner verification.",
  };
}
