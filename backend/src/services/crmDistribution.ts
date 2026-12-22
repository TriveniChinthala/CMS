
// The endpoint is whatever is stored on tenant_crm_oauth_settings.api_url
// (Integrations). Payload is chosen from that URL path — never from tenant name:
//   /presentations     → CLM Presentation v1 (one POST, unsigned documentUrl)
//   /cms/v1/content    → CMS Content Push v1 (one POST per page, unsigned public assetUrl)
// Preview returns a permanent unsigned S3 object URL (not a presigned URL).

import type { TenantDb } from "../db/pg/tenantDb.js";
import { logger } from "../lib/logger.js";
import {
  decryptCrmSecret,
  fetchSalesforceToken,
  fetchWithRetry,
  formatNetworkError,
  isCrmOAuthReady,
  isHttpsUrl,
  type CrmOAuthRow,
} from "./crmOAuth.js";
import { prepareCmsContentPushPages } from "./crmPagePreparation.js";
import {
  getLastSuccessfulSend,
  pickDistributionAsset,
  type DistributionAsset,
} from "./distribution.js";
import { getPublicS3ObjectUrl } from "./storageConfig.js";

export type SalesforcePayloadProfile = "clm_presentation_v1" | "cms_content_push_v1";

export const ALLOWED_TRAINING_TYPES = [
  "Medical",
  "Compliance and Policy",
  "Company Communication",
  "References",
] as const;

export type AllowedTrainingType = (typeof ALLOWED_TRAINING_TYPES)[number];

export function isAllowedTrainingType(val: unknown): val is AllowedTrainingType {
  return typeof val === "string" && (ALLOWED_TRAINING_TYPES as readonly string[]).includes(val.trim());
}

/** Choose payload from the stored Apex REST URL. Tenant name is never consulted. */
export function payloadProfileFromApiUrl(apiUrl: string | null | undefined): SalesforcePayloadProfile {
  const raw = (apiUrl ?? "").trim();
  let path = raw.toLowerCase();
  try {
    if (raw) path = new URL(raw).pathname.toLowerCase();
  } catch {
    /* keep lowercased raw string */
  }
  if (path.includes("/cms/v1/content")) return "cms_content_push_v1";
  return "clm_presentation_v1";
}

export type SendGuardError =
  | "DOCUMENT_NOT_ELIGIBLE"
  | "EMAIL_TEMPLATE_USE_CRM_EMAIL"
  | "DOCUMENT_NOT_APPROVED"
  | "CRM_NOT_CONFIGURED"
  | "NO_ASSET"
  | "ASSET_NOT_ON_S3"
  | "ALREADY_DISTRIBUTED"
  | "invalid_api_url";

export interface SendGuardInput {
  eligible: boolean;
  approved: boolean;
  crmReady: boolean;
  hasAsset: boolean;
  assetOnS3: boolean;
  alreadyDistributed: boolean;
  confirm: boolean;
  apiUrlHttps: boolean;
}

export function evaluateSendGuards(
  input: SendGuardInput,
): { ok: true } | { ok: false; error: SendGuardError; requires_confirmation?: boolean } {
  if (!input.approved) return { ok: false, error: "DOCUMENT_NOT_APPROVED" };
  if (!input.eligible) return { ok: false, error: "DOCUMENT_NOT_ELIGIBLE" };
  if (!input.crmReady) return { ok: false, error: "CRM_NOT_CONFIGURED" };
  if (!input.hasAsset) return { ok: false, error: "NO_ASSET" };
  // documentUrl / slide sourceUrl require a public S3 object URL.
  if (!input.assetOnS3) return { ok: false, error: "ASSET_NOT_ON_S3" };
  if (!input.apiUrlHttps) return { ok: false, error: "invalid_api_url" };
  // Duplicate check: any prior successful send requires explicit confirm === true.
  // Failed attempts do not count. Truthy strings/1 are NOT accepted — callers must
  // pass a boolean (route enforces body.confirm === true).
  if (input.alreadyDistributed && input.confirm !== true) {
    return { ok: false, error: "ALREADY_DISTRIBUTED", requires_confirmation: true };
  }
  return { ok: true };
}

/** Human-readable copy for the 409 resend gate (API + UI confirm dialog). */
export const ALREADY_DISTRIBUTED_MESSAGE =
  "This document was already sent to CRM. Confirm to POST it again.";

export function buildAlreadyDistributedResponse(lastSuccess: {
  initiated_at: string;
  salesforce_id: string | null;
} | null): {
  error: "ALREADY_DISTRIBUTED";
  requires_confirmation: true;
  last_sent_at: string | null;
  salesforce_id: string | null;
  message: string;
} {
  return {
    error: "ALREADY_DISTRIBUTED",
    requires_confirmation: true,
    last_sent_at: lastSuccess?.initiated_at ?? null,
    salesforce_id: lastSuccess?.salesforce_id ?? null,
    message: ALREADY_DISTRIBUTED_MESSAGE,
  };
}

/** Never pass CMS content_type through as Salesforce CLM `kind`. */
export function mapSalesforceKind(_contentType: string | null | undefined): "Standard" {
  return "Standard";
}

export function mapSlideFileType(mimeType: string | null | undefined, fileName: string): string {
  if (mimeType === "application/pdf") return "pdf";
  const ext = fileName.includes(".") ? fileName.split(".").pop()?.toLowerCase() : "";
  if (ext === "pdf" || ext === "png" || ext === "jpg" || ext === "jpeg" || ext === "html") {
    return ext === "jpeg" ? "jpg" : ext;
  }
  return "pdf";
}

export function isVideoAsset(mimeType: string | null | undefined, fileName: string): boolean {
  if ((mimeType ?? "").toLowerCase().startsWith("video/")) return true;
  const ext = fileName.includes(".") ? fileName.split(".").pop()?.toLowerCase() ?? "" : "";
  return ["mp4", "mov", "webm", "m4v"].includes(ext);
}

export function buildClmExternalId(documentId: number, version: string | null | undefined): string {
  const v = (version ?? "1").trim() || "1";
  return `CMS-DOC-${documentId}-V${v}`;
}

export interface PresentationSlidePayload {
  name: string;
  slideNo: number;
  resourceName: string;
  fileType: string;
  isVideo: boolean;
  brand: string | null;
  /** Unsigned public S3 URL for the slide file (same as presentation documentUrl). */
  sourceUrl: string;
  documentUrl: string;
  /** Alternate keys some CLM Apex handlers read. */
  url: string;
  fileUrl: string;
  htmlBody: string;
}

/** Salesforce CLM Presentation create/update body. */
export interface PresentationPayload {
  /** Existing Salesforce Presentation Id — set on resend when known (update path). */
  id?: string;
  name: string;
  brand: string | null;
  clmExternalId: string;
  presentationCode: string;
  kind: "Standard";
  version: string;
  isCustom: boolean;
  isFavorite: boolean;
  isTraining: boolean;
  trainingType?: string | null;
  /** Unsigned public S3 HTTPS URL of the approved distribution asset. */
  documentUrl: string;
  slideCount: number;
  slides: PresentationSlidePayload[];
  /** Approved-document metadata Salesforce may store or ignore. */
  approvalCode: string | null;
  approvedAt: string | null;
  expiresAt: string | null;
  countries: string[];
  languages: string[];
  documentType: string | null;
  contentType: string | null;
  marketableProductName: string | null;
  marketableProductId: string | null;
  thumbnailSymbol: string | null;
}

export function buildPresentationPayload(opts: {
  documentId: number;
  title: string;
  documentNumber: string;
  brand: string | null;
  contentType: string | null | undefined;
  documentTypeLabel: string | null | undefined;
  approvalCode: string | null | undefined;
  approvedAt: string | null | undefined;
  expiresAt: string | null | undefined;
  countries: string[];
  languages: string[];
  asset: DistributionAsset;
  documentUrl: string;
  salesforceId?: string | null;
  isTraining?: boolean;
  trainingType?: string | null;
}): PresentationPayload {
  const version = opts.asset.version?.trim() || "1.0";
  const name = opts.title.trim() || opts.documentNumber;
  const documentUrl = opts.documentUrl.trim();
  const brand = opts.brand?.trim() || null;
  const payload: PresentationPayload = {
    name,
    brand,
    clmExternalId: buildClmExternalId(opts.documentId, version),
    presentationCode: opts.documentNumber,
    kind: mapSalesforceKind(opts.contentType),
    version,
    isCustom: false,
    isFavorite: false,
    isTraining: opts.isTraining === true,
    trainingType: opts.isTraining ? (opts.trainingType?.trim() || null) : null,
    documentUrl,
    slideCount: 1,
    slides: [
      {
        name,
        slideNo: 1,
        resourceName: opts.asset.file_name,
        fileType: mapSlideFileType(opts.asset.mime_type, opts.asset.file_name),
        isVideo: isVideoAsset(opts.asset.mime_type, opts.asset.file_name),
        brand,
        sourceUrl: documentUrl,
        documentUrl,
        url: documentUrl,
        fileUrl: documentUrl,
        // Some CLM handlers only persist media from htmlBody.
        htmlBody: `<a href="${documentUrl}">${opts.asset.file_name}</a>`,
      },
    ],
    approvalCode: opts.approvalCode?.trim() || null,
    approvedAt: opts.approvedAt ?? null,
    expiresAt: opts.expiresAt ?? null,
    countries: opts.countries,
    languages: opts.languages,
    documentType: opts.documentTypeLabel?.trim() || null,
    contentType: opts.contentType?.trim() || null,
    // No separate SF product master in CMS yet — brand is the closest label.
    marketableProductName: brand,
    marketableProductId: null,
    thumbnailSymbol: null,
  };
  const sfId = opts.salesforceId?.trim();
  if (sfId) payload.id = sfId;
  return payload;
}

export const CMS_CONTENT_PUSH_APPROVAL_STATUS = "Approved Promotional" as const;
export const CMS_CONTENT_PUSH_APPROVAL_STATUS_NON_PROMOTIONAL = "Approved Non Promotional" as const;
/** Salesforce `Asset_URL__c` is a 255-char text field. Signed S3 URLs exceed it. */
export const SALESFORCE_ASSET_URL_MAX_LENGTH = 255;

export function assertSalesforceAssetUrl(url: string): string {
  const trimmed = url.trim();
  if (trimmed.length > SALESFORCE_ASSET_URL_MAX_LENGTH) {
    throw new Error(
      `assetUrl exceeds Salesforce Asset_URL__c max length (${trimmed.length} > ${SALESFORCE_ASSET_URL_MAX_LENGTH})`,
    );
  }
  return trimmed;
}

export interface CmsContentPushPayload {
  cmsDocumentId: string;
  title: string;
  contentType: string;
  documentType: string;
  brand: string;
  productSkuCode: string;
  approvalStatus: string;
  expiryDate: string;
  mlrReference: string;
  slideNo: number;
  slideName: string;
  assetFileType: string;
  assetUrl: string;
  isTraining: boolean;
  trainingType?: string | null;
}

/** YYYY-MM-DD from CMS datetime/date strings. Empty when no expiry is stored. */
export function toIsoDate(raw: string | null | undefined): string {
  if (!raw) return "";
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(raw).trim());
  return m?.[1] ?? "";
}

export function mapCmsPushContentType(contentType: string | null | undefined): string {
  return isPromotionalContentType(contentType) ? "Promotional" : "Non-Promotional";
}

function normalizeContentType(contentType: string | null | undefined): string {
  return (contentType ?? "").trim().toLowerCase().replace(/[-\s]+/g, "_");
}

export function isPromotionalContentType(contentType: string | null | undefined): boolean {
  return normalizeContentType(contentType) === "promotional";
}

/**
 * Salesforce Approval_Status__c from the CMS document — not a tenant constant.
 * Promotional docs → "Approved Promotional"; otherwise "Approved Non Promotional".
 * Stage name is used when it already contains an Approved* label.
 */
export function mapCmsPushApprovalStatus(
  contentType: string | null | undefined,
  stageName?: string | null,
): string {
  const stage = (stageName ?? "").trim();
  if (/approved\s+non[-\s]?promotional/i.test(stage)) {
    return CMS_CONTENT_PUSH_APPROVAL_STATUS_NON_PROMOTIONAL;
  }
  if (/approved\s+promotional/i.test(stage) && !/non/i.test(stage)) {
    return CMS_CONTENT_PUSH_APPROVAL_STATUS;
  }
  return isPromotionalContentType(contentType)
    ? CMS_CONTENT_PUSH_APPROVAL_STATUS
    : CMS_CONTENT_PUSH_APPROVAL_STATUS_NON_PROMOTIONAL;
}

export function mapCmsPushAssetFileType(mimeType: string | null | undefined, fileName: string): string {
  const mime = (mimeType ?? "").toLowerCase();
  const ext = fileName.includes(".") ? fileName.split(".").pop()?.toLowerCase() ?? "" : "";
  if (mime === "application/pdf" || ext === "pdf") return "PDF";
  if (mime.includes("presentation") || ext === "ppt" || ext === "pptx") return "PPT";
  if (mime.includes("word") || ext === "doc" || ext === "docx") return "Word";
  if (mime === "text/html" || ext === "html" || ext === "htm") return "HTML";
  if (mime.startsWith("video/") || ["mp4", "mov", "webm"].includes(ext)) return "Video";
  if (mime.startsWith("audio/") || ["mp3", "wav", "m4a"].includes(ext)) return "Audio";
  return "PDF";
}

/** CMS placeholder brand names that are not valid Salesforce Brand__c picklist values. */
const GENERIC_CMS_BRAND_NAMES = new Set(["other"]);

function isGenericCmsBrandName(name: string | null | undefined): boolean {
  const trimmed = (name ?? "").trim();
  if (!trimmed) return true;
  return GENERIC_CMS_BRAND_NAMES.has(trimmed.toLowerCase());
}

/**
 * Resolve the brand sent to Salesforce CMS Content Push (`Brand__c`).
 * Documents may use a generic CMS brand (e.g. "Other"); the SKU's brand is the
 * product brand that matches the Salesforce picklist.
 */
export function resolveCmsPushBrandName(
  documentBrand: string | null | undefined,
  skuBrand: string | null | undefined,
): string {
  const doc = (documentBrand ?? "").trim();
  const sku = (skuBrand ?? "").trim();
  if (doc && !isGenericCmsBrandName(doc)) return doc;
  if (sku && !isGenericCmsBrandName(sku)) return sku;
  return doc || sku;
}

export function buildCmsContentPushPayload(opts: {
  documentNumber: string;
  title: string;
  contentType: string | null | undefined;
  documentTypeLabel: string | null | undefined;
  brand: string | null | undefined;
  skuBrand?: string | null | undefined;
  skuCode: string | null | undefined;
  approvalCode: string | null | undefined;
  expiresAt: string | null | undefined;
  stageName?: string | null;
  slideNo: number;
  slideName: string;
  assetFileType: string;
  assetUrl: string;
  isTraining?: boolean;
  trainingType?: string | null;
}): CmsContentPushPayload {
  const title = opts.title.trim() || opts.documentNumber;
  const isTraining = opts.isTraining === true;
  return {
    cmsDocumentId: opts.documentNumber,
    title,
    contentType: mapCmsPushContentType(opts.contentType),
    documentType: opts.documentTypeLabel?.trim() || "",
    brand: resolveCmsPushBrandName(opts.brand, opts.skuBrand),
    productSkuCode: opts.skuCode?.trim() || "",
    approvalStatus: mapCmsPushApprovalStatus(opts.contentType, opts.stageName),
    expiryDate: toIsoDate(opts.expiresAt),
    mlrReference: opts.approvalCode?.trim() || "",
    slideNo: opts.slideNo,
    slideName: opts.slideName.trim() || title,
    assetFileType: opts.assetFileType,
    assetUrl: assertSalesforceAssetUrl(opts.assetUrl),
    isTraining,
    trainingType: isTraining ? (opts.trainingType?.trim() || null) : null,
  };
}

export function coerceSalesforceJson(json: unknown): Record<string, unknown> {
  if (Array.isArray(json)) {
    const first = json[0];
    if (first && typeof first === "object") return first as Record<string, unknown>;
    return { message: json.length ? JSON.stringify(json) : "empty_salesforce_array" };
  }
  if (json && typeof json === "object") return json as Record<string, unknown>;
  return {};
}

export function parseSalesforceSendResponse(
  httpStatus: number,
  json: unknown,
): { success: boolean; salesforce_id: string | null; error: string | null } {
  const obj = coerceSalesforceJson(json);
  const nested =
    obj.data && typeof obj.data === "object" ? (obj.data as Record<string, unknown>) : null;
  const idRaw =
    obj.salesforce_id ??
    obj.presentationId ??
    obj.id ??
    obj.Id ??
    nested?.salesforce_id ??
    nested?.presentationId ??
    nested?.id ??
    nested?.Id;
  const salesforceId = typeof idRaw === "string" && idRaw.trim() ? idRaw.trim() : null;
  if (httpStatus < 200 || httpStatus >= 300) {
    const msg =
      (typeof obj.error_description === "string" && obj.error_description) ||
      (typeof obj.message === "string" && obj.message) ||
      (typeof obj.error === "string" && obj.error) ||
      (typeof obj.errorCode === "string" && obj.errorCode) ||
      `salesforce_http_${httpStatus}`;
    return { success: false, salesforce_id: salesforceId, error: msg };
  }
  if (obj.success === false) {
    const msg =
      (typeof obj.message === "string" && obj.message) ||
      (typeof obj.error === "string" && obj.error) ||
      "salesforce_success_false";
    return { success: false, salesforce_id: salesforceId, error: msg };
  }
  return { success: true, salesforce_id: salesforceId, error: null };
}

/**
 * CMS Content Push: HTTP 200 + success:true can be a soft-accept that stores
 * nothing. Require a presentationId before treating the call as persisted.
 */
export function parseCmsContentPushResponse(
  httpStatus: number,
  json: unknown,
): { success: boolean; salesforce_id: string | null; error: string | null } {
  const obj = coerceSalesforceJson(json);
  const presentationId =
    typeof obj.presentationId === "string" && obj.presentationId.trim()
      ? obj.presentationId.trim()
      : null;
  if (httpStatus < 200 || httpStatus >= 300) {
    const msg =
      (typeof obj.message === "string" && obj.message) ||
      (typeof obj.error === "string" && obj.error) ||
      (typeof obj.errorCode === "string" && obj.errorCode) ||
      `salesforce_http_${httpStatus}`;
    return { success: false, salesforce_id: presentationId, error: msg };
  }
  if (obj.success === false || !presentationId) {
    const msg =
      (typeof obj.message === "string" && obj.message) ||
      (typeof obj.error === "string" && obj.error) ||
      "salesforce_not_persisted";
    return { success: false, salesforce_id: presentationId, error: msg };
  }
  return { success: true, salesforce_id: presentationId, error: null };
}

const SECRET_KEYS = new Set([
  "authorization",
  "access_token",
  "client_secret",
  "client_id",
  "password",
]);

export function sanitizeLogPayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeLogPayload);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEYS.has(k.toLowerCase())) out[k] = "***REDACTED***";
    else out[k] = sanitizeLogPayload(v);
  }
  return out;
}

function clip(s: string, max = 8000): string {
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

export interface EligibleDocumentRow {
  id: number;
  document_number: string;
  title: string;
  content_type: string;
  approved_at: string | null;
  expires_at: string | null;
  superseded_at: string | null;
  is_disabled: number;
  countries_json: string | null;
  languages_json: string | null;
  current_stage_name: string;
  issues_approval_code: number;
  document_state_slug: string | null;
  document_type_label: string | null;
  document_type_code?: string | null;
  is_crm_email_review_doc?: number | boolean | null;
  brand_name: string | null;
  sku_brand_name: string | null;
  approval_code: string | null;
  sku_code: string | null;
  is_training?: number | null;
  training_type?: string | null;
  current_version_id?: number | null;
}

/** Email templates & Approved Email review documents belong to CRM Email Distribution, not CLM distribution. */
export function isEmailTemplateDocument(row: Pick<EligibleDocumentRow, "document_type_code" | "is_crm_email_review_doc">): boolean {
  return (row.document_type_code ?? "").toLowerCase() === "email" || Boolean(row.is_crm_email_review_doc);
}

export const EMAIL_TEMPLATE_CLM_BLOCKED_MESSAGE =
  "Email templates are distributed through CRM Email Distribution, not CLM distribution.";

export function isDocumentEligible(row: EligibleDocumentRow): boolean {
  return (
    Boolean(row.approved_at) &&
    !row.superseded_at &&
    row.issues_approval_code === 1 &&
    row.is_disabled !== 1 &&
    row.document_state_slug !== "withdrawn"
  );
}

export async function loadDistributionDocument(
  tdb: TenantDb,
  id: number,
): Promise<EligibleDocumentRow | null> {
  return (
    (await tdb.get<EligibleDocumentRow>(
      `SELECT d.id, d.document_number, d.title, d.content_type, d.approved_at, d.expires_at,
              d.superseded_at, d.is_disabled, d.countries_json, d.languages_json,
              d.is_training, d.training_type, d.current_version_id,
              s.name AS current_stage_name, s.issues_approval_code,
              ds.slug AS document_state_slug,
              ct.type_label AS document_type_label,
              ct.type_code AS document_type_code,
              EXISTS (SELECT 1 FROM crm_email_template_lifecycle l WHERE l.document_id = d.id) AS is_crm_email_review_doc,
              b.name AS brand_name,
              sku_brand.name AS sku_brand_name,
              sku.code AS sku_code,
              (SELECT ac.code FROM approval_codes ac
                WHERE ac.document_id = d.id
                ORDER BY ac.issued_at DESC, ac.id DESC LIMIT 1) AS approval_code
         FROM documents d
         JOIN stages s ON s.id = d.current_stage_id
         LEFT JOIN document_states ds ON ds.id = s.document_state_id
         LEFT JOIN content_taxonomy ct ON ct.id = d.document_type_id
         LEFT JOIN brands b ON b.id = d.brand_id
         LEFT JOIN skus sku ON sku.id = d.sku_id
         LEFT JOIN brands sku_brand ON sku_brand.id = sku.brand_id
        WHERE d.id = ?`,
      [id],
    )) ?? null
  );
}

async function insertLog(
  tdb: TenantDb,
  row: {
    document_id: number;
    document_version_id?: number | null;
    asset_id: number | null;
    initiated_by: number;
    is_resend: boolean;
    is_training?: boolean;
    training_type?: string | null;
    request: unknown;
    http_status: number | null;
    response_body: string | null;
    status: "success" | "failed";
    error: string | null;
    salesforce_id: string | null;
  },
): Promise<void> {
  const isTrainingVal = row.is_training === true ? 1 : 0;
  const trainingTypeVal = row.is_training === true ? (row.training_type?.trim() || null) : null;
  await tdb.run(
    `INSERT INTO crm_distribution_log
       (document_id, document_version_id, asset_id, initiated_by, initiated_at, is_resend,
        is_training, training_type, request_json, http_status, response_body, status, error, salesforce_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.document_id,
      row.document_version_id ?? null,
      row.asset_id,
      row.initiated_by,
      new Date().toISOString(),
      row.is_resend ? 1 : 0,
      isTrainingVal,
      trainingTypeVal,
      row.request != null ? JSON.stringify(sanitizeLogPayload(row.request)) : null,
      row.http_status,
      row.response_body,
      row.status,
      row.error,
      row.salesforce_id,
    ],
  );
}

export async function persistDistributionState(
  tdb: TenantDb,
  opts: {
    documentId: number;
    documentVersionId?: number | null;
    isTraining: boolean;
    trainingType?: string | null;
  },
): Promise<void> {
  const isTrainingBool = opts.isTraining === true;
  const resolvedType = isTrainingBool ? (opts.trainingType?.trim() || null) : null;
  const versionId = opts.documentVersionId ?? null;

  if (versionId) {
    await tdb.run(
      `UPDATE document_versions
          SET is_training = ?,
              training_type = ?,
              distribution_content_type = ?
        WHERE id = ?`,
      [
        isTrainingBool ? 1 : 0,
        resolvedType,
        isTrainingBool ? "training" : "promotional",
        versionId,
      ],
    );
  }

  await tdb.run(
    `UPDATE documents
        SET is_training = ?,
            training_type = ?,
            content_type = CASE WHEN ? = 1 THEN content_type ELSE 'promotional' END
      WHERE id = ?`,
    [
      isTrainingBool ? 1 : 0,
      resolvedType,
      isTrainingBool ? 1 : 0,
      opts.documentId,
    ],
  );
}

/**
 * Preview returns a permanent unsigned S3 HTTPS object URL
 * (`https://{bucket}.s3.{region}.amazonaws.com/{key}`) — no signature, no expiry.
 * Requires the asset on S3. Anonymous GET only works if the bucket/object is public-read.
 */
export async function previewDistributionUrl(
  tenantId: number,
  tdb: TenantDb,
  documentId: number,
): Promise<
  | { ok: true; url: string; asset_id: number; kind: "s3_public" }
  | { ok: false; status: number; error: SendGuardError | "invalid_document_id" | "not_found"; message?: string }
> {
  const row = await loadDistributionDocument(tdb, documentId);
  if (!row) return { ok: false, status: 404, error: "not_found" };
  if (isEmailTemplateDocument(row)) {
    return { ok: false, status: 400, error: "EMAIL_TEMPLATE_USE_CRM_EMAIL", message: EMAIL_TEMPLATE_CLM_BLOCKED_MESSAGE };
  }
  if (!isDocumentEligible(row)) {
    return { ok: false, status: 400, error: "DOCUMENT_NOT_ELIGIBLE" };
  }
  const asset = await pickDistributionAsset(tdb, documentId);
  if (!asset) return { ok: false, status: 400, error: "NO_ASSET" };
  if (asset.storage_provider !== "s3") {
    return { ok: false, status: 400, error: "ASSET_NOT_ON_S3" };
  }
  try {
    const url = await getPublicS3ObjectUrl(
      tenantId,
      tdb,
      asset.storage_provider,
      asset.relative_path,
    );
    return { ok: true, url, asset_id: asset.id, kind: "s3_public" };
  } catch (e) {
    const msg = (e as Error).message;
    if (msg === "ASSET_NOT_ON_S3" || msg === "s3_config_missing") {
      return { ok: false, status: 400, error: "ASSET_NOT_ON_S3" };
    }
    throw e;
  }
}

export async function postSalesforceJson(
  apiUrl: string,
  token: string,
  payload: unknown,
): Promise<{ httpStatus: number; responseBody: string; parsedJson: unknown }> {
  let res: Response;
  try {
    res = await fetchWithRetry(apiUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    throw new Error(formatNetworkError(e, "salesforce_post"));
  }
  const responseBody = await res.text();
  let parsedJson: unknown = {};
  try {
    parsedJson = responseBody ? JSON.parse(responseBody) : {};
  } catch {
    parsedJson = { message: clip(responseBody, 500) };
  }
  return { httpStatus: res.status, responseBody, parsedJson };
}

async function sendCmsContentPush(opts: {
  tenantId: number;
  tdb: TenantDb;
  documentId: number;
  userId: number;
  isResend: boolean;
  doc: EligibleDocumentRow;
  crm: CrmOAuthRow;
  asset: DistributionAsset;
  token: string;
  lastSalesforceId: string | null;
  isTraining?: boolean;
  trainingType?: string | null;
}): Promise<{
  ok: true;
  status: "success" | "failed";
  http_status: number | null;
  salesforce_id: string | null;
  error: string | null;
  is_resend: boolean;
  warning?: string | null;
} | { ok: false; http: number; error: SendGuardError }> {
  const { tenantId, tdb, documentId, userId, isResend, doc, crm, asset, token, lastSalesforceId, isTraining, trainingType } = opts;
  let warning: string | null = null;
  let pages;
  try {
    pages = await prepareCmsContentPushPages({
      tenantId,
      tdb,
      documentId,
      title: doc.title,
      asset,
      assetFileType: mapCmsPushAssetFileType(asset.mime_type, asset.file_name),
      onNotice: (message) => { warning = message; },
    });
  } catch (e) {
    const msg = (e as Error).message;
    if (msg === "ASSET_NOT_ON_S3" || msg === "s3_config_missing") {
      return { ok: false, http: 400, error: "ASSET_NOT_ON_S3" };
    }
    throw e;
  }

  let payloads: CmsContentPushPayload[];
  try {
    payloads = pages.map((page) =>
      buildCmsContentPushPayload({
        documentNumber: doc.document_number,
        title: doc.title,
        contentType: doc.content_type,
        documentTypeLabel: doc.document_type_label,
        brand: doc.brand_name,
        skuBrand: doc.sku_brand_name,
        skuCode: doc.sku_code,
        approvalCode: doc.approval_code,
        expiresAt: doc.expires_at,
        stageName: doc.current_stage_name,
        slideNo: page.slideNo,
        slideName: page.slideName,
        assetFileType: page.assetFileType,
        assetUrl: page.assetUrl,
        isTraining: isTraining === true,
        trainingType,
      }),
    );
  } catch (e) {
    const error = (e as Error).message || "cms_payload_invalid";
    await insertLog(tdb, {
      document_id: documentId,
      asset_id: asset.id,
      initiated_by: userId,
      is_resend: isResend,
      request: {
        api_url: crm.api_url,
        profile: "cms_content_push_v1",
        isTraining: isTraining === true,
        trainingType: isTraining ? (trainingType?.trim() || null) : null,
      },
      http_status: null,
      response_body: null,
      status: "failed",
      error,
      salesforce_id: lastSalesforceId,
    });
    return { ok: true, status: "failed", http_status: null, salesforce_id: null, error, is_resend: isResend };
  }

  let httpStatus: number | null = null;
  let responseBody = "";
  let parsed: { success: boolean; salesforce_id: string | null; error: string | null } = {
    success: false,
    salesforce_id: null,
    error: "no_pages",
  };
  const sent: CmsContentPushPayload[] = [];

  for (const payload of payloads) {
    sent.push(payload);
    try {
      const posted = await postSalesforceJson(crm.api_url, token, payload);
      httpStatus = posted.httpStatus;
      responseBody = posted.responseBody;
      parsed = parseCmsContentPushResponse(posted.httpStatus, posted.parsedJson);
    } catch (e) {
      const error = (e as Error).message || "salesforce_post_failed";
      logger.warn({ documentId, err: error }, "salesforce cms content push POST failed");
      await insertLog(tdb, {
        document_id: documentId,
        asset_id: asset.id,
        initiated_by: userId,
        is_resend: isResend,
        request: {
          api_url: crm.api_url,
          profile: "cms_content_push_v1",
          isTraining: isTraining === true,
          trainingType: isTraining ? (trainingType?.trim() || null) : null,
          pages: sent,
        },
        http_status: httpStatus,
        response_body: clip(responseBody),
        status: "failed",
        error,
        salesforce_id: lastSalesforceId,
      });
      return { ok: true, status: "failed", http_status: httpStatus, salesforce_id: null, error, is_resend: isResend };
    }
    if (!parsed.success) break;
  }

  const documentVersionId = asset.document_version_id ?? doc.current_version_id ?? null;
  await insertLog(tdb, {
    document_id: documentId,
    document_version_id: documentVersionId,
    asset_id: asset.id,
    initiated_by: userId,
    is_resend: isResend,
    is_training: isTraining === true,
    training_type: trainingType,
    request: {
      api_url: crm.api_url,
      profile: "cms_content_push_v1",
      isTraining: isTraining === true,
      trainingType: isTraining ? (trainingType?.trim() || null) : null,
      pages: sent,
    },
    http_status: httpStatus,
    response_body: clip(responseBody),
    status: parsed.success ? "success" : "failed",
    error: parsed.error,
    salesforce_id: parsed.salesforce_id ?? lastSalesforceId,
  });

  if (parsed.success) {
    await persistDistributionState(tdb, {
      documentId,
      documentVersionId,
      isTraining: isTraining === true,
      trainingType,
    });
  }

  return {
    ok: true,
    status: parsed.success ? "success" : "failed",
    http_status: httpStatus,
    salesforce_id: parsed.salesforce_id,
    error: parsed.error,
    is_resend: isResend,
    warning,
  };
}

export async function sendDocumentForDistribution(opts: {
  tenantId: number;
  tdb: TenantDb;
  documentId: number;
  userId: number;
  confirm: boolean;
  isTraining?: boolean;
  trainingType?: string | null;
  countries: string[];
  languages: string[];
  document: EligibleDocumentRow;
  crm: CrmOAuthRow | null;
}): Promise<
  | {
      ok: true;
      status: "success" | "failed";
      http_status: number | null;
      salesforce_id: string | null;
      error: string | null;
      is_resend: boolean;
      warning?: string | null;
    }
  | {
      ok: false;
      http: number;
      error: SendGuardError;
      last_sent_at?: string | null;
      salesforce_id?: string | null;
      requires_confirmation?: boolean;
      message?: string;
    }
> {
  const {
    tenantId,
    tdb,
    documentId,
    userId,
    confirm,
    isTraining,
    trainingType,
    countries,
    languages,
    document: doc,
    crm,
  } = opts;
  if (isEmailTemplateDocument(doc)) {
    return {
      ok: false,
      http: 400,
      error: "EMAIL_TEMPLATE_USE_CRM_EMAIL",
      message: EMAIL_TEMPLATE_CLM_BLOCKED_MESSAGE,
    };
  }
  const lastSuccess = await getLastSuccessfulSend(tdb, documentId);
  const asset = await pickDistributionAsset(tdb, documentId);
  const guard = evaluateSendGuards({
    eligible: isDocumentEligible(doc),
    approved: Boolean(doc.approved_at),
    crmReady: isCrmOAuthReady(crm),
    hasAsset: Boolean(asset),
    assetOnS3: asset?.storage_provider === "s3",
    alreadyDistributed: Boolean(lastSuccess),
    confirm,
    apiUrlHttps: Boolean(crm?.api_url && isHttpsUrl(crm.api_url)),
  });
  if (!guard.ok) {
    const http = guard.error === "ALREADY_DISTRIBUTED" ? 409 : 400;
    if (guard.error === "ALREADY_DISTRIBUTED") {
      const body = buildAlreadyDistributedResponse(lastSuccess);
      return {
        ok: false,
        http,
        error: body.error,
        requires_confirmation: body.requires_confirmation,
        last_sent_at: body.last_sent_at,
        salesforce_id: body.salesforce_id,
        message: body.message,
      };
    }
    return {
      ok: false,
      http,
      error: guard.error,
      last_sent_at: lastSuccess?.initiated_at ?? null,
      requires_confirmation: guard.requires_confirmation,
    };
  }

  const readyCrm = crm!;
  const readyAsset = asset!;
  const isResend = Boolean(lastSuccess);
  const profile = payloadProfileFromApiUrl(readyCrm.api_url);

  let token: string;
  try {
    token = await fetchSalesforceToken({
      accessTokenUrl: readyCrm.access_token_url,
      clientId: readyCrm.client_id,
      clientSecret: decryptCrmSecret(readyCrm.client_secret_enc!),
      clientAuth: readyCrm.client_auth,
      scope: readyCrm.scope,
    });
  } catch (e) {
    const error = (e as Error).message || "token_request_failed";
    await insertLog(tdb, {
      document_id: documentId,
      asset_id: readyAsset.id,
      initiated_by: userId,
      is_resend: isResend,
      request: { api_url: readyCrm.api_url, profile },
      http_status: null,
      response_body: null,
      status: "failed",
      error,
      salesforce_id: lastSuccess?.salesforce_id ?? null,
    });
    return { ok: true, status: "failed", http_status: null, salesforce_id: null, error, is_resend: isResend };
  }

  if (profile === "cms_content_push_v1") {
    return sendCmsContentPush({
      tenantId,
      tdb,
      documentId,
      userId,
      isResend,
      doc,
      crm: readyCrm,
      asset: readyAsset,
      token,
      lastSalesforceId: lastSuccess?.salesforce_id ?? null,
      isTraining: isTraining === true,
      trainingType,
    });
  }

  let documentUrl: string;
  try {
    documentUrl = await getPublicS3ObjectUrl(
      tenantId,
      tdb,
      readyAsset.storage_provider,
      readyAsset.relative_path,
    );
  } catch (e) {
    const msg = (e as Error).message;
    if (msg === "ASSET_NOT_ON_S3" || msg === "s3_config_missing") {
      return { ok: false, http: 400, error: "ASSET_NOT_ON_S3" };
    }
    throw e;
  }

  const payload = buildPresentationPayload({
    documentId: doc.id,
    title: doc.title,
    documentNumber: doc.document_number,
    brand: resolveCmsPushBrandName(doc.brand_name, doc.sku_brand_name),
    contentType: doc.content_type,
    documentTypeLabel: doc.document_type_label,
    approvalCode: doc.approval_code,
    approvedAt: doc.approved_at,
    expiresAt: doc.expires_at,
    countries,
    languages,
    asset: readyAsset,
    documentUrl,
    salesforceId: lastSuccess?.salesforce_id ?? null,
    isTraining: isTraining === true,
    trainingType,
  });

  let httpStatus: number | null = null;
  let responseBody = "";
  let parsedJson: unknown = {};
  try {
    const posted = await postSalesforceJson(readyCrm.api_url, token, payload);
    httpStatus = posted.httpStatus;
    responseBody = posted.responseBody;
    parsedJson = posted.parsedJson;
  } catch (e) {
    const error = (e as Error).message || "salesforce_post_failed";
    logger.warn({ documentId, err: error }, "salesforce distribution POST failed");
    await insertLog(tdb, {
      document_id: documentId,
      document_version_id: readyAsset.document_version_id ?? doc.current_version_id ?? null,
      asset_id: readyAsset.id,
      initiated_by: userId,
      is_resend: isResend,
      is_training: isTraining === true,
      training_type: trainingType,
      request: payload,
      http_status: httpStatus,
      response_body: clip(responseBody),
      status: "failed",
      error,
      salesforce_id: lastSuccess?.salesforce_id ?? null,
    });
    return { ok: true, status: "failed", http_status: httpStatus, salesforce_id: null, error, is_resend: isResend };
  }

  const documentVersionId = readyAsset.document_version_id ?? doc.current_version_id ?? null;
  const parsed = parseSalesforceSendResponse(httpStatus ?? 0, parsedJson);
  await insertLog(tdb, {
    document_id: documentId,
    document_version_id: documentVersionId,
    asset_id: readyAsset.id,
    initiated_by: userId,
    is_resend: isResend,
    is_training: isTraining === true,
    training_type: trainingType,
    request: payload,
    http_status: httpStatus,
    response_body: clip(responseBody),
    status: parsed.success ? "success" : "failed",
    error: parsed.error,
    salesforce_id: parsed.salesforce_id ?? lastSuccess?.salesforce_id ?? null,
  });

  if (parsed.success) {
    await persistDistributionState(tdb, {
      documentId,
      documentVersionId,
      isTraining: isTraining === true,
      trainingType,
    });
  }

  return {
    ok: true,
    status: parsed.success ? "success" : "failed",
    http_status: httpStatus,
    salesforce_id: parsed.salesforce_id,
    error: parsed.error,
    is_resend: isResend,
  };
}
