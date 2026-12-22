import { config } from "../../config/env.js";
import { captureAgentSourceVersion, checkAgentSourceVersion } from "./sourceIdentity.js";
import crypto from "node:crypto";
import { getTenantDb, type TenantDb } from "../../db/pg/tenantDb.js";
import { canRead, type DocumentRow } from "../document.js";
import { resolveScanPdfPath, type ScannableAssetRow } from "../claimScan.js";
import { resolveEffectiveRoles } from "../delegation.js";
import { getDriverForAsset, getStorageDriver, type StorageDriver } from "../storageConfig.js";
import { localPiSourcePath, prepareLocalAssetSource, prepareLocalPiSource } from "./piSourcePreparation.js";
import {
  withAgentTx,
  writeRequiredAgentAudit as writeAudit,
} from "./agentDb.js";
import { AgentStudioError, type AgentVersionRow } from "./agents.js";
import { resolveActiveModelRevision, resolveActivePromptRevision } from "./modelsAndPrompts.js";
import { hasAgentPermission } from "./permissions.js";
import { collectProviderKeys, stepUsesModel, type ConfigSchema } from "./providerKeys.js";
import { regularCompletionAllowed, regularHarvestAllowed, toolAvailability } from "./catalog.js";
import { assertRuntimeConfigured, checkFeatureCompatibility, isSupportedFeature } from "./featureRegistry.js";
import { canonicalJsonString, isSharedManifestValue, matchesWorkflowInput } from "./specValidator.js";
import { getTenantAnthropicSettings, isTenantAnthropicConfigured } from "../tenantAnthropic.js";

export type CanonicalJobStatus =
  | "PENDING"
  | "QUEUED"
  | "RUNNING"
  | "WAITING_APPROVAL"
  | "RESUMING"
  | "COMPLETING"
  | "COMPLETED"
  | "DONE"
  | "FAILED"
  | "REJECTED"
  | "EXPIRED"
  | "CANCELLED";

export interface ExecutionJobRow {
  id: string;
  tenant_id: number;
  agent_id: string;
  agent_version_id: string;
  feature_key: string;
  idempotency_key: string;
  triggered_by: number | null;
  document_id: number | null;
  document_version_id: number | null;
  brand_id: number | null;
  input_manifest: Record<string, unknown>;
  inputs_ref: string | null;
  pinned: Record<string, unknown>;
  trigger_type: string | null;
  completion_mode?: "sqs" | "database";
  status: CanonicalJobStatus;
  attempt: number;
  max_attempts: number;
  worker_id: string | null;
  lease_token: string | null;
  lease_expires_at: string | null;
  heartbeat_at: string | null;
  fencing_token: number;
  next_retry_at: string | null;
  error_code: string | null;
  error_message: string | null;
  error_retryable: boolean | null;
  started_at: string | null;
  completed_at: string | null;
  finalized_at: string | null;
  import_status:
    | "not_started"
    | "pending_review"
    | "imported"
    | "skipped"
    | "failed";
  created_at: string;
  updated_at: string;
}

export interface ExecutionStepRow {
  id: string;
  tenant_id: number;
  job_id: string;
  step_id: string;
  step_index: number;
  tool_name: string;
  tool_version: string;
  attempt: number;
  fencing_token: number;
  status: "RUNNING" | "COMPLETED" | "SKIPPED" | "WAITING_APPROVAL" | "FAILED";
  input_payload: unknown;
  output_payload: unknown;
  output_artifact_key: string | null;
  error_payload: unknown;
  started_at: string;
  completed_at: string | null;
}

export interface ExecutionLogRow {
  id: string;
  tenant_id: number;
  job_id: string;
  step_id: string | null;
  level: "DEBUG" | "INFO" | "WARN" | "ERROR";
  event_code: string;
  message: string;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface ExecutionResultRow {
  id: string;
  tenant_id: number;
  job_id: string;
  outcome: "COMPLETED" | "FAILED" | "CANCELLED";
  result_payload: Record<string, unknown> | null;
  result_artifact_key: string | null;
  result_sha256: string | null;
  import_status: "pending" | "imported" | "rejected" | "not_applicable";
  imported_at: string | null;
  imported_by: number | null;
  created_at: string;
}

const FORBIDDEN_INPUT_PATH_KEYS = new Set([
  "s3_version_id",
  "local_path",
  "abs_path",
  "file_path",
  "fs_path",
  "s3_key",
  "bucket",
  "storage_path",
  "storage_key",
  "object_key",
  "inputs_ref",
  "result_artifact_key",
]);

function assertNoUncheckedPaths(val: unknown, trail = "inputs"): void {
  if (Array.isArray(val)) {
    val.forEach((item, idx) =>
      assertNoUncheckedPaths(item, `${trail}[${idx}]`),
    );
    return;
  }
  if (val && typeof val === "object") {
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (FORBIDDEN_INPUT_PATH_KEYS.has(k)) {
        throw new AgentStudioError(
          400,
          "forbidden_input_reference",
          `Raw storage path field '${trail}.${k}' is not permitted; pass CMS document_id, asset_id, or pi_document_id instead.`,
        );
      }
      assertNoUncheckedPaths(v, `${trail}.${k}`);
    }
  }
}

export interface CreateAgentJobInput {
  agent_id?: string;
  agent_version_id?: string;
  feature_key?: string;
  idempotency_key?: string;
  inputs: Record<string, unknown>;
  document_id?: number | null;
  document_version_id?: number | null;
  brand_id?: number | null;
  trigger_type?: "manual" | "upload" | "api" | "schedule" | "event" | "test";
}

function requireVersionedSource(driver: StorageDriver, path: string, revision: string | number | null) {
  if (!config.agentStudio.pinS3Versions)
    throw new AgentStudioError(503, "source_pinning_not_configured",
      "Document runs require immutable S3 sources. Ask the CMS operator to enable AGENT_PIN_S3_VERSIONS and configure versioned storage.");
  const reference = driver.getObjectReference?.(path);
  if (!reference?.bucket || !reference.region || !reference.object_key ||
      revision === null || (typeof revision === "string" && !revision.trim()) ||
      (typeof revision === "number" && (!Number.isSafeInteger(revision) || revision <= 0)))
    throw new AgentStudioError(409, "source_identity_incomplete",
      "This attachment does not have a complete storage identity and CMS revision. Select a versioned attachment and submit again.");
  const key = reference.object_key;
  if (Buffer.byteLength(key, "utf8") > 1024 || key.includes("..") || /[\\:%?#\x00-\x1f\x7f]/.test(key) ||
      key.split("/").some((segment) => !segment.trim() || segment === "."))
    throw new AgentStudioError(409, "source_key_unsupported",
      "The attachment key is incompatible with Worker storage. Select a supported versioned attachment or ask the storage operator to prepare one.");
  const deployment = config.agentStudio.regular;
  if (deployment && (reference.bucket !== deployment.sourceBucket || reference.region !== deployment.region ||
      !deployment.sourcePrefixes.some((prefix) => key.startsWith(prefix)))) {
    throw new AgentStudioError(409, "source_outside_worker_scope", "The attachment is outside the approved Worker source bucket or tenant prefix.");
  }
  return reference;
}

function assertRecordedSourceSize(recordedSize: number | string | null, pinnedSize: number) {
  if (recordedSize != null && Number(recordedSize) !== pinnedSize)
    throw new AgentStudioError(409, "source_size_mismatch",
      "The stored PDF size differs from the CMS attachment record. Ask the storage operator to verify the attachment before retrying.");
}

function loadPiSource(tdb: TenantDb, id: number) {
  return tdb.get<{
    id: number;
    brand_id: number | null;
    version: string;
    file_path: string | null;
    file_name: string | null;
    storage_provider: string;
    file_size: number | string | null;
  }>("SELECT id,brand_id,version,file_path,file_name,storage_provider,file_size FROM pi_documents WHERE id=?", [id]);
}

export function localSourceStagingAccount(tenantId: number): string | null {
  const regular = config.agentStudio.regular;
  if (regular?.tenantId === tenantId && config.agentStudio.stageLocalPiSources) {
    return regular.account;
  }
  if (config.agentStudio.localActivation && config.agentStudio.isolatedAwsEndpoint !== null) {
    return regular?.account ?? "123456789012";
  }
  return null;
}

async function resolvePiAgentAttachment(tdb: TenantDb, id: number) {
  const pi = await loadPiSource(tdb, id);
  if (!pi) throw new AgentStudioError(404, "pi_document_not_found", "This PI document is unavailable. Reload the PI Documents list.");
  if (!pi.file_path)
    throw new AgentStudioError(409, "no_attachment", "Attach and save a PDF on this PI document before running extraction.");
  const stagingAccount = localSourceStagingAccount(tdb.tenantId);
  if (pi.storage_provider === "local" && stagingAccount) {
    const driver = await getStorageDriver(tdb.tenantId, tdb);
    if (!driver.writeAgentSource)
      throw new AgentStudioError(503, "pi_staging_unavailable", "Enable the approved versioned S3 destination for PI source preparation.");
    const referenceFor = (key: string) => requireVersionedSource(driver, key, pi.version);
    referenceFor(`${tdb.tenantId}/agent-pi-sources/${id}/preflight.pdf`);
    return { pi: { ...pi, file_path: pi.file_path }, driver, staging: { account: stagingAccount, referenceFor } } as const;
  }
  if (pi.storage_provider !== "s3")
    throw new AgentStudioError(409, "worker_requires_s3",
      "This PI PDF is stored locally. To run the mapped Agent, use an attachment saved in approved, versioned S3 storage.");
  const driver = await getDriverForAsset(tdb.tenantId, tdb, pi.storage_provider).catch((error: unknown) => {
    if (!(error instanceof Error) || error.message !== "s3_config_missing") throw error;
    throw new AgentStudioError(503, "pi_storage_unavailable",
      "CMS cannot access this PI PDF because the tenant's S3 settings are incomplete. Ask the storage operator to check the configuration.");
  });
  if (driver.provider !== "s3")
    throw new AgentStudioError(503, "pi_storage_unavailable",
      "CMS could not resolve versioned storage for this PI PDF. Ask the storage operator to check the tenant's S3 configuration.");
  const reference = requireVersionedSource(driver, pi.file_path, pi.version);
  return { pi: { ...pi, file_path: pi.file_path }, driver, reference };
}

/** Read-only admission preview. Submission still pins and hashes the retained bytes. */
export async function preflightPiAgentAttachment(tdb: TenantDb, id: number) {
  const source = await resolvePiAgentAttachment(tdb, id);
  const { pi, driver } = source;
  if (source.staging) {
    await localPiSourcePath(tdb.tenantId, pi.file_path);
    return;
  }
  const version = await checkAgentSourceVersion(driver, pi.file_path, undefined, pi.file_name ?? undefined);
  assertRecordedSourceSize(pi.file_size, version.size_bytes);
}

/**
 * Resolve referenced CMS entities (documents, assets, PI documents) strictly
 * within `tdb` (`tenantId`) and produce a frozen metadata `input_manifest` with
 * pinned storage metadata â€” never trusting raw paths from the caller.
 */
async function prepareValidatedInputManifest(
  tdb: TenantDb,
  tenantId: number,
  userId: number,
  rawInputs: Record<string, unknown>,
  docId: number | null,
  docVersionId: number | null,
  brandId: number | null,
  pdfAttachmentsOnly = false,
  allowPiPreparation = false,
): Promise<{
  manifest: Record<string, unknown>;
  resolvedDocId: number | null;
  resolvedDocVersionId: number | null;
  resolvedBrandId: number | null;
}> {
  assertNoUncheckedPaths(rawInputs);
  if (docVersionId != null && docId == null)
    throw new AgentStudioError(
      400,
      "document_required",
      "A document_version_id requires its document_id.",
    );
  const { effectiveRoleIds } = await resolveEffectiveRoles(tdb, userId);
  let resolvedDocId = docId,
    resolvedDocVersionId = docVersionId,
    resolvedBrandId = brandId;
  const references: Record<string, unknown>[] = [];
  async function authorizeDoc(id: number) {
    const doc = await tdb.get<DocumentRow>(
      "SELECT * FROM documents WHERE id=?",
      [id],
    );
    if (!doc)
      throw new AgentStudioError(
        404,
        "document_not_found",
        "Referenced document not found.",
      );
    if (!(await canRead(tdb, effectiveRoleIds, doc, userId)))
      throw new AgentStudioError(
        403,
        "forbidden",
        "Document read access is required.",
      );
    if (
      resolvedBrandId != null &&
      (pdfAttachmentsOnly || doc.brand_id != null) &&
      resolvedBrandId !== doc.brand_id
    )
      throw new AgentStudioError(
        409,
        "brand_mismatch",
        "Input document brand differs from the job scope.",
      );
    resolvedBrandId = resolvedBrandId ?? doc.brand_id ?? null;
    return doc;
  }
  if (docId != null) {
    const doc = await authorizeDoc(docId);
    resolvedDocVersionId = docVersionId ?? doc.current_version_id ?? null;
    if (
      resolvedDocVersionId != null &&
      !(await tdb.get(
        "SELECT id FROM document_versions WHERE id=? AND document_id=?",
        [resolvedDocVersionId, docId],
      ))
    )
      throw new AgentStudioError(
        404,
        "document_version_not_found",
        "Document version not found.",
      );
  }
  async function resolve(value: unknown): Promise<unknown> {
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (const item of value) out.push(await resolve(item));
      return out;
    }
    if (!value || typeof value !== "object") return value;
    const obj = value as Record<string, unknown>;
    if ("asset_id" in obj) {
      if (!Number.isInteger(obj.asset_id) || Number(obj.asset_id) <= 0)
        throw new AgentStudioError(
          400,
          "invalid_asset_id",
          "Asset id must be a positive integer.",
        );
      const asset = await tdb.get<{
        id: number;
        document_id: number;
        document_version_id: number | null;
        file_name: string;
        file_path: string;
        watermarked_file_path: string | null;
        converted_pdf_path: string | null;
        conversion_status: string | null;
        is_locked: number;
        storage_provider: string;
        asset_version: number;
        mime_type: string;
        file_size: number | string | null;
      }>(
        `SELECT id,document_id,document_version_id,file_name,file_path,
                watermarked_file_path,converted_pdf_path,conversion_status,is_locked,
                storage_provider,asset_version,mime_type,file_size
           FROM assets WHERE id=?`,
        [obj.asset_id],
      );
      if (!asset)
        throw new AgentStudioError(404, "asset_not_found", "Asset not found.");
      const scanPath = pdfAttachmentsOnly
        ? resolveScanPdfPath(asset as ScannableAssetRow)
        : asset.file_path;
      if (pdfAttachmentsOnly &&
          (asset.document_id !== docId || asset.document_version_id !== docVersionId || !scanPath)) {
        throw new AgentStudioError(
          409,
          "harvest_attachment_scope_mismatch",
          "Each attachment must belong to the selected material revision and have a readable PDF rendition.",
        );
      }
      const resolvedPath = scanPath ?? asset.file_path;
      const isOriginalFile = resolvedPath === asset.file_path;
      const doc = await authorizeDoc(asset.document_id);
      if (
        docId === doc.id &&
        resolvedDocVersionId != null &&
        asset.document_version_id !== resolvedDocVersionId
      )
        throw new AgentStudioError(
          409,
          "asset_version_mismatch",
          "Asset is not attached to the pinned document version.",
        );
      const stagingAccount =
        asset.storage_provider === "local" && resolvedPath.toLowerCase().endsWith(".pdf")
          ? localSourceStagingAccount(tenantId)
          : null;
      const driver = stagingAccount
        ? await getStorageDriver(tenantId, tdb)
        : await getDriverForAsset(tenantId, tdb, asset.storage_provider);
      if (driver.provider !== "s3")
        throw new AgentStudioError(
          409,
          "worker_requires_s3",
          "Worker inputs require an existing S3-backed CMS attachment.",
        );
      resolvedDocId = resolvedDocId ?? doc.id;
      resolvedDocVersionId =
        resolvedDocVersionId ??
        asset.document_version_id ??
        doc.current_version_id ??
        null;
      const sourceStillMatches = async () => {
        const current = await tdb.get<typeof asset>(
          `SELECT id,document_id,document_version_id,file_name,file_path,
                  watermarked_file_path,converted_pdf_path,conversion_status,is_locked,
                  storage_provider,asset_version,mime_type,file_size
             FROM assets WHERE id=?`,
          [asset.id],
        );
        return (
          !!current &&
          current.document_id === asset.document_id &&
          current.document_version_id === asset.document_version_id &&
          current.asset_version === asset.asset_version &&
          current.file_path === asset.file_path &&
          current.watermarked_file_path === asset.watermarked_file_path &&
          current.converted_pdf_path === asset.converted_pdf_path &&
          current.conversion_status === asset.conversion_status &&
          current.is_locked === asset.is_locked &&
          current.storage_provider === asset.storage_provider &&
          current.file_size === asset.file_size &&
          (!pdfAttachmentsOnly || resolveScanPdfPath(current as ScannableAssetRow) === resolvedPath)
        );
      };
      if (!(await tdb.get("SELECT id FROM document_versions WHERE id=? AND document_id=?", [asset.document_version_id, doc.id])))
        throw new AgentStudioError(409, "source_revision_mismatch", "This attachment is missing a valid revision of its source document.");
      let storage: { bucket: string; region: string; object_key: string; s3_version_id: string; sha256: string; size_bytes: number };
      if (stagingAccount) {
        storage = await prepareLocalAssetSource({
          tenantId,
          documentId: doc.id,
          documentVersionId: asset.document_version_id!,
          assetId: asset.id,
          relative: resolvedPath,
          recordedSize: isOriginalFile ? asset.file_size : null,
          driver,
          account: stagingAccount,
          sourceStillMatches,
          resolveReference: (key) => requireVersionedSource(driver, key, asset.document_version_id),
        });
      } else {
        const reference = requireVersionedSource(driver, resolvedPath, asset.document_version_id);
        const versionIdentity = await captureAgentSourceVersion(
          driver,
          resolvedPath,
          sourceStillMatches,
          undefined,
          asset.file_name ?? undefined,
        );
        if (isOriginalFile) assertRecordedSourceSize(asset.file_size, versionIdentity.size_bytes);
        storage = {
          ...reference,
          ...versionIdentity,
        };
      }
      references.push({
        storage,
        kind: "cms_asset",
        asset_id: asset.id,
        document_id: doc.id,
        document_version_id: asset.document_version_id,
        asset_version: asset.asset_version,
        storage_provider: asset.storage_provider,
      });
      return {
        document_id: String(doc.id),
        object_key: storage.object_key,
        version_id: String(asset.document_version_id),
        sha256: storage.sha256,
      };
    }
    if ("pi_document_id" in obj) {
      if (
        !Number.isInteger(obj.pi_document_id) ||
        Number(obj.pi_document_id) <= 0
      )
        throw new AgentStudioError(
          400,
          "invalid_pi_document_id",
          "PI id must be a positive integer.",
        );
      const attachment = await resolvePiAgentAttachment(tdb, Number(obj.pi_document_id));
      const { pi, driver } = attachment;
      if (
        resolvedBrandId != null &&
        pi.brand_id != null &&
        resolvedBrandId !== pi.brand_id
      )
        throw new AgentStudioError(
          409,
          "brand_mismatch",
          "PI brand differs from the job scope.",
        );
      resolvedBrandId = resolvedBrandId ?? pi.brand_id;
      const sourceStillMatches = async () => {
            const current = await loadPiSource(tdb, pi.id);
            return (
              !!current &&
              current.version === pi.version &&
              current.brand_id === pi.brand_id &&
              current.file_path === pi.file_path &&
              current.file_name === pi.file_name &&
              current.storage_provider === pi.storage_provider &&
              current.file_size === pi.file_size
            );
          };
      if (attachment.staging && !allowPiPreparation)
        throw new AgentStudioError(409, "pi_staging_business_action_required", "Use PI Documents → Create from PDF to prepare a local PI attachment.");
      const storage = attachment.staging
        ? await prepareLocalPiSource({ tenantId, piId: pi.id, revision: pi.version, relative: pi.file_path,
          recordedSize: pi.file_size, driver, account: attachment.staging.account, sourceStillMatches,
          resolveReference: attachment.staging.referenceFor })
        : { ...attachment.reference, ...(await captureAgentSourceVersion(driver, pi.file_path, sourceStillMatches, undefined, pi.file_name ?? undefined)) };
      assertRecordedSourceSize(pi.file_size, storage.size_bytes);
      references.push({
        storage,
        kind: "cms_pi_document",
        pi_document_id: pi.id,
        pi_version: pi.version,
        pi_file_name: pi.file_name,
        storage_provider: pi.storage_provider,
      });
      return {
        document_id: String(pi.id),
        object_key: storage.object_key,
        version_id: pi.version,
        sha256: storage.sha256,
      };
    }
    if ("document_id" in obj && !matchesWorkflowInput("NormalizedDocument", obj))
      throw new AgentStudioError(
        400,
        "attachment_required",
        "Supply a CMS asset_id or pi_document_id for file inputs.",
      );
    const entries: [string, unknown][] = [];
    for (const key of Object.keys(obj).sort())
      entries.push([key, await resolve(obj[key])]);
    return Object.fromEntries(entries);
  }
  const resolved = (await resolve(rawInputs)) as Record<string, unknown>;
  if (
    resolvedBrandId != null &&
    !(await tdb.get("SELECT id FROM brands WHERE id=?", [resolvedBrandId]))
  )
    throw new AgentStudioError(404, "brand_not_found", "Brand not found.");
  return {
    manifest: {
      inputs: resolved,
      references,
      document_id: resolvedDocId,
      document_version_id: resolvedDocVersionId,
      brand_id: resolvedBrandId,
    },
    resolvedDocId,
    resolvedDocVersionId,
    resolvedBrandId,
  };
}

/** Proposed Harvest source contract. This only resolves attachments and cannot enqueue a job. */
export async function prepareHarvestAttachmentManifest(
  tdb: TenantDb,
  tenantId: number,
  userId: number,
  selection: { documentId: number; revisionId: number; brandId: number; assetIds: readonly number[] },
) {
  if (tdb.tenantId !== tenantId)
    throw new AgentStudioError(403, "tenant_context_mismatch", "Trusted tenant contexts must match.");
  if (!config.agentStudio.pinS3Versions)
    throw new AgentStudioError(409, "s3_versions_required", "Harvest requires immutable source versions.");
  const { assetIds, documentId, revisionId, brandId } = selection;
  if (assetIds.length < 1 || assetIds.length > 8 || new Set(assetIds).size !== assetIds.length ||
      ![documentId, revisionId, brandId, ...assetIds].every((value) => Number.isSafeInteger(value) && value > 0)) {
    throw new AgentStudioError(400, "invalid_harvest_attachments", "Select one to eight distinct PDF attachments.");
  }
  const { manifest } = await prepareValidatedInputManifest(
    tdb, tenantId, userId, { documents: assetIds.map((asset_id) => ({ asset_id })) },
    documentId, revisionId, brandId, true,
  );
  const references = manifest.references as Record<string, unknown>[];
  const objectKeys = references.map((ref) => (ref.storage as Record<string, unknown>).object_key);
  if (new Set(objectKeys).size !== objectKeys.length)
    throw new AgentStudioError(400, "duplicate_source_object", "Select distinct source objects.");
  return {
    ...manifest,
    references: references.map((reference, source_index) => ({ ...reference, source_index })),
  };
}

/**
 * Server-only additions to a job manifest. Never derived from a request body:
 * only `createHarvestAgentJob` supplies it, after authorizing the material,
 * PI selection and Claims Library scope itself.
 */
export interface TrustedJobPreparation {
  /** Bounded CMS-built Claims and PI evidence snapshot (decision 2, option A). */
  evidenceSnapshot: Record<string, unknown>;
}

export async function createAgentJob(
  tdb: TenantDb,
  tenantId: number,
  userId: number,
  input: CreateAgentJobInput,
  trusted?: TrustedJobPreparation,
): Promise<{ job: ExecutionJobRow; deduplicated: boolean }> {
  if (config.agentStudio.regular) assertRuntimeConfigured(tenantId);
  if (!input.agent_version_id && !input.agent_id && !input.feature_key) {
    throw new AgentStudioError(
      400,
      "agent_target_required",
      "Provide agent_version_id, agent_id, or feature_key.",
    );
  }

  const idempotencyKey = input.idempotency_key?.trim() || crypto.randomUUID();

  // Prepare & authorize document/asset/PI references BEFORE writing anything
  const { manifest, resolvedDocId, resolvedDocVersionId, resolvedBrandId } =
    await prepareValidatedInputManifest(
      tdb,
      tenantId,
      userId,
      input.inputs,
      input.document_id ?? null,
      input.document_version_id ?? null,
      input.brand_id ?? null,
      trusted !== undefined,
      input.feature_key === "pi_extraction" && input.trigger_type !== "test",
    );
  if (trusted) {
    // Ordered multi-document binding (decision 3) plus the frozen evidence snapshot.
    const references = manifest.references as Record<string, unknown>[];
    const objectKeys = references.map((ref) => (ref.storage as Record<string, unknown>).object_key);
    if (new Set(objectKeys).size !== objectKeys.length)
      throw new AgentStudioError(400, "duplicate_source_object", "Select distinct source objects.");
    manifest.references = references.map((reference, source_index) => ({ ...reference, source_index }));
    manifest.evidence_snapshot = trusted.evidenceSnapshot;
  }

  if (!isSharedManifestValue(manifest))
    throw new AgentStudioError(
      400,
      "unsupported_manifest_value",
      "Workflow inputs contain a value that the shared Worker cannot pin.",
    );
  const manifestSha = crypto
    .createHash("sha256")
    .update(canonicalJsonString(manifest), "utf8")
    .digest("hex");

  return withAgentTx(tenantId, async (tx) => {
    // Resolve published agent version
    let version: (AgentVersionRow & { agent_slug: string }) | undefined;
    let featureKey = input.feature_key ?? "standalone";

    if (input.agent_version_id) {
      version = await tx.get(
        `SELECT v.*, a.slug AS agent_slug
           FROM agent.agent_versions v
           JOIN agent.agents a ON a.id = v.agent_id AND a.tenant_id = v.tenant_id
          WHERE v.id = ? AND v.tenant_id = ? AND a.status = 'active'`,
        [input.agent_version_id, tenantId],
      );
      if (input.agent_id && version && version.agent_id !== input.agent_id) {
        throw new AgentStudioError(
          400,
          "agent_version_mismatch",
          "agent_version_id does not belong to agent_id.",
        );
      }
    } else if (input.agent_id) {
      version = await tx.get(
        `SELECT v.*, a.slug AS agent_slug
           FROM agent.agent_versions v
           JOIN agent.agents a ON a.id = v.agent_id AND a.tenant_id = v.tenant_id
          WHERE v.agent_id = ? AND v.tenant_id = ? AND a.status = 'active' AND v.status = 'published'
          ORDER BY v.version DESC
          LIMIT 1`,
        [input.agent_id, tenantId],
      );
    } else if (input.feature_key) {
      const bound = await tx.get<{
        agent_version_id: string;
        feature_key: string;
      }>(
        `SELECT agent_version_id, feature_key
           FROM agent.feature_agent_bindings
          WHERE tenant_id = ? AND feature_key = ? AND is_active = true`,
        [tenantId, input.feature_key],
      );
      if (!bound) {
        throw new AgentStudioError(
          404,
          "feature_binding_not_found",
          `No active published agent binding found for feature '${input.feature_key}'.`,
        );
      }
      featureKey = bound.feature_key;
      version = await tx.get(
        `SELECT v.*, a.slug AS agent_slug
           FROM agent.agent_versions v
           JOIN agent.agents a ON a.id = v.agent_id AND a.tenant_id = v.tenant_id
          WHERE v.id = ? AND v.tenant_id = ? AND a.status = 'active'`,
        [bound.agent_version_id, tenantId],
      );
    }

    if (!version) {
      throw new AgentStudioError(
        404,
        "agent_version_not_found",
        "Published agent version not found.",
      );
    }
    if (version.status !== "published") {
      throw new AgentStudioError(
        409,
        "version_not_published",
        `Cannot execute agent version in '${version.status}' status; publish it first.`,
      );
    }
    if (input.feature_key && isSupportedFeature(input.feature_key) && input.trigger_type !== "test") {
      const compatibility = checkFeatureCompatibility(input.feature_key, version.spec_json, tenantId);
      if (!compatibility.compatible)
        throw new AgentStudioError(409, "incompatible_agent_version", "The currently mapped version is incompatible with this business feature.", compatibility);
    }

    // Validate required declared inputs exist
    const declaredInputs = (version.spec_json.inputs ?? {}) as Record<
      string,
      string
    >;
    for (const key of Object.keys(declaredInputs)) {
      if (!Object.hasOwn(manifest.inputs as Record<string, unknown>, key)) {
        throw new AgentStudioError(
          400,
          "missing_workflow_input",
          `Missing required workflow input '${key}'.`,
        );
      }
    }

    // Serialize identical keys across CMS instances before checking/inserting.
    await tx.get("SELECT pg_advisory_xact_lock(?, hashtext(?))", [
      tenantId,
      idempotencyKey,
    ]);
    // Validate declared runtime inputs, including canonical shared DocumentRef values.
    const values = manifest.inputs as Record<string, unknown>;
    if (Object.keys(values).some((key) => !Object.hasOwn(declaredInputs, key))) {
      throw new AgentStudioError(
        400,
        "unknown_workflow_input",
        "The job contains an undeclared workflow input.",
      );
    }
    for (const [key, type] of Object.entries(declaredInputs))
      if (!matchesWorkflowInput(type, values[key]))
        throw new AgentStudioError(
          400,
          "invalid_workflow_input",
          "Invalid value for workflow input " + key + " (" + type + ").",
        );
    // Tenant-scoped idempotency check
    const existing = await tx.get<ExecutionJobRow>(
      "SELECT * FROM agent.execution_jobs WHERE tenant_id = ? AND idempotency_key = ?",
      [tenantId, idempotencyKey],
    );
    if (existing) {
      const existingSha = crypto
        .createHash("sha256")
        .update(canonicalJsonString(existing.input_manifest), "utf8")
        .digest("hex");
      if (
        existing.agent_version_id !== version.id ||
        existingSha !== manifestSha
      ) {
        throw new AgentStudioError(
          409,
          "idempotency_conflict",
          "Idempotency key already used for a different agent version or input manifest.",
        );
      }
      return { job: existing, deduplicated: true };
    }

    // Pin exact tool contracts, model aliases, and prompts at dispatch time
    const steps = Array.isArray(version.spec_json.steps)
      ? (version.spec_json.steps as Array<Record<string, unknown>>)
      : [];
    const pinnedTools: Record<
      string,
      { version: string; metadata_sha256: string; uses_llm: boolean }
    > = {};
    const modelAliasesUsed = new Set<string>();
    const promptKeysUsed = new Set<string>();

    const flatSteps: Array<Record<string, unknown>> = [];
    for (const s of steps) {
      if (s.type === "for_each" && Array.isArray(s.steps)) {
        for (const child of s.steps as Array<Record<string, unknown>>) flatSteps.push(child);
      } else if (s.type !== "collect") {
        flatSteps.push(s);
      }
    }
    for (const s of flatSteps) {
      const name = String(s.type ?? "");
      const ver = String(s.tool_version ?? "");
      const toolRow = await tx.get<{
        name: string;
        version: string;
        metadata_sha256: string;
        uses_llm: boolean;
        is_active: boolean;
        config_schema: ConfigSchema | null;
      }>(
        "SELECT name, version, metadata_sha256, uses_llm, is_active, config_schema FROM agent.tool_registry WHERE name = ? AND version = ?",
        [name, ver],
      );
      if (!toolRow || !toolRow.is_active) {
        throw new AgentStudioError(
          409,
          "tool_unavailable",
          `Tool '${name}@${ver}' is unavailable.`,
        );
      }
      const availability = toolAvailability(toolRow, tenantId);
      // Historical deprecated tools remain executable for already-published pinned workflows.
      if (!availability.designer_available && !availability.deprecated) {
        throw new AgentStudioError(
          409,
          "tool_restricted",
          `Tool '${name}@${ver}' is restricted: ${availability.restriction_reason}`,
        );
      }
      const deployment = config.agentStudio.regular;
      if (deployment && deployment.toolPins[`${name}@${ver}`] !== toolRow.metadata_sha256) {
        throw new AgentStudioError(409, "worker_tool_not_verified", `The regular Worker has no approved execution fingerprint for '${name}@${ver}'.`);
      }
      pinnedTools[`${name}@${ver}`] = {
        version: toolRow.version,
        metadata_sha256: toolRow.metadata_sha256,
        uses_llm: toolRow.uses_llm,
      };
      const stepConfig = (s.config ?? {}) as Record<string, unknown>;
      const stepSchema = (toolRow.config_schema ?? {}) as ConfigSchema;
      const requiresModel = stepUsesModel(toolRow.uses_llm, stepSchema, stepConfig);
      if (deployment && requiresModel && !regularCompletionAllowed(tenantId))
        throw new AgentStudioError(409, "completion_transport_disabled", "Configure CMS centralized completion for this Worker before running its AI tools.");
      if (deployment && name === "llm_task" && !stepConfig.prompt_ref)
        throw new AgentStudioError(409, "prompt_required", "Select a saved prompt for regular LLM Task execution.");
      collectProviderKeys(
        stepSchema,
        stepConfig,
        modelAliasesUsed,
        promptKeysUsed,
        requiresModel,
      );
    }

    // Exact row pins (decision 1): the Worker reloads these rows by id and
    // refuses missing, disabled, changed or foreign revisions.
    const pinnedModels: Record<
      string,
      NonNullable<Awaited<ReturnType<typeof resolveActiveModelRevision>>>
    > = {};
    if (config.agentStudio.regular && modelAliasesUsed.size > 0 &&
      !isTenantAnthropicConfigured(await getTenantAnthropicSettings(tenantId)))
      throw new AgentStudioError(409, "tenant_anthropic_unavailable", "Enable Anthropic for this tenant in CMS Integrations before submitting this workflow.");
    for (const alias of modelAliasesUsed) {
      const m = await resolveActiveModelRevision(tx, tenantId, alias);
      if (!m)
        throw new AgentStudioError(
          409,
          "model_alias_unavailable",
          "Configured model alias is unavailable: " + alias,
        );
      if (config.agentStudio.regular && (m.provider !== "anthropic" || !m.max_tokens_limit))
        throw new AgentStudioError(409, "model_binding_unavailable", `Model alias '${alias}' requires an Anthropic revision with a token limit for regular execution.`);
      pinnedModels[alias] = m;
    }

    const pinnedPrompts: Record<
      string,
      NonNullable<Awaited<ReturnType<typeof resolveActivePromptRevision>>>
    > = {};
    for (const pkey of promptKeysUsed) {
      const p = await resolveActivePromptRevision(tx, tenantId, pkey);
      if (!p)
        throw new AgentStudioError(
          409,
          "prompt_unavailable",
          "Configured prompt is unavailable: " + pkey,
        );
      pinnedPrompts[pkey] = p;
    }

    const triggerObj = (version.spec_json.trigger ?? {}) as Record<
      string,
      unknown
    >;
    if (config.agentStudio.regular && triggerObj.feature === "pi_extraction" &&
        input.feature_key !== "pi_extraction" && input.trigger_type !== "test") {
      throw new AgentStudioError(409, "business_mapping_required", "Use PI Documents → Create from PDF for a mapped run, or Testing to review an exact published version.");
    }
    if (config.agentStudio.regular && triggerObj.feature === "harvest_claims" && !trusted)
      throw new AgentStudioError(409, "business_mapping_required", "Run Harvest Claims with its authorized material and evidence selections.");
    if (featureKey === "standalone" && typeof triggerObj.feature === "string") {
      featureKey = triggerObj.feature;
    }
    const triggerType =
      input.trigger_type ??
      (typeof triggerObj.type === "string" ? triggerObj.type : "manual");

    const pinned = {
      agent_slug: version.agent_slug,
      agent_version: version.version,
      spec_sha256: version.spec_sha256,
      tools: pinnedTools,
      models: pinnedModels,
      prompts: pinnedPrompts,
      document_version_id: resolvedDocVersionId,
      input_manifest_sha256: manifestSha,
    };

    const jobId = crypto.randomUUID();
    const eventId = crypto.randomUUID();

    const job = await tx.get<ExecutionJobRow>(
      `INSERT INTO agent.execution_jobs (
         id, tenant_id, agent_id, agent_version_id, feature_key, idempotency_key,
         triggered_by, document_id, document_version_id, brand_id,
         input_manifest, inputs_ref, pinned, trigger_type, status, import_status, completion_mode
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, NULL, ?::jsonb, ?, 'PENDING', 'not_started', ?)
       RETURNING *`,
      [
        jobId,
        tenantId,
        version.agent_id,
        version.id,
        featureKey,
        idempotencyKey,
        userId,
        resolvedDocId,
        resolvedDocVersionId,
        resolvedBrandId,
        JSON.stringify(manifest),
        JSON.stringify(pinned),
        triggerType,
        config.agentStudio.completionMode,
      ],
    );

    await tx.run(
      `INSERT INTO agent.outbox_events (
         id, tenant_id, job_id, queue, event_type, payload, status
       ) VALUES (?, ?, ?, 'agent-requests', 'start', ?::jsonb, 'PENDING')`,
      [
        eventId,
        tenantId,
        jobId,
        JSON.stringify({ event_id: eventId, job_id: jobId, type: "start" }),
      ],
    );

    await writeAudit(tx, {
      tenantId,
      actorId: userId,
      actorType: "user",
      action: "agent.job_created",
      module: "agent_studio",
      entityType: "agent_job",
      entityId: jobId,
      after: { agent_version_id: version.id, spec_sha256: version.spec_sha256 },
      source: "ui",
    });
    return { job: job!, deduplicated: false };
  });
}

export {
  listAgentJobs,
  getAuthorizedJob,
  getJobSteps,
  getJobLogs,
  redactAgentResultPayload,
  getJobResult,
} from "./jobQueries.js";

export async function cancelAgentJob(
  tenantId: number,
  userId: number,
  jobId: string,
): Promise<{
  cancelled: boolean;
  cancellation_state:
    | "cancelled"
    | "requested_pending_worker_confirmation"
    | "already_terminal";
  job: ExecutionJobRow;
}> {
  return withAgentTx(tenantId, async (tx) => {
    const job = await tx.get<ExecutionJobRow>(
      "SELECT * FROM agent.execution_jobs WHERE id = ? AND tenant_id = ? FOR UPDATE",
      [jobId, tenantId],
    );
    if (!job)
      throw new AgentStudioError(404, "not_found", "Execution job not found.");
    const regular = config.agentStudio.regular;
    if (regular && (regular.tenantId !== tenantId || new Date(job.created_at).getTime() < Date.parse(regular.newJobsSince) ||
      (["RUNNING", "WAITING_APPROVAL", "RESUMING"].includes(job.status) && !regularHarvestAllowed(tenantId))))
      throw new AgentStudioError(409, "cancellation_not_available", "This execution is outside the configured cancellation release.");
    // Cancellation policy (C5): the job's submitter, or an Agent Studio manager.
    if (
      job.triggered_by !== userId &&
      !(await hasAgentPermission(getTenantDb(tx, tenantId), userId, "agents.manage"))
    )
      throw new AgentStudioError(
        403,
        "forbidden",
        "Only the job owner or an Agent Studio manager can cancel this job.",
      );

    if (
      [
        "COMPLETED",
        "DONE",
        "FAILED",
        "REJECTED",
        "EXPIRED",
        "CANCELLED",
      ].includes(job.status)
    ) {
      return {
        cancelled: job.status === "CANCELLED",
        cancellation_state: "already_terminal",
        job,
      };
    }

    await writeAudit(tx, {
      tenantId,
      actorId: userId,
      actorType: "user",
      action: "agent.cancellation_requested",
      module: "agent_studio",
      entityType: "agent_job",
      entityId: jobId,
      after: { status_at_request: job.status },
      source: "ui",
    });
    // Immediate cancellation only when no worker has claimed the job yet.
    if (
      (job.status === "PENDING" || job.status === "QUEUED") &&
      !job.worker_id &&
      !job.lease_token
    ) {
      const updated = await tx.get<ExecutionJobRow>(
        `UPDATE agent.execution_jobs
            SET status = 'CANCELLED', completed_at = now(), finalized_at = now(), updated_at = now()
          WHERE id = ? AND tenant_id = ?
         RETURNING *`,
        [jobId, tenantId],
      );
      await tx.run(
        `UPDATE agent.outbox_events
            SET status = 'FAILED', last_error = 'cancelled_before_dispatch', published_at = COALESCE(published_at, now())
          WHERE job_id = ? AND tenant_id = ? AND published_at IS NULL`,
        [jobId, tenantId],
      );
      await tx.run(
        `INSERT INTO agent.execution_logs (tenant_id, job_id, level, event_code, message, metadata)
         VALUES (?, ?, 'INFO', 'JOB_CANCELLED', 'Job cancelled before worker claim', ?::jsonb)`,
        [tenantId, jobId, JSON.stringify({ cancelled_by: userId })],
      );
      return {
        cancelled: true,
        cancellation_state: "cancelled",
        job: updated!,
      };
    }

    // A job waiting for approval holds no Worker lease. Settle it under the same job
    // lock the approval decision uses (B5): close its pending tasks so a late
    // decision or stale resume cannot reopen it.
    if (job.status === "WAITING_APPROVAL" && !job.lease_token) {
      const closed = await tx.all<{ id: string }>(
        `UPDATE agent.approval_tasks SET status = 'CANCELLED', decided_at = now()
          WHERE job_id = ? AND tenant_id = ? AND status = 'PENDING' RETURNING id`,
        [jobId, tenantId],
      );
      const updated = await tx.get<ExecutionJobRow>(
        `UPDATE agent.execution_jobs
            SET status = 'CANCELLED', import_status = 'skipped', completed_at = now(),
                finalized_at = now(), updated_at = now()
          WHERE id = ? AND tenant_id = ?
         RETURNING *`,
        [jobId, tenantId],
      );
      await tx.run(
        `UPDATE agent.outbox_events
            SET status = 'FAILED', last_error = 'cancelled_while_waiting_approval', published_at = COALESCE(published_at, now())
          WHERE job_id = ? AND tenant_id = ? AND published_at IS NULL`,
        [jobId, tenantId],
      );
      await tx.run(
        `INSERT INTO agent.execution_logs (tenant_id, job_id, level, event_code, message, metadata)
         VALUES (?, ?, 'INFO', 'JOB_CANCELLED', 'Job cancelled while waiting for approval', ?::jsonb)`,
        [tenantId, jobId, JSON.stringify({ cancelled_by: userId, approval_tasks_closed: closed.length })],
      );
      return { cancelled: true, cancellation_state: "cancelled", job: updated! };
    }

    // Active worker holds lease: record cancel request without claiming completion.
    await tx.run(
      `INSERT INTO agent.execution_logs (tenant_id, job_id, level, event_code, message, metadata)
       VALUES (?, ?, 'WARN', 'CANCEL_REQUESTED', 'Cancellation requested; awaiting worker confirmation', ?::jsonb)`,
      [
        tenantId,
        jobId,
        JSON.stringify({ requested_by: userId, status_at_request: job.status }),
      ],
    );
    return {
      cancelled: false,
      cancellation_state: "requested_pending_worker_confirmation",
      job,
    };
  });
}
