// ---------------------------------------------------------------------------
// CRM Email Template Lifecycle Service
//
// Manages the approval-and-publication lifecycle for email templates that are
// submitted to the Salesforce CRM / iPad Approved Email workflow.
//
// Lifecycle: pending_approval → approved → published
//                             ↘ rejected
//            published → withdrawn | expired | superseded
//            published → publish_failed (retryable)
//
// The CONTENT snapshot (subject, body, tokens) is stored in this table at
// submission time so that approved content is immutable — later edits to the
// live email_templates row do NOT retroactively change what CRM received.
//
// This service no longer SENDS emails. Salesforce / the iPad send the approved
// emails with their own mail settings; the CMS publishes the approved template
// and records which template was used (see crmEmailLog.ts).
//
// Fix notes:
//   Fix 5 – valid_from / valid_until are enforced (UTC) when publishing.
//   Fix 6 – Separation of duties: submitter !== approver enforced in approve().
//   Fix 7 – Submit race fixed by the partial unique index in migration 128;
//            service catches the DB unique-violation and maps to already_pending.
//   Fix 8 – Publish bookkeeping: Salesforce called FIRST; only after 2xx does a
//            single transaction supersede the old published row and mark the new
//            one published. Never supersede before the Salesforce call.
// ---------------------------------------------------------------------------

import crypto from "node:crypto";
import type { TenantDb } from "../db/pg/tenantDb.js";
import { db as rawDb, withTransaction, type Db } from "../db/pg/index.js";
import { getTenantDb } from "../db/pg/tenantDb.js";
import { logger } from "../lib/logger.js";
import { config } from "../config/env.js";
import { writeAudit } from "./audit.js";
import { attachSubmissionToReviewDocument, recordReviewAssetForScan, resolveReviewContentType, type ReviewDocumentInput } from "./crmEmailDocument.js";
import { PERM_CRM_EMAIL_APPROVE } from "./crmEmailApprover.js";
import { CrmEmailTemplateServiceError, type CrmEmailTemplateError } from "./crmEmailTemplateError.js";
import { unsupportedTokens, unsupportedTokensMessage } from "./crmTemplateTokens.js";
import { SALESFORCE_ASSET_URL_MAX_LENGTH, parseTemplateFileToken, templateFileKey, templateFileUrl } from "./crmTemplateFileLinks.js";
import { diagnoseViewLink, mintTemplateViewLinks, templatePreviewUrl } from "./crmEmailViewLinks.js";
import { describeRecalls, enqueueCrmStatus, recalledLinkedDocuments } from "./crmEmailStatusSync.js";
import { assertRequiredContent, companyAddressFor, requiredContentFor } from "./crmEmailRequiredContent.js";
import { countriesForCrm, describeSender, parseAllowedCountries, parseSender, snapshotMarketAndSender } from "./crmEmailMarket.js";
import { getStorageDriver } from "./storageConfig.js";
import { resolveCmsPushBrandName, mapCmsPushApprovalStatus, isPromotionalContentType, loadDistributionDocument } from "./crmDistribution.js";
import { extractTokens, type EmailTemplateRow } from "./emailTemplates.js";
import { blocksToPlainHtml, fillSampleTokens, footerLinesOf, getTheme, isThemeId, renderDocumentButtons, renderThemedEmail, themeAssetFiles, themedEmailIssues, themesForTenant, validateFooter, wireSafeHtml } from "./crmEmailThemes.js";
import { driverForBrandProbe, plannedBrandAssetUrls, probeBrandAssets, publishBrandAssetUrls } from "./crmBrandAssets.js";
import {
  getCrmOAuthSettings,
  isRichTemplatesEnabled,
  getCrmEndpoint,
  decryptCrmSecret,
  fetchSalesforceToken,
  fetchWithRetry,
  isCrmOAuthReady,
  isHttpsUrl,
  isInlineDocumentLinksEnabled,
  isSalesforcePreviewLinksEnabled,
  parseEndpointsJson,
} from "./crmOAuth.js";
import { findStorageAddresses, describeStorageAddresses } from "./crmStorageAddress.js";
import { parseDesign, validateDesign, validateAgainstBase } from "./emailDesign/design.js";
import { compileDesign } from "./emailDesign/compile.js";
import { isProductsEnabledFor } from "./productsFeature.js";
import {
  assertKindRules, DEFAULT_FRAGMENT_SLOT, fragmentEndpointFrom, fragmentSlotForWire, fragmentSlotJson, kindOf, parseFragmentSlot,
  toFragmentPayload,
} from "./crmEmailFragments.js";

/** G1: which Salesforce receiver a push goes to. */
export type CrmPushTarget = "email_template" | "email_fragment";

/** The tenant's endpoints_json map (a corrupt map counts as empty, as in getCrmEndpoint). */
function crmEndpointMap(settings: { endpoints_json?: string | null }): Record<string, string> {
  try {
    return parseEndpointsJson(settings.endpoints_json ?? null);
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type CrmTemplateStatus =
  | "pending_approval"
  | "approved"
  | "rejected"
  | "published"
  | "publish_failed"
  | "withdrawn"
  | "expired"
  | "superseded"
  // MLR review (migration 157): the route Medical -> Legal -> Regulatory is running, or a reviewer sent the template back to its creator.
  | "in_mlr_review"
  | "returned_to_creator";

export interface CrmEmailTemplateLifecycle {
  id: number;
  tenant_id: number;
  email_template_key: string;
  version: number;
  subject_snapshot: string;
  body_html_snapshot: string;
  headline_snapshot: string | null;
  preheader_snapshot: string | null;
  placeholder_tokens: string | null;
  crm_status: CrmTemplateStatus;
  submitted_by: number | null;
  /** The reviewer the tenant admin chose; null = any eligible reviewer. */
  assigned_approver_id: number | null;
  /** MLR review (migration 157): rounds started so far (0 = the template never used MLR review) and the reviewer type holding the template now. */
  review_round: number;
  current_review_step: "medical" | "legal" | "regulatory" | null;
  submitted_at: string;
  approved_by: number | null;
  approved_at: string | null;
  approval_notes: string | null;
  valid_from: string | null;
  valid_until: string | null;
  rejected_by: number | null;
  rejected_at: string | null;
  rejection_reason: string | null;
  crm_template_id: string | null;
  crm_published_at: string | null;
  crm_last_sync_at: string | null;
  crm_publish_error: string | null;
  crm_publish_attempts: number;
  withdrawn_by: number | null;
  withdrawn_at: string | null;
  withdrawal_reason: string | null;
  publish_idempotency_key: string | null;
  // CRM payload fields (migration 130). Null on rows submitted before it.
  cms_document_id: string | null;
  template_name: string | null;
  brand: string | null;
  language: string | null;
  product_sku_code: string | null;
  /**
   * Migration 156: the product row of the source document, and its name and code as they were at submission (sent as
   * productName / productCode). Null on templates submitted before; those keep working with "product not set".
   */
  product_id: number | null;
  product_name: string | null;
  product_code: string | null;
  mlr_reference: string | null;
  /** JSON array of Approved_Content__c cmsDocumentIds. */
  allowed_content_ids: string | null;
  /** JSON { "<document number>": "<label>" }: the link text of each document; absent = its title. */
  attachment_labels: string | null;
  /** The brand theme (services/crmEmailThemes.ts) that gives the email its look; absent = the plain email. */
  theme_id: string | null;
  /** Plain-text lines (newline separated) that replace the standard address in the footer of a themed email. */
  footer_text: string | null;
  asset_key: string | null;
  asset_url: string | null;
  content_hash: string | null;
  // Migration 169 — the approved email is the email that is sent. The themed HTML frozen at submit (with the
  // placeholder origin FROZEN_RENDER_ORIGIN and {{attachments}} left in place), its hash, and the hash the
  // approver signed. NULL for plain templates and rows submitted before the migration.
  render_frozen: string | null;
  render_hash: string | null;
  approved_render_hash: string | null;
  /** P0-3 (migration 184): { document number: document_versions.id } the approval was given with. */
  approved_document_versions?: string | null;
  /** P0-3: why the CMS expired it (JSON list of recalled linked documents). */
  linked_document_recall?: string | null;
  /** P0-5 (migration 185): the one hash the approval stands for, and the validity window it covered. */
  approved_binding_hash?: string | null;
  approved_valid_from?: string | null;
  approved_valid_until?: string | null;
  /** G3 (migration 190): required | not_required (non-promotional only). */
  consent_check?: string | null;
  /** G2 (migration 192): staged in the CRM for testing (under <CRM id>~TEST), and when that ended. */
  crm_staged_at?: string | null;
  crm_staged_by?: number | null;
  crm_staged_hash?: string | null;
  crm_unstaged_at?: string | null;
  /** G1 (migration 193): 'template' or 'fragment', and a template's fragment slot (null = no slot). */
  crm_kind?: string | null;
  fragment_slot_json?: string | null;
  fragment_slot_alerted_at?: string | null;
  /** P1-4 / P1-11 (migration 189): the market and sender the submission was reviewed with. */
  allowed_countries?: string | null;
  language_code?: string | null;
  sender_json?: string | null;
  // Migration 182 — the review document (document MLR engine) this submission is a version of, and the asset
  // holding the frozen email its reviewers judge, with the SHA-256 of that asset's bytes.
  document_id?: number | null;
  document_version_id?: number | null;
  review_asset_id?: number | null;
  review_asset_sha256?: string | null;
  // Migration 170 — templates built on library layouts. 'design' rows carry the block design (a COPY of the
  // layout version, never a reference), compile through services/emailDesign, and freeze their plain text too.
  render_engine: "legacy" | "design";
  design_json: string | null;
  base_layout_version_id: number | null;
  body_text_frozen: string | null;
  /** JSON of the request body of the last publish attempt, as sent to Salesforce. */
  crm_publish_payload: string | null;
  /** What Salesforce answered to the last successful publish (HTTP body, shortened). */
  crm_publish_response: string | null;
  /** Set when that answer says Salesforce could not do all of it (e.g. documents not found). */
  crm_publish_warning: string | null;
  /** Distributed document the CRM details were taken from (migration 131). */
  source_document_id: number | null;
  /** promotional | non_promotional — decides the CRM approvalStatus (migration 132). */
  content_type: string | null;
  /** JSON array of CrmTemplateField — the rep-fillable fields (migration 138). */
  fields_json: string | null;
  updated_at: string;
}

/** One email reported by Salesforce / the iPad (crm_email_send_log). */
export interface CrmEmailSendLog {
  id: number;
  tenant_id: number;
  lifecycle_id: number | null;
  request_id: string;
  /** Masked (j***@hospital.org); the CMS does not keep the doctor's address. */
  recipient_email: string;
  crm_record_ref: string | null;
  status: "pending" | "sent" | "failed" | "skipped";
  error: string | null;
  message_id: string | null;
  initiated_by_ip: string | null;
  initiated_at: string;
  cms_document_id: string | null;
  template_version: number | null;
  channel: string | null;
  rep_name: string | null;
  sent_at: string | null;
  updated_at: string | null;
  /** JSON object of what the rep chose in the template's fields (field key -> value), when the email was reported with it. */
  placeholder_values: string | null;
}

export { CrmEmailTemplateServiceError, type CrmEmailTemplateError };

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Parse a date string strictly in UTC.
 * Stored timestamps are formatted as 'YYYY-MM-DD HH:MM:SS' or ISO 8601.
 * Standard JavaScript `new Date("YYYY-MM-DD HH:MM:SS")` or `Date.parse(...)`
 * without UTC specifiers parses in local timezone (affected by process.env.TZ).
 * Appending 'Z' after converting space to 'T' guarantees consistent UTC evaluation
 * across any server timezone (e.g. Asia/Kolkata vs America/Los_Angeles).
 */
export function parseUtcMs(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return NaN;

  // 1. Date-only format (e.g. '2026-10-22'): evaluate as UTC midnight
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return Date.parse(`${trimmed}T00:00:00Z`);
  }

  // Normalize space separator to 'T' for timestamp formats
  const normalized = trimmed.replace(" ", "T");

  // 2. Timestamp with timezone offset or trailing 'Z' (anchored to require time component)
  if (/[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.test(normalized)) {
    return Date.parse(normalized);
  }

  // 3. Timestamp without timezone indicator (e.g. '2026-10-22 10:00:00' or '2026-10-22T10:00:00')
  // Append 'Z' to treat as explicit UTC
  const isoUtc = normalized + "Z";
  return Date.parse(isoUtc);
}

export function parseUtcDate(raw: string): Date {
  const ms = parseUtcMs(raw);
  return new Date(ms);
}

/**
 * Normalise a validFrom / validUntil date string to UTC 'YYYY-MM-DD HH:MM:SS'.
 * If date-only (YYYY-MM-DD):
 *   - boundary 'from'  -> 'YYYY-MM-DD 00:00:00'
 *   - boundary 'until' -> 'YYYY-MM-DD 23:59:59' (inclusive end-of-day)
 * If timestamp or offset string:
 *   - parses to UTC ms via parseUtcMs and formats as UTC 'YYYY-MM-DD HH:MM:SS'.
 */
export function normaliseUtcBoundary(raw: string, boundary: "from" | "until"): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return boundary === "from"
      ? `${trimmed} 00:00:00`
      : `${trimmed} 23:59:59`;
  }
  const ms = parseUtcMs(trimmed);
  if (isNaN(ms)) return "";
  return new Date(ms).toISOString().replace("T", " ").slice(0, 19);
}

/**
 * Sanitize recipient display name for email headers (e.g. To header):
 * - Strip CR, LF, and control characters (0x00-0x1F, 0x7F-0x9F)
 * - Strip backslashes (\), double quotes ("), and angle brackets (< and >)
 * - Preserve apostrophes (') for legitimate names like "Dr. O'Brien"
 * - Cap at 100 characters maximum
 */
export function sanitizeRecipientName(name?: string | null): string | null {
  if (!name || typeof name !== "string") return null;
  let clean = name.replace(/[\r\n\x00-\x1F\x7F-\x9F]+/g, " ");
  clean = clean.replace(/[\\"<>\u201C\u201D]/g, "");
  clean = clean.replace(/\s+/g, " ").trim();
  return clean.slice(0, 100) || null;
}

/** Strip every HTML tag from a string, collapse whitespace, normalise line endings. */
export function plainText(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ") // strip tags
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) =>
      String.fromCharCode(parseInt(hex, 16)),
    )
    .replace(/\r?\n/g, " ") // flatten newlines
    .replace(/[ \t]+/g, " ") // collapse whitespace
    .replace(/[\r\n]+/g, " ") // normalise CRLF (Fix 4)
    .trim();
}

/** Normalise a subject line: strip HTML, escape embedded CRLF (RFC 5321). */
export function normaliseSubject(raw: string): string {
  return plainText(raw)
    .replace(/\r/g, "") // drop bare CR
    .replace(/\n/g, " ") // flatten remaining LF
    .replace(/[\x00-\x1f\x7f]/g, "") // strip remaining control chars
    .slice(0, 998); // RFC 5321 max line length safety
}

/** The slug and name of a tenant: what decides which brand themes it has. */
export async function loadTenantIdentity(tenantId: number): Promise<{ slug: string; name: string }> {
  return (await rawDb.get<{ slug: string; name: string }>("SELECT slug, name FROM tenants WHERE id = ?", [tenantId])) ?? { slug: "", name: "" };
}

/** The brand themes this tenant may use (none for most tenants). */
export async function themesAvailableTo(tenantId: number) {
  return themesForTenant(await loadTenantIdentity(tenantId));
}

/** A theme can only be chosen by a tenant that has it. */
async function assertThemeAllowed(tenantId: number, theme: string | null): Promise<void> {
  if (!theme) return;
  if ((await themesAvailableTo(tenantId)).some((t) => t.id === theme)) return;
  throw new CrmEmailTemplateServiceError("invalid_crm_metadata", "CRM metadata is invalid.", {
    fields: { theme: "This brand look is not available for your organisation." },
  });
}

// ---------------------------------------------------------------------------
// Submit a custom email template for CRM approval
// ---------------------------------------------------------------------------

export async function submitTemplateForCrmApproval(
  tdb: TenantDb,
  opts: {
    emailTemplateKey: string;
    submittedBy: number;
    tenantId: number;
    actorIp?: string | null;
    /** CRM payload metadata (brand, SKU, MLR reference, ...). Validated here. */
    crm?: unknown;
    /** Distributed document the metadata was derived from (see applyDistributedSource). */
    sourceDocumentId?: number | null;
    /**
     * The origin the review copy of the email loads its images from (the request's base URL). The review
     * document's asset is written once, at submit, and is what the MLR reviewers judge and annotate.
     */
    reviewBaseUrl?: string | null;
    /**
     * The review document's title and metadata (the review content type's fields, as on the document create form),
     * captured in the submit dialog. Used when the submission starts a NEW review document; a resubmission into the
     * same document keeps that document's metadata (edited on the document itself).
     */
    reviewDocument?: ReviewDocumentInput | null;
    /**
     * When the template is valid (UTC dates; until = the expiry date Salesforce receives). Set at submit
     * so the reviewers see it; the approval keeps it and it can still be changed before publishing.
     */
    validFrom?: string | null;
    validUntil?: string | null;
  },
): Promise<CrmEmailTemplateLifecycle> {
  const crmMeta = opts.crm === undefined ? null : validateCrmMetadata(opts.crm, { mlrFromApproval: opts.sourceDocumentId == null });
  const validity = resolveValidityWindow(opts.validFrom ?? null, opts.validUntil ?? null);
  await assertThemeAllowed(opts.tenantId, crmMeta?.theme ?? null);
  // Migration 182: the review runs on the DOCUMENT MLR engine. The submission becomes a version of a review
  // document of the tenant's chosen content type, reviewed by that type's active workflow — the same stages,
  // roles, e-signatures, annotations and approval code as every other piece of promotional material. Checked
  // before anything is written, so a tenant with no usable content type gets a clear refusal.
  const reviewType = await resolveReviewContentType(tdb, crmMeta?.contentType === "non_promotional" ? "non_promotional" : "promotional");

  // 1. Load the template row.
  const tplRow = await tdb.get<EmailTemplateRow>(
    "SELECT * FROM email_templates WHERE event_type = ?",
    [opts.emailTemplateKey],
  );
  if (!tplRow) {
    throw new CrmEmailTemplateServiceError("template_not_found");
  }
  if (!tplRow.is_custom) {
    throw new CrmEmailTemplateServiceError(
      "template_not_custom",
      "Only custom templates can be submitted to CRM.",
    );
  }

  // 2. Check no pending/approved lifecycle already exists for this key.
  const existing = await tdb.get<{ id: number; crm_status: string; review_round: number }>(
    `SELECT id, crm_status, review_round FROM crm_email_template_lifecycle
     WHERE tenant_id = ? AND email_template_key = ?
       AND crm_status IN ('pending_approval', 'approved', 'published', 'in_mlr_review', 'returned_to_creator')
     ORDER BY id DESC LIMIT 1`,
    [opts.tenantId, opts.emailTemplateKey],
  );
  if (existing?.crm_status === "pending_approval" || existing?.crm_status === "in_mlr_review") {
    throw new CrmEmailTemplateServiceError(
      "already_pending",
      "This template already has a pending approval.",
    );
  }
  // A published version stays live in the CRM while its next version is reviewed (one published and one in
  // progress per template, migration 198); publishing the new version replaces it in the CRM.

  // 3. Snapshot size guard (hardening: 200 KB cap) — before touching any row.
  const bodyBytes = Buffer.byteLength(tplRow.body_html_template ?? "", "utf8");
  if (bodyBytes > 204800) {
    throw new CrmEmailTemplateServiceError(
      "template_too_large",
      `body_html_template exceeds the 200 KB limit (${bodyBytes} bytes).`,
    );
  }

  // 4. A cmsDocumentId is the Salesforce upsert key: never share it between templates.
  if (crmMeta) {
    const clash = await tdb.get<{ id: number }>(
      `SELECT id FROM crm_email_template_lifecycle
       WHERE tenant_id = ? AND cms_document_id = ? AND email_template_key <> ?
         AND crm_status IN ('pending_approval', 'approved', 'published', 'in_mlr_review', 'returned_to_creator') LIMIT 1`,
      [opts.tenantId, crmMeta.cmsDocumentId, opts.emailTemplateKey],
    );
    if (clash) {
      throw new CrmEmailTemplateServiceError(
        "invalid_crm_metadata",
        "CMS document ID is already used by another CRM template.",
        { fields: { cmsDocumentId: "This CMS document ID is already used by another CRM template." } },
      );
    }
  }

  // Migration 170: a design-engine template submits its compiled email. The design is validated (publish-grade),
  // checked against its base layout's locks, compiled once, and the compiled HTML becomes the body snapshot —
  // every later check (tokens, {{attachments}} placement, hashes) then sees exactly what will be sent.
  const designRow = tplRow as EmailTemplateRow & {
    render_engine?: string | null; design_json?: string | null; base_layout_version_id?: number | null;
  };
  const isDesignSubmit = designRow.render_engine === "design";
  let designJsonSnapshot: string | null = null;
  let bodyHtmlForSnapshot = tplRow.body_html_template;
  if (isDesignSubmit) {
    if (!designRow.design_json) {
      throw new CrmEmailTemplateServiceError("design_invalid", "This template has no design yet — open it in the builder first.");
    }
    let design;
    try {
      design = parseDesign(designRow.design_json);
    } catch (err) {
      throw new CrmEmailTemplateServiceError("design_invalid", err instanceof Error ? err.message : "The design could not be read.");
    }
    const compiled = compileDesign(design, { assetBaseUrl: FROZEN_RENDER_ORIGIN });
    const blockers = [...validateDesign(design, crmMeta?.fields.map((f) => f.key) ?? []), ...compiled.issues].filter((i) => i.level === "block");
    if (blockers.length > 0) {
      throw new CrmEmailTemplateServiceError(
        "design_invalid",
        `Fix these before submitting: ${blockers.map((b) => b.message).join(" ")}`,
        { issues: blockers },
      );
    }
    if (designRow.base_layout_version_id) {
      // P1-3: the layout's locks always apply. The version the template was built on is checked whatever has become
      // of its layout since (published, retired); a version that cannot be found is an error, never a skipped check.
      const base = await tdb.get<{ design_json: string; approval_document_id: number | null; published_at: string | null }>(
        "SELECT design_json, approval_document_id, published_at FROM email_layout_versions WHERE id = ?",
        [designRow.base_layout_version_id],
      );
      if (!base || !base.published_at) {
        throw new CrmEmailTemplateServiceError(
          "design_locked",
          "The layout this email was built on cannot be found as a published version, so its locked parts cannot be checked. Rebuild the email on a published layout.",
        );
      }
      {
        const lockIssues = validateAgainstBase(parseDesign(base.design_json), design);
        if (lockIssues.length > 0) {
          throw new CrmEmailTemplateServiceError(
            "design_locked",
            `The layout fixes parts of this email: ${lockIssues.map((i) => i.message).join(" ")}`,
            { issues: lockIssues },
          );
        }
      }
    }
    designJsonSnapshot = JSON.stringify(design);
    bodyHtmlForSnapshot = wireSafeHtml(compiled.html);
  }

  // G1 (migration 193): a fragment is one product's fixed approved block; a template may offer one fragment slot.
  const kind = kindOf((tplRow as EmailTemplateRow & { crm_kind?: string | null }).crm_kind);
  const fragmentSlot = await assertKindRules(tdb, kind, crmMeta, [tplRow.subject_template, bodyHtmlForSnapshot, tplRow.headline_template, tplRow.preheader_template]);

  if (crmMeta) {
    assertFieldsUsed(crmMeta.fields, [tplRow.subject_template, bodyHtmlForSnapshot]);
    assertTokensSupported(tplRow.subject_template, bodyHtmlForSnapshot, crmMeta.fields);
    assertAttachmentsPlaced(crmMeta.allowedContentCmsDocumentIds, [tplRow.subject_template, bodyHtmlForSnapshot]);
  }

  // 5. Determine the next version number.
  const maxVer = await tdb.get<{ v: number | null }>(
    `SELECT MAX(version) AS v FROM crm_email_template_lifecycle WHERE tenant_id = ? AND email_template_key = ?`,
    [opts.tenantId, opts.emailTemplateKey],
  );
  const nextVersion = (maxVer?.v ?? 0) + 1;

  // 6. Snapshot the current template content (immutable after this).
  const tokens = extractTokens([
    tplRow.subject_template,
    bodyHtmlForSnapshot,
    tplRow.headline_template,
    tplRow.preheader_template,
  ]);

  // A template sent back to its creator and corrected is submitted as a NEW VERSION: the returned one is kept
  // (superseded) with its frozen email, and the review document gets a new version holding the corrected email
  // (services/crmEmailDocument.ts). Anything else is a new version too.
  const resubmit = existing?.crm_status === "returned_to_creator" ? existing : null;
  // The latest earlier submission of this template, whose review document a resubmission continues.
  const previous = await tdb.get<{ id: number; document_id: number | null }>(
    "SELECT id, document_id FROM crm_email_template_lifecycle WHERE email_template_key = ? ORDER BY id DESC LIMIT 1",
    [opts.emailTemplateKey],
  );
  // Under review from the moment it is submitted: the review document's workflow decides from here.
  const startStatus = "in_mlr_review";
  // The snapshot, in the order of the columns below (key and version belong to an insert only).
  const snapshot: unknown[] = [
    tplRow.subject_template,
    bodyHtmlForSnapshot,
    tplRow.headline_template ?? null,
    tplRow.preheader_template ?? null,
    JSON.stringify(tokens),
    crmMeta?.cmsDocumentId ?? null,
    crmMeta?.templateName ?? null,
    crmMeta?.brand ?? null,
    crmMeta?.language ?? null,
    crmMeta?.productSkuCode ?? null,
    crmMeta?.mlrReference ?? null,
    crmMeta ? JSON.stringify(crmMeta.allowedContentCmsDocumentIds) : null,
    opts.sourceDocumentId ?? null,
    crmMeta?.contentType ?? null,
    crmMeta && crmMeta.fields.length > 0 ? JSON.stringify(crmMeta.fields) : null,
    crmMeta && Object.keys(crmMeta.attachmentLabels).length > 0 ? JSON.stringify(crmMeta.attachmentLabels) : null,
    // A design row has no legacy theme: its look IS the design.
    isDesignSubmit ? null : (crmMeta?.theme ?? null),
    // P0-6: no footer of its own → the product's approved company address (never an address from code).
    crmMeta?.footer || (isDesignSubmit ? null : await companyAddressFor(tdb, crmMeta?.productId ?? null, crmMeta?.contentType ?? "promotional")),
    crmMeta?.productId ?? null,
    crmMeta?.productName ?? null,
    crmMeta?.productCode ?? null,
    // Migration 170 — the engine columns travel with the snapshot.
    isDesignSubmit ? "design" : "legacy",
    designJsonSnapshot,
    isDesignSubmit ? (designRow.base_layout_version_id ?? null) : null,
  ];
  let created: { id: number; documentId: number; assetId: number };
  try {
    created = await withTransaction(async (tx) => {
      const t = getTenantDb(tx, opts.tenantId);
      if (resubmit) {
        // The returned version steps aside first: only one live submission per template (uidx_crm_etl_one_active).
        await t.run(
          `UPDATE crm_email_template_lifecycle
              SET crm_status = 'superseded', updated_at = to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
            WHERE id = ? AND crm_status = 'returned_to_creator'`,
          [resubmit.id],
        );
      }
      let id: number;
      {
        const result = await t.run(
          `INSERT INTO crm_email_template_lifecycle
             (email_template_key, version, subject_snapshot, body_html_snapshot,
              headline_snapshot, preheader_snapshot, placeholder_tokens,
              cms_document_id, template_name, brand, language, product_sku_code,
              mlr_reference, allowed_content_ids, source_document_id, content_type, fields_json, attachment_labels, theme_id, footer_text,
              product_id, product_name, product_code,
              render_engine, design_json, base_layout_version_id,
              crm_status, submitted_by, valid_from, valid_until, submitted_at, updated_at)
           VALUES
             (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
              to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'),
              to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS'))`,
          [opts.emailTemplateKey, nextVersion, ...snapshot, startStatus, opts.submittedBy, validity.from, validity.until],
        );
        id = Number(result.lastInsertRowid);
      }
      // Migration 169: freeze the branded HTML the reviewers and the approver will sign. In the same
      // transaction, so no submission ever exists half-frozen.
      // G3: the consent check the author chose (always "required" for promotional).
      await t.run("UPDATE crm_email_template_lifecycle SET consent_check = ? WHERE id = ?", [crmMeta?.consentCheck ?? "required", id]);
      // G1: the kind, and the slot settings the reviewers approve with the template (bound into the approval hash).
      await t.run("UPDATE crm_email_template_lifecycle SET crm_kind = ?, fragment_slot_json = ? WHERE id = ?", [kind, fragmentSlot ? fragmentSlotJson(fragmentSlot) : null, id]);
      // P1-4 / P1-11: the market of the source document and the tenant's sender travel with the submission.
      await snapshotMarketAndSender(t, id);
      await refreshFrozenRender(t, id);
      // Migration 182: the frozen email becomes a version of the review document, in the same transaction, so
      // no submission ever exists frozen but without the document its reviewers work on.
      const frozen = await t.get<CrmEmailTemplateLifecycle>(
        "SELECT * FROM crm_email_template_lifecycle WHERE id = ?", [id],
      );
      // P0-6: an email missing its product's required content never reaches review.
      await assertRequiredContent(t, frozen!, "submit");
      const reviewHtml = await buildReviewHtml(t, frozen!, opts.reviewBaseUrl ?? null);
      const attached = await attachSubmissionToReviewDocument(tx, opts.tenantId, opts.submittedBy, {
        lifecycle: frozen!,
        previousDocumentId: previous?.document_id ?? null,
        reviewHtml,
        contentType: reviewType,
        reviewDocument: opts.reviewDocument ?? null,
      });
      return { id, documentId: attached.documentId, assetId: attached.assetId };
    });
  } catch (err: unknown) {
    // Fix 7: concurrent submit race — catch 23505 on partial unique index
    const code = (err as any)?.code;
    const constraint = (err as any)?.constraint;
    if (code === "23505" && constraint === "uidx_crm_etl_active_cms_document_id") {
      throw new CrmEmailTemplateServiceError(
        "invalid_crm_metadata",
        "CMS document ID is already used by another CRM template.",
        { fields: { cmsDocumentId: "This CMS document ID is already used by another CRM template." } },
      );
    }
    if (code === "23505" && constraint === "uidx_crm_etl_one_active") {
      const ex = await tdb.get<{ crm_status: string }>(
        `SELECT crm_status FROM crm_email_template_lifecycle
         WHERE tenant_id = ? AND email_template_key = ?
           AND crm_status IN ('pending_approval', 'published', 'in_mlr_review', 'returned_to_creator')
         ORDER BY id DESC LIMIT 1`,
        [opts.tenantId, opts.emailTemplateKey],
      );
      if (ex?.crm_status === "published") {
        throw new CrmEmailTemplateServiceError(
          "already_published",
          "This template is already published to CRM. Withdraw it first to submit a new version.",
        );
      }
      throw new CrmEmailTemplateServiceError(
        "already_pending",
        "This template already has a pending approval.",
      );
    }
    throw err;
  }

  const lifecycleId = created.id;

  // Version management: a prior approved (or published) version is NOT retired here. It stays in force while this
  // one is reviewed; approveLifecycleFromDocument supersedes an approved one when this one is approved, and
  // publishing this one supersedes a published one, so a rejected change never costs the approved email.

  // 7. Write audit.
  await writeAudit(rawDb, {
    actorId: opts.submittedBy,
    actorType: "user",
    action: "crm_email_template.submitted",
    targetType: "crm_email_template_lifecycle",
    targetId: lifecycleId,
    after: {
      emailTemplateKey: opts.emailTemplateKey,
      version: nextVersion,
      ...(resubmit ? { previousVersionLifecycleId: resubmit.id } : {}),
      cmsDocumentId: crmMeta?.cmsDocumentId ?? null,
      resubmitted: Boolean(resubmit),
      reviewDocumentId: created.documentId,
    },
    ipAddress: opts.actorIp ?? null,
    module: "crm_email_templates",
    tenantId: opts.tenantId,
  });
  // The review copy is server-made HTML; it still gets the scan bookkeeping every stored asset has.
  await recordReviewAssetForScan(opts.tenantId, created.assetId);

  const row = await tdb.get<CrmEmailTemplateLifecycle>(
    "SELECT * FROM crm_email_template_lifecycle WHERE id = ?",
    [lifecycleId],
  );
  return row!;
}

// ---------------------------------------------------------------------------
// Distributed documents: the only source of brand / SKU / MLR / attachments
// ---------------------------------------------------------------------------

/** A product row a distributed document holds (sent to Salesforce as productName / productCode). */
export interface DocumentProduct {
  id: number;
  name: string;
  code: string;
  skuVariant: string | null;
}

export interface DistributedDocument {
  id: number;
  documentNumber: string;
  title: string;
  brand: string;
  productSkuCode: string;
  /**
   * The product rows the document holds, the one to use by default first: its own product row, else the product of its
   * primary SKU, then the products of its other SKUs (other variants). One row = used automatically; several = the
   * author picks; none = the document cannot be the source of a new template.
   */
  products: DocumentProduct[];
  mlrReference: string;
  language: CrmLanguage;
  contentType: CrmContentType;
  expiresAt: string | null;
  lastDistributedAt: string;
}

function crmLanguageFromDocument(languagesJson: string | null): CrmLanguage {
  let langs: string[] = [];
  try {
    const v = languagesJson ? JSON.parse(languagesJson) : [];
    langs = Array.isArray(v) ? v.map((l) => String(l).toLowerCase()) : [];
  } catch {
    /* malformed list → default */
  }
  if (langs.length === 0 || langs.includes("english") || langs.includes("en")) return "English";
  if (langs.includes("hindi") || langs.includes("hi")) return "Hindi";
  return "Other";
}

/**
 * Documents that were successfully pushed to the CRM through Distribution (and
 * are still current). Brand, SKU and MLR reference are the same values the
 * distribution push sent for that document.
 */
export async function listDistributedDocuments(
  tdb: TenantDb,
  tenantId: number,
): Promise<DistributedDocument[]> {
  const rows = await tdb.all<{
    id: number;
    document_number: string;
    title: string;
    content_type: string | null;
    expires_at: string | null;
    languages_json: string | null;
    brand_name: string | null;
    sku_brand_name: string | null;
    sku_code: string | null;
    approval_code: string | null;
    last_distributed_at: string;
    product_id: number | null;
    sku_product_id: number | null;
    current_version_id: number | null;
  }>(
    `SELECT d.id, d.document_number, d.title, d.content_type, d.expires_at, d.languages_json,
            d.product_id, sku.product_id AS sku_product_id, d.current_version_id,
            b.name AS brand_name, sku_brand.name AS sku_brand_name, sku.code AS sku_code,
            (SELECT ac.code FROM approval_codes ac
              WHERE ac.document_id = d.id
              ORDER BY ac.issued_at DESC, ac.id DESC LIMIT 1) AS approval_code,
            MAX(l.initiated_at) AS last_distributed_at
       FROM crm_distribution_log l
       JOIN documents d ON d.id = l.document_id
       LEFT JOIN brands b ON b.id = d.brand_id
       LEFT JOIN skus sku ON sku.id = d.sku_id
       LEFT JOIN brands sku_brand ON sku_brand.id = sku.brand_id
      WHERE l.tenant_id = ? AND l.status = 'success'
        AND d.superseded_at IS NULL AND d.is_disabled <> 1
      GROUP BY d.id, b.name, sku_brand.name, sku.code, sku.product_id
      ORDER BY MAX(l.initiated_at) DESC, d.id DESC`,
    [tenantId],
  );
  // G3: promotional and non-promotional documents are both offered; a template uses documents of its own kind only
  // (applyDistributedSource) and the viewer opens a document only for a template of the same kind.
  const promotional = rows;
  // The product rows exist for the form only while the tenant's product master is on (services/productsFeature.ts).
  const productsByDoc = (await isProductsEnabledFor(tdb)) ? await documentProducts(tdb, promotional) : new Map<number, DocumentProduct[]>();
  return promotional.map((r) => ({
    id: r.id,
    documentNumber: r.document_number,
    title: r.title,
    brand: resolveCmsPushBrandName(r.brand_name, r.sku_brand_name),
    productSkuCode: (r.sku_code ?? "").trim(),
    products: productsByDoc.get(r.id) ?? [],
    mlrReference: (r.approval_code ?? "").trim(),
    language: crmLanguageFromDocument(r.languages_json),
    contentType: (isPromotionalContentType(r.content_type) ? "promotional" : "non_promotional") as CrmContentType,
    expiresAt: r.expires_at,
    lastDistributedAt: r.last_distributed_at,
  }));
}

/**
 * The product rows of each document: its own product (documents.product_id), the product of its primary SKU, then the
 * products of the other SKUs its current version names (data_json "sku"). Distinct, in that order.
 */
async function documentProducts(
  tdb: TenantDb,
  docs: Array<{ id: number; product_id: number | null; sku_product_id: number | null; current_version_id: number | null }>,
): Promise<Map<number, DocumentProduct[]>> {
  const ordered = new Map<number, number[]>();
  const versionIds = docs.map((d) => d.current_version_id).filter((v): v is number => v != null);
  const skuIdsByVersion = new Map<number, number[]>();
  if (versionIds.length > 0) {
    const versions = await tdb.all<{ id: number; data_json: string | null }>(
      `SELECT id, data_json FROM document_versions WHERE id IN (${versionIds.map(() => "?").join(",")})`,
      versionIds,
    );
    for (const v of versions) {
      let raw: unknown;
      try { raw = v.data_json ? (JSON.parse(v.data_json) as Record<string, unknown>).sku : undefined; } catch { raw = undefined; }
      const ids = (Array.isArray(raw) ? raw : raw == null ? [] : [raw]).map(Number).filter((n) => Number.isInteger(n) && n > 0);
      skuIdsByVersion.set(Number(v.id), ids);
    }
  }
  const allSkuIds = [...new Set([...skuIdsByVersion.values()].flat())];
  const skuProduct = new Map<number, number>();
  if (allSkuIds.length > 0) {
    const skus = await tdb.all<{ id: number; product_id: number | null }>(
      `SELECT id, product_id FROM skus WHERE id IN (${allSkuIds.map(() => "?").join(",")})`,
      allSkuIds,
    );
    for (const s of skus) if (s.product_id != null) skuProduct.set(Number(s.id), Number(s.product_id));
  }
  for (const d of docs) {
    const ids: number[] = [];
    const add = (id: number | null | undefined) => { if (id != null && !ids.includes(Number(id))) ids.push(Number(id)); };
    add(d.product_id);
    add(d.sku_product_id);
    for (const s of skuIdsByVersion.get(Number(d.current_version_id)) ?? []) add(skuProduct.get(s));
    ordered.set(Number(d.id), ids);
  }
  const allProductIds = [...new Set([...ordered.values()].flat())];
  const rows = allProductIds.length === 0
    ? []
    : await tdb.all<{ id: number; name: string; code: string; sku_variant: string | null }>(
        `SELECT id, name, code, sku_variant FROM products WHERE id IN (${allProductIds.map(() => "?").join(",")})`,
        allProductIds,
      );
  const byId = new Map(rows.map((r) => [Number(r.id), { id: Number(r.id), name: r.name, code: r.code, skuVariant: r.sku_variant }]));
  const out = new Map<number, DocumentProduct[]>();
  for (const [docId, ids] of ordered) out.set(docId, ids.map((id) => byId.get(id)).filter((p): p is DocumentProduct => !!p));
  return out;
}

/**
 * Must a submission for this email template carry a product? Yes, unless the template already has a version submitted
 * without one (a template from before products): such templates keep working and show "product not set". Never while the
 * tenant's product master is off: the email then has no product at all.
 */
export async function productRequiredForTemplate(tdb: TenantDb, emailTemplateKey: string): Promise<boolean> {
  if (!(await isProductsEnabledFor(tdb))) return false;
  const legacy = await tdb.get<{ id: number }>(
    "SELECT id FROM crm_email_template_lifecycle WHERE email_template_key = ? AND product_code IS NULL LIMIT 1",
    [emailTemplateKey],
  );
  return !legacy;
}

/** The "product not set" note of a template submitted before products (null when it has one). */
export function productNotSetWarning(lc: Pick<CrmEmailTemplateLifecycle, "product_name" | "product_code">): string | null {
  return lc.product_name && lc.product_code
    ? null
    : "Product not set: this template was submitted before products, so productName and productCode are not sent.";
}

/**
 * Salesforce upsert key for an email template, e.g. `Allergo_E-2026-0001`
 * (`<prefix>_E-<year>-<seq>`; the "E" marks an email, like "P" in the
 * `Allergo_P-2026-0085` document numbers it sits beside).
 *
 *  - A template that already has a CRM id keeps it, so a new version updates the
 *    same Salesforce record instead of creating a second one.
 *  - Otherwise the next free sequence for this tenant and year is used. Ids of
 *    rejected / withdrawn / superseded rows still count, so an id is never reused.
 *  - The prefix is the one used by the source document's number.
 */
export async function resolveCmsDocumentId(
  tdb: TenantDb,
  tenantId: number,
  opts: { emailTemplateKey: string; sourceDocumentNumber?: string | null; kind?: "template" | "fragment" },
): Promise<string> {
  const existing = await tdb.get<{ cms_document_id: string }>(
    `SELECT cms_document_id FROM crm_email_template_lifecycle
      WHERE tenant_id = ? AND email_template_key = ? AND cms_document_id IS NOT NULL
      ORDER BY id DESC LIMIT 1`,
    [tenantId, opts.emailTemplateKey],
  );
  if (existing?.cms_document_id) return existing.cms_document_id;

  let prefix = /^([A-Za-z0-9.-]+?)_[A-Za-z]-\d{4}-\d+$/.exec(opts.sourceDocumentNumber ?? "")?.[1];
  if (!prefix) {
    const t = await tdb.get<{ name: string | null }>("SELECT name FROM tenants WHERE id = ?", [tenantId]);
    prefix = (t?.name ?? "").trim().split(/\s+/)[0]?.replace(/[^A-Za-z0-9]/g, "") || "CMS";
  }
  const year = new Date().getUTCFullYear();
  // G1: fragments are numbered apart (Hetero_F-2026-0001), so a fragment id never reads as an email's.
  const letter = opts.kind === "fragment" ? "F" : "E";
  const rows = await tdb.all<{ cms_document_id: string }>(
    `SELECT cms_document_id FROM crm_email_template_lifecycle
      WHERE tenant_id = ? AND cms_document_id LIKE ?`,
    [tenantId, `${prefix}\\_${letter}-${year}-%`],
  );
  const re = new RegExp(`^${prefix.replace(/[.]/g, "\\.")}_${letter}-${year}-(\\d+)$`);
  let max = 0;
  for (const r of rows) {
    const m = re.exec(r.cms_document_id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `${prefix}_${letter}-${year}-${String(max + 1).padStart(4, "0")}`;
}

/**
 * Build the CRM metadata for a submission from a distributed document: brand,
 * SKU, MLR reference and language come from the document (never from the
 * caller), and every allowed attachment must itself be a distributed document.
 * Throws `invalid_crm_metadata` with per-field messages.
 */
export async function applyDistributedSource(
  tdb: TenantDb,
  tenantId: number,
  input: unknown,
  opts: { requireProduct?: boolean } = {},
): Promise<{ crm: Record<string, unknown>; sourceDocumentId: number | null; sourceDocumentNumber: string | null }> {
  const src = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const fail = (field: string, message: string): never => {
    throw new CrmEmailTemplateServiceError("invalid_crm_metadata", message, {
      fields: { [field]: message },
    });
  };

  const sourceId = Number(src.sourceDocumentId);
  if (!Number.isInteger(sourceId) || sourceId <= 0) {
    // An email without documents: brand, SKU and product come from the Product Master instead.
    if (hasProductMasterSource(src)) return applyProductMasterSource(tdb, src, opts, fail);
    return fail("sourceDocumentId", "Select the distributed document this email is for, or choose a product SKU for an email without documents.");
  }
  const docs = await listDistributedDocuments(tdb, tenantId);
  const doc = docs.find((d) => d.id === sourceId);
  if (!doc) {
    return fail("sourceDocumentId", "This document has not been distributed to the CRM.");
  }
  if (!doc.brand) return fail("sourceDocumentId", "The document has no brand.");
  if (!doc.productSkuCode) return fail("sourceDocumentId", "The document has no product SKU.");
  if (!doc.mlrReference) {
    return fail("sourceDocumentId", "The document has no approval (MLR) code yet.");
  }

  // The product comes from the document; a name or code the client sent is never used. With several product rows (the
  // document's SKUs are of several variants) the author picks one of them by id. While the product master is off the
  // document lists no product rows, so the template gets none.
  let product: DocumentProduct | null = null;
  if (doc.products.length === 1) {
    product = doc.products[0]!;
  } else if (doc.products.length > 1) {
    const picked = Number(src.productId);
    product = doc.products.find((p) => p.id === picked) ?? null;
    if (!product) {
      return fail("productId", `This document has ${doc.products.length} products: pick the one this email is about.`);
    }
  } else if (opts.requireProduct && (await isProductsEnabledFor(tdb))) {
    return fail("sourceDocumentId", "Set the product on the document first.");
  }

  const requested = parseIdList(src.allowedContentCmsDocumentIds);
  const allowedNumbers = new Set(docs.map((d) => d.documentNumber));
  const unknown = requested.filter((id) => !allowedNumbers.has(id));
  if (unknown.length > 0) {
    return fail(
      "allowedContentCmsDocumentIds",
      `Not distributed to the CRM: ${unknown.join(", ")}.`,
    );
  }
  // G3: a promotional email links promotional documents only, a non-promotional email non-promotional ones.
  const otherKind = requested.filter((n) => docs.find((d) => d.documentNumber === n)?.contentType !== doc.contentType);
  if (otherKind.length > 0) {
    return fail(
      "allowedContentCmsDocumentIds",
      `${otherKind.join(", ")} ${otherKind.length === 1 ? "is" : "are"} ${doc.contentType === "promotional" ? "not promotional" : "promotional"}: an email links documents of its own kind only.`,
    );
  }
  // A template belongs to one brand: its documents are that brand's.
  const otherBrand = requested.filter((n) => docs.find((d) => d.documentNumber === n)?.brand !== doc.brand);
  if (otherBrand.length > 0) {
    return fail(
      "allowedContentCmsDocumentIds",
      `These documents belong to another brand than ${doc.brand}: ${otherBrand.join(", ")}.`,
    );
  }

  return {
    sourceDocumentId: doc.id,
    sourceDocumentNumber: doc.documentNumber,
    crm: {
      // Generated by resolveCmsDocumentId; the caller never chooses it.
      cmsDocumentId: src.cmsDocumentId,
      templateName: src.templateName,
      brand: doc.brand,
      language: doc.language,
      contentType: doc.contentType,
      productSkuCode: doc.productSkuCode,
      productId: product?.id ?? null,
      productName: product?.name ?? null,
      productCode: product?.code ?? null,
      mlrReference: doc.mlrReference,
      allowedContentCmsDocumentIds: requested,
      // Only the template's own documents keep a label.
      attachmentLabels: Object.fromEntries(
        Object.entries((src.attachmentLabels && typeof src.attachmentLabels === "object" ? src.attachmentLabels : {}) as Record<string, unknown>)
          .filter(([number]) => number === doc.documentNumber || requested.includes(number)),
      ),
      fields: src.fields,
      theme: src.theme,
      footer: src.footer,
      // G3: chosen by the author for a non-promotional template; promotional is always "required".
      consentCheck: src.consentCheck,
      // G1: a template's fragment slot settings (checked against its body at submit).
      fragmentSlot: src.fragmentSlot,
    },
  };
}

const hasProductMasterSource = (src: Record<string, unknown>): boolean =>
  (Number.isInteger(Number(src.skuId)) && Number(src.skuId) > 0)
  || (typeof src.productSkuCode === "string" && src.productSkuCode.trim() !== "" && typeof src.brand === "string" && src.brand.trim() !== "");

/**
 * The CRM metadata of an email WITHOUT documents. Brand, SKU code and product are read from the Product Master SKU
 * the author picked (never typed): by id, or, for a submission reopened later, by its brand and SKU code. It links
 * no documents, it is always promotional, and its MLR reference is its own approval code, set when MLR approves it
 * (approveLifecycleFromDocument).
 */
async function applyProductMasterSource(
  tdb: TenantDb,
  src: Record<string, unknown>,
  opts: { requireProduct?: boolean },
  fail: (field: string, message: string) => never,
): Promise<{ crm: Record<string, unknown>; sourceDocumentId: null; sourceDocumentNumber: null }> {
  // Brand and product by scalar subquery (the tenantDb rewriter would turn a LEFT JOIN into an inner join).
  const select =
    `SELECT s.id, s.code, s.product_id,
            (SELECT b.name FROM brands b WHERE b.id = s.brand_id) AS brand_name,
            (SELECT p.name FROM products p WHERE p.id = s.product_id) AS product_name,
            (SELECT p.code FROM products p WHERE p.id = s.product_id) AS product_code
       FROM skus s`;
  type Row = { id: number; code: string; product_id: number | null; brand_name: string | null; product_name: string | null; product_code: string | null };
  const skuId = Number(src.skuId);
  const sku = Number.isInteger(skuId) && skuId > 0
    ? await tdb.get<Row>(`${select} WHERE s.id = ? AND s.is_active = 1`, [skuId])
    : await tdb.get<Row>(
        `${select} WHERE s.code = ? AND s.is_active = 1
            AND s.brand_id IN (SELECT b.id FROM brands b WHERE LOWER(TRIM(b.name)) = LOWER(TRIM(?)))
          ORDER BY s.id LIMIT 1`,
        [String(src.productSkuCode).trim(), String(src.brand).trim()],
      );
  if (!sku) return fail("skuId", "This product SKU is not active in the Product Master.");
  if (!sku.brand_name?.trim()) return fail("skuId", "This SKU has no brand.");

  if (parseIdList(src.allowedContentCmsDocumentIds).length > 0) {
    return fail("allowedContentCmsDocumentIds", "An email without documents cannot let reps attach documents. Remove them, or pick a document the email is about.");
  }

  const productsOn = await isProductsEnabledFor(tdb);
  const product = productsOn && sku.product_id && sku.product_name && sku.product_code
    ? { id: sku.product_id, name: sku.product_name, code: sku.product_code }
    : null;
  if (!product && opts.requireProduct && productsOn) {
    return fail("skuId", "This SKU has no product. Set its product in the Product Master first.");
  }

  const language = CRM_LANGUAGES.includes(src.language as CrmLanguage) ? (src.language as CrmLanguage) : "English";
  return {
    sourceDocumentId: null,
    sourceDocumentNumber: null,
    crm: {
      cmsDocumentId: src.cmsDocumentId,
      templateName: src.templateName,
      brand: sku.brand_name.trim(),
      language,
      contentType: "promotional",
      productSkuCode: sku.code,
      productId: product?.id ?? null,
      productName: product?.name ?? null,
      productCode: product?.code ?? null,
      // Set from the email's own approval code when MLR approves it.
      mlrReference: "",
      allowedContentCmsDocumentIds: [],
      attachmentLabels: {},
      fields: src.fields,
      theme: src.theme,
      footer: src.footer,
      consentCheck: src.consentCheck,
      fragmentSlot: src.fragmentSlot,
    },
  };
}

// ---------------------------------------------------------------------------
// Approved stage: adjust the validity window, or send back for changes
// ---------------------------------------------------------------------------

/**
 * Change the validity window (and notes) of an approved, not-yet-published
 * template. The approved CONTENT and CRM details are frozen: only when the
 * template is live and when it expires can change. Same UTC rules as approve.
 * (A published template must be withdrawn first.)
 */
export async function updateApprovalValidity(
  tdb: TenantDb,
  opts: {
    lifecycleId: number;
    tenantId: number;
    actorId: number;
    validFrom?: string | null;
    validUntil?: string | null;
    notes?: string | null;
    actorIp?: string | null;
  },
): Promise<CrmEmailTemplateLifecycle> {
  const lc = await tdb.get<CrmEmailTemplateLifecycle>(
    "SELECT * FROM crm_email_template_lifecycle WHERE id = ? AND tenant_id = ?",
    [opts.lifecycleId, opts.tenantId],
  );
  if (!lc) throw new CrmEmailTemplateServiceError("lifecycle_not_found");
  if (lc.crm_status !== "approved" && lc.crm_status !== "publish_failed") {
    throw new CrmEmailTemplateServiceError(
      "not_approved",
      `The validity window can only be edited while the template is approved and not yet published (status is '${lc.crm_status}').`,
    );
  }
  const { from, until } = resolveValidityWindow(opts.validFrom, opts.validUntil);
  // P0-5: the approval covered a validity window. Narrowing it is always safe (audited); widening it reaches past
  // what MLR accepted and needs a new review. Rows approved before migration 185 fall back to the stored window.
  const bound = lc as CrmEmailTemplateLifecycle & { approved_valid_from?: string | null; approved_valid_until?: string | null; approved_binding_hash?: string | null };
  const approvedFrom = bound.approved_binding_hash ? bound.approved_valid_from ?? null : lc.valid_from;
  const approvedUntil = bound.approved_binding_hash ? bound.approved_valid_until ?? null : lc.valid_until;
  if (validityWidened(approvedFrom, approvedUntil, from, until)) {
    throw new CrmEmailTemplateServiceError(
      "validity_extension_needs_review",
      "The validity can only be shortened after approval. To extend it, reopen the template so MLR reviews it again.",
      { approvedValidFrom: approvedFrom, approvedValidUntil: approvedUntil },
    );
  }
  const notes = typeof opts.notes === "string" ? opts.notes.trim().slice(0, 1000) || null : lc.approval_notes;
  const now = new Date().toISOString().replace("T", " ").slice(0, 19);
  const updated = await tdb.get<CrmEmailTemplateLifecycle>(
    `UPDATE crm_email_template_lifecycle
     SET valid_from = ?, valid_until = ?, approval_notes = ?, updated_at = ?
     WHERE id = ? AND tenant_id = ? AND crm_status IN ('approved', 'publish_failed')
     RETURNING *`,
    [from, until, notes, now, opts.lifecycleId, opts.tenantId],
  );
  if (!updated) {
    throw new CrmEmailTemplateServiceError(
      "not_approved",
      "The template changed state while it was being edited; reload and try again.",
    );
  }
  await writeAudit(rawDb, {
    actorId: opts.actorId,
    actorType: "user",
    action: "crm_email_template.validity_updated",
    targetType: "crm_email_template_lifecycle",
    targetId: opts.lifecycleId,
    before: { valid_from: lc.valid_from, valid_until: lc.valid_until },
    after: { valid_from: from, valid_until: until },
    ipAddress: opts.actorIp ?? null,
    module: "crm_email_templates",
    tenantId: opts.tenantId,
  });
  return updated;
}

/**
 * Send an approved (not yet published) template back to its creator
 * (`returned_to_creator`) so its content or CRM details can be corrected; the
 * creator then submits it again and the CRM Email workflow reviews it from its
 * first stage. The approval (who, when, notes, validity) is cleared; nothing was
 * sent to the CRM.
 */
export async function reopenApprovedTemplate(
  tdb: TenantDb,
  opts: { lifecycleId: number; tenantId: number; actorId: number; reason?: string | null; actorIp?: string | null },
): Promise<CrmEmailTemplateLifecycle> {
  const lc = await tdb.get<CrmEmailTemplateLifecycle>(
    "SELECT * FROM crm_email_template_lifecycle WHERE id = ? AND tenant_id = ?",
    [opts.lifecycleId, opts.tenantId],
  );
  if (!lc) throw new CrmEmailTemplateServiceError("lifecycle_not_found");
  if (lc.crm_status !== "approved" && lc.crm_status !== "publish_failed") {
    throw new CrmEmailTemplateServiceError(
      "not_approved",
      `Only an approved template that is not published can be reopened (status is '${lc.crm_status}').`,
    );
  }
  const now = new Date().toISOString().replace("T", " ").slice(0, 19);
  let reopened: CrmEmailTemplateLifecycle | null | undefined;
  try {
    reopened = await tdb.get<CrmEmailTemplateLifecycle>(
      `UPDATE crm_email_template_lifecycle
       SET crm_status = 'returned_to_creator', approved_by = NULL, approved_at = NULL,
           approval_notes = NULL, valid_from = NULL, valid_until = NULL,
           approved_render_hash = NULL, approved_binding_hash = NULL, approved_document_versions = NULL,
           approved_valid_from = NULL, approved_valid_until = NULL,
           crm_publish_error = NULL, updated_at = ?
       WHERE id = ? AND tenant_id = ? AND crm_status IN ('approved', 'publish_failed')
       RETURNING *`,
      [now, opts.lifecycleId, opts.tenantId],
    );
  } catch (err) {
    // uidx_crm_etl_one_active: another submission for this template is already pending/published.
    if ((err as { code?: string })?.code === "23505") {
      throw new CrmEmailTemplateServiceError(
        "already_pending",
        "Another version of this template is already pending approval or published.",
      );
    }
    throw err;
  }
  if (!reopened) {
    throw new CrmEmailTemplateServiceError(
      "not_approved",
      "The template changed state while it was being reopened; reload and try again.",
    );
  }
  await writeAudit(rawDb, {
    actorId: opts.actorId,
    actorType: "user",
    action: "crm_email_template.reopened",
    targetType: "crm_email_template_lifecycle",
    targetId: opts.lifecycleId,
    before: { status: lc.crm_status, approved_by: lc.approved_by },
    after: { status: "returned_to_creator", reason: (opts.reason ?? "").trim().slice(0, 300) || null },
    ipAddress: opts.actorIp ?? null,
    module: "crm_email_templates",
    tenantId: opts.tenantId,
  });
  return reopened;
}

// ---------------------------------------------------------------------------
// Publish readiness: the same rules publish enforces, as a checklist
// ---------------------------------------------------------------------------

export interface PublishCheck {
  key: string;
  label: string;
  /** fail blocks publishing; warn does not. */
  status: "ok" | "fail" | "warn";
  message: string;
}

export interface PublishReadiness {
  ready: boolean;
  checks: PublishCheck[];
  /** Milliseconds until the template becomes publishable (valid_from in the future), if that is the only blocker. */
  availableInMs: number | null;
}

/**
 * Dry-run of publishApprovedTemplateToCrm's validation: tells the admin exactly
 * what would block (or degrade) a publish, without calling Salesforce or
 * changing anything.
 */
export async function evaluatePublishReadiness(
  tdb: TenantDb,
  tenantId: number,
  lc: CrmEmailTemplateLifecycle,
  nowMs: number = Date.now(),
  opts: { baseUrl?: string | null; /** Publish from a private or http address anyway (default: CRM_ALLOW_PRIVATE_PUBLISH_URL). */ allowPrivateBaseUrl?: boolean } = {},
): Promise<PublishReadiness> {
  const checks: PublishCheck[] = [];
  const add = (key: string, label: string, status: PublishCheck["status"], message: string) =>
    checks.push({ key, label, status, message });

  const statusOk = lc.crm_status === "approved" || lc.crm_status === "publish_failed";
  add(
    "status",
    "Approved",
    statusOk ? "ok" : "fail",
    statusOk
      ? lc.crm_status === "publish_failed"
        ? `Previous publish failed (${lc.crm_publish_error ?? "unknown error"}); it can be retried.`
        : "Approved and ready."
      : `Status is '${lc.crm_status}'; only approved templates can be published.`,
  );

  if (lc.content_type === "non_promotional") {
    add("promotional", "Content type", "ok", `Non-promotional; consent ${lc.consent_check === "not_required" ? "not required (opt-outs still respected)" : "required"}.`);
  } else {
    add(
      "promotional",
      "Promotional content",
      lc.content_type ? "ok" : "fail",
      lc.content_type ? "Promotional." : "Content type is missing.",
    );
  }

  const missing = missingCrmMetadataFields(lc).filter((f) => f !== "contentType");
  add(
    "metadata",
    "CRM details",
    missing.length === 0 ? "ok" : "fail",
    missing.length === 0
      ? `Document ID ${lc.cms_document_id}, ${lc.brand}, ${lc.product_name && lc.product_code ? `product ${lc.product_name} (${lc.product_code}), ` : ""}SKU ${lc.product_sku_code}, MLR ${lc.mlr_reference}.`
      : `Missing: ${missing.join(", ")}. Reopen the template and add the CRM details.`,
  );
  // The Product row exists only while the tenant's product master is on; off, an email has no product to check.
  if (await isProductsEnabledFor(tdb)) {
    const productWarning = productNotSetWarning(lc);
    add(
      "product",
      "Product",
      productWarning ? "warn" : "ok",
      productWarning ?? `${lc.product_name} (${lc.product_code}), from the document.`,
    );
  }

  const badTokens = unsupportedSnapshotTokens(lc);
  add(
    "merge_fields",
    "Merge fields",
    badTokens.length === 0 ? "ok" : "fail",
    badTokens.length === 0
      ? "Every {{field}} is one Salesforce fills, a rep field, or the document list."
      : `${unsupportedTokensMessage(badTokens)} Reject this template and resubmit it with the right names.`,
  );

  // What the designer typed: a storage address in it would reach the doctor as written. (The documents' own links are made
  // by the CMS at publish and are never storage addresses; brand pictures are added by the theme, not typed.)
  const typedStorage = findStorageAddresses([lc.subject_snapshot, lc.headline_snapshot, lc.preheader_snapshot, lc.body_html_snapshot, lc.footer_text].filter(Boolean).join("\n"));
  if (typedStorage.length > 0) {
    add(
      "storage_address", "No storage address in the email", "warn",
      `The text contains a storage address (${describeStorageAddresses(typedStorage)}). A doctor must reach documents only through the CMS preview link: it is the one that is watermarked, current and can be recalled. Replace it with the Attached documents element.`,
    );
  }

  const theme = getTheme(lc.theme_id);
  if (theme) {
    const docs = await loadTemplateDocuments(tdb, lc);
    const withLinks = placedDocuments(lc, docs.numbers);
    // Rendered with stand-in links: the checks are about the markup and the text, not the real addresses.
    const sample = docs.numbers.map((n) => ({ label: docs.titles[n] ?? n, url: "https://cms.example.com/v/sample" }));
    const issues = themedEmailIssues(lc.body_html_snapshot, renderThemedEmail({ theme, subject: lc.subject_snapshot, headline: lc.headline_snapshot, preheader: lc.preheader_snapshot, bodyHtml: lc.body_html_snapshot, footerLines: footerLinesOf(lc.footer_text), documents: withLinks ? sample : null }));
    if (issues.length > 0) {
      add("theme", `${theme.name} look`, "fail", issues.map((i) => i.message).join(" "));
    } else if (withLinks && docs.inline !== true) {
      add("theme", `${theme.name} look`, "ok", `The email is drawn in the ${theme.name} theme with its mandatory information. The documents are sent as ids, so the Attached documents element stays in the HTML for Salesforce to fill with the documents the rep picks.`);
    } else {
      add("theme", `${theme.name} look`, "ok", `The email is drawn in the ${theme.name} theme with its mandatory information.`);
    }
    // Migration 169: the approved email is the email that is sent.
    add(
      "frozen_render", "Approved email frozen", lc.render_frozen ? "ok" : "warn",
      lc.render_frozen
        ? "The branded HTML was frozen when this template was submitted. Publish and Re-send send exactly those bytes; only the CMS address and the document buttons are filled in."
        : "Submitted before HTML freezing: publish draws the email afresh, so a theme or code change since the review can alter what the doctor gets. Reopen and resubmit to freeze it.",
    );
  } else if (lc.render_engine === "design") {
    // Migration 170: a design row is always frozen — its compiled email and plain text are one submitted artefact.
    add(
      "frozen_render", "Approved email frozen", lc.render_frozen ? "ok" : "fail",
      lc.render_frozen
        ? "The designed email was compiled and frozen when this template was submitted. Publish and Re-send send exactly those bytes; only the CMS address and the document buttons are filled in."
        : "This design template has no frozen email — resubmit it.",
    );
  }

  let availableInMs: number | null = null;
  if (lc.valid_from) {
    const fromMs = parseUtcMs(lc.valid_from);
    if (nowMs < fromMs) {
      availableInMs = fromMs - nowMs;
      add(
        "valid_from",
        "Start date reached",
        "fail",
        `Valid from ${lc.valid_from} UTC — in ${describeTimeUntil(fromMs, nowMs)}. Edit the validity window to publish earlier.`,
      );
    } else {
      add("valid_from", "Start date reached", "ok", `Valid since ${lc.valid_from} UTC.`);
    }
  } else {
    add("valid_from", "Start date reached", "ok", "No start date: valid immediately.");
  }

  if (lc.valid_until) {
    const untilMs = parseUtcMs(lc.valid_until);
    if (nowMs > untilMs) {
      add("valid_until", "Not expired", "fail", `Expired on ${lc.valid_until} UTC. Edit the validity window.`);
    } else {
      add("valid_until", "Not expired", "ok", `Expires ${lc.valid_until} UTC (in ${describeTimeUntil(untilMs, nowMs)}).`);
    }
  } else {
    add("valid_until", "Not expired", "warn", "No expiry date. Salesforce will treat the template as never expiring.");
  }

  const crm = await getCrmOAuthSettings(tdb);
  if (templateNeedsRichFormat(lc, isInlineDocumentLinksEnabled(crm))) {
    add(
      "rich_format",
      "iPad and Salesforce support",
      isRichTemplatesEnabled(crm) ? "ok" : "fail",
      isRichTemplatesEnabled(crm) ? "Rep fields and documents are enabled for this tenant." : RICH_TEMPLATES_MESSAGE,
    );
  }
  // Documents sent as ids: until Salesforce reads the preview link sent with each id, it builds the doctor's link from the
  // document's storage address. A warning only: it never stops a publish (fine for test mail).
  if (!isInlineDocumentLinksEnabled(crm) && buildCrmTemplateFile(lc).placesDocuments) {
    add("id_mode_links", "Documents sent as ids", ...idModeLinksCheck(isSalesforcePreviewLinksEnabled(crm)));
  }
  // R6: the MLR approval code the email will show.
  {
    const c = await approvalCodeFor(tdb, lc);
    if (c.state === "active") add("approval_code", "Approval code", "ok", `The email shows approval code ${c.code} at its foot.`);
    else if (c.state === "inactive") add("approval_code", "Approval code", "fail", `Approval code ${c.code} is ${c.status}: the email needs a new approval.`);
    else add("approval_code", "Approval code", "warn", "No MLR approval code was issued for this version, so the email will not show one.");
  }
  if (!crm || !isCrmOAuthReady(crm, "email_template")) {
    add("crm_config", "Salesforce connection", "fail", "Salesforce is not configured or not enabled for this tenant (ask the platform admin).");
  } else {
    const url = getCrmEndpoint(crm, "email_template");
    if (!url) add("crm_config", "Salesforce connection", "fail", "The Salesforce email-template URL is not set (ask the platform admin).");
    else if (!isHttpsUrl(url)) add("crm_config", "Salesforce connection", "fail", "The Salesforce email-template URL must be HTTPS.");
    else add("crm_config", "Salesforce connection", "ok", "Salesforce is configured.");
  }

  // The address Salesforce, the iPad and the doctors will use: a missing, private or http one refuses the publish, unless
  // this machine is allowed to publish anyway (then every such check is a warning).
  const urlProblem = publicPublishUrlProblem(opts.baseUrl);
  const allowPrivate = opts.allowPrivateBaseUrl ?? config.crmAllowPrivatePublishUrl;

  // The source document and the allowed ones are attached only where {{attachments}} sits: without it nothing is
  // attached and no id is sent, which the designer should know before publishing.
  const attachedDocs = await loadTemplateDocuments(tdb, lc);
  const placesDocs = placedDocuments(lc, attachedDocs.numbers);
  if (attachedDocs.numbers.length > 0 && !placesDocs) {
    add(
      "documents_placed", "Attached documents", "warn",
      `The template has ${attachedDocs.numbers.length} document(s) (${attachedDocs.numbers.join(", ")}) but no Attached documents element ({{attachments}}), so the email attaches nothing and no document id is sent. Add the element if the doctor should get them.`,
    );
  }

  if (placesDocs) {
    const host = opts.baseUrl ? (() => { try { return new URL(opts.baseUrl).host; } catch { return ""; } })() : "";
    if (urlProblem) {
      add("document_links", "Document preview links", allowPrivate ? "warn" : "fail", `The documents cannot get a preview link a doctor can open. ${urlProblem} ${PUBLISH_URL_ADVICE}`);
    } else {
      add(
        "document_links", "Document preview links", "ok",
        isInlineDocumentLinksEnabled(crm)
          ? `Each document gets a permanent preview link on ${host} (${host}/v/…), written into the email body as "label: link"; Salesforce just sends the body and a doctor's click opens the CMS viewer.`
          : `Each document gets a permanent preview link on ${host} (${host}/v/…), written into the template for the iPad; a doctor's click opens the CMS viewer.`,
      );
    }
  }

  // The documents must exist in Salesforce before the template: the receiver drops ids it does not know. The CMS
  // cannot ask Salesforce, but its distribution log says what happened to each document when it was sent.
  const templateDocs = await loadTemplateDocuments(tdb, lc);
  if (templateDocs.numbers.length > 0) {
    const rows = await tdb.all<{ document_number: string; status: string; initiated_at: string; salesforce_id: string | null; error: string | null }>(
      `SELECT d.document_number, l.status, l.initiated_at, l.salesforce_id, l.error
         FROM crm_distribution_log l JOIN documents d ON d.id = l.document_id
        WHERE l.tenant_id = ? AND d.document_number IN (${templateDocs.numbers.map(() => "?").join(",")})
        ORDER BY l.initiated_at DESC, l.id DESC`,
      [tenantId, ...templateDocs.numbers],
    );
    const lines: string[] = [];
    let level: PublishCheck["status"] = "ok";
    const raise = (to: PublishCheck["status"]) => { if (to === "fail" || level === "ok") level = to; };
    for (const n of templateDocs.numbers) {
      const mine = rows.filter((r) => r.document_number === n);
      const lastSuccess = mine.find((r) => r.status === "success");
      if (!lastSuccess) {
        lines.push(`${n}: never distributed to Salesforce`);
        raise("fail");
      } else if (mine[0].status === "failed") {
        lines.push(`${n}: the latest distribution failed (${(mine[0].error ?? "no reason").slice(0, 80)}); last success ${lastSuccess.initiated_at} UTC`);
        raise("warn");
      } else if (!lastSuccess.salesforce_id) {
        lines.push(`${n}: sent ${lastSuccess.initiated_at} UTC but Salesforce returned no record id`);
        raise("warn");
      } else {
        lines.push(`${n}: sent ${lastSuccess.initiated_at} UTC (Salesforce ${lastSuccess.salesforce_id})`);
      }
    }
    add(
      "documents_in_crm",
      "Documents in Salesforce",
      level,
      `${lines.join("; ")}. Salesforce drops template documents it does not know: a missing one is not offered to reps. ` +
        "After publishing, check Salesforce's answer in the detail.",
    );
  }

  if (urlProblem) {
    add(
      "template_file",
      "Template file link",
      allowPrivate ? "warn" : "fail",
      `${urlProblem} Salesforce and the iPad could not download the template file. ${allowPrivate ? "This machine is allowed to publish anyway (CRM_ALLOW_PRIVATE_PUBLISH_URL): only against a test org." : "Publishing from here is refused."} ${PUBLISH_URL_ADVICE}`,
    );
  } else {
    try {
      const link = templateFileUrl(opts.baseUrl!, tenantId, lc.id, buildCrmTemplateFile(lc).hash);
      add("template_file", "Template file link", "ok", `The template file is hosted by the CMS at a permanent ${link.length}-character link (Salesforce allows 255).`);
    } catch (err) {
      add("template_file", "Template file link", "fail", err instanceof Error ? err.message : "The template file link is too long for Salesforce.");
    }
  }

  return { ready: checks.every((c) => c.status !== "fail"), checks, availableInMs };
}

// ---------------------------------------------------------------------------
// Correct the CRM metadata of a not-yet-approved submission
// ---------------------------------------------------------------------------

export async function updateCrmMetadata(
  tdb: TenantDb,
  opts: {
    lifecycleId: number;
    tenantId: number;
    actorId: number;
    crm: unknown;
    sourceDocumentId?: number | null;
    actorIp?: string | null;
  },
): Promise<CrmEmailTemplateLifecycle> {
  const lc = await tdb.get<CrmEmailTemplateLifecycle>(
    "SELECT * FROM crm_email_template_lifecycle WHERE id = ? AND tenant_id = ?",
    [opts.lifecycleId, opts.tenantId],
  );
  if (!lc) throw new CrmEmailTemplateServiceError("lifecycle_not_found");
  if (lc.crm_status !== "pending_approval" && lc.crm_status !== "in_mlr_review" && lc.crm_status !== "returned_to_creator") {
    throw new CrmEmailTemplateServiceError(
      "not_approved",
      `CRM details can only be edited while pending approval, in MLR review or returned to the creator (status is '${lc.crm_status}').`,
    );
  }
  const meta = validateCrmMetadata(opts.crm, { mlrFromApproval: opts.sourceDocumentId == null });
  await assertThemeAllowed(opts.tenantId, meta.theme);
  assertFieldsUsed(meta.fields, [lc.subject_snapshot, lc.body_html_snapshot]);
  assertAttachmentsPlaced(meta.allowedContentCmsDocumentIds, [lc.subject_snapshot, lc.body_html_snapshot]);
  try {
    await tdb.run(
      `UPDATE crm_email_template_lifecycle
       SET cms_document_id = ?, template_name = ?, brand = ?, language = ?,
           product_sku_code = ?, mlr_reference = ?, allowed_content_ids = ?,
           source_document_id = ?, content_type = ?, fields_json = ?, attachment_labels = ?, theme_id = ?, footer_text = ?,
           product_id = ?, product_name = ?, product_code = ?,
           updated_at = to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
       WHERE id = ? AND crm_status IN ('pending_approval', 'in_mlr_review', 'returned_to_creator')`,
      [
        meta.cmsDocumentId,
        meta.templateName,
        meta.brand,
        meta.language,
        meta.productSkuCode,
        meta.mlrReference,
        JSON.stringify(meta.allowedContentCmsDocumentIds),
        opts.sourceDocumentId ?? null,
        meta.contentType,
        meta.fields.length > 0 ? JSON.stringify(meta.fields) : null,
        Object.keys(meta.attachmentLabels).length > 0 ? JSON.stringify(meta.attachmentLabels) : null,
        meta.theme,
        meta.footer || null,
        meta.productId,
        meta.productName,
        meta.productCode,
        opts.lifecycleId,
      ],
    );
  } catch (err) {
    if ((err as any)?.code === "23505") {
      throw new CrmEmailTemplateServiceError(
        "invalid_crm_metadata",
        "CMS document ID is already used by another CRM template.",
        { fields: { cmsDocumentId: "This CMS document ID is already used by another CRM template." } },
      );
    }
    throw err;
  }
  await writeAudit(rawDb, {
    actorId: opts.actorId,
    actorType: "user",
    action: "crm_email_template.metadata_updated",
    targetType: "crm_email_template_lifecycle",
    targetId: opts.lifecycleId,
    after: { ...meta },
    ipAddress: opts.actorIp ?? null,
    module: "crm_email_templates",
    tenantId: opts.tenantId,
  });
  // Migration 169: the theme, footer or details changed — the frozen HTML must say so before anyone signs it.
  await tdb.run("UPDATE crm_email_template_lifecycle SET consent_check = ? WHERE id = ?", [meta.consentCheck, opts.lifecycleId]);
  await snapshotMarketAndSender(tdb, opts.lifecycleId);
  await refreshFrozenRender(tdb, opts.lifecycleId);
  // While a workflow review is open the route refuses this edit (assertNoOpenWorkflow); a sent-back
  // template is corrected here and resubmitted, which starts the workflow again.
  return (await tdb.get<CrmEmailTemplateLifecycle>(
    "SELECT * FROM crm_email_template_lifecycle WHERE id = ?",
    [opts.lifecycleId],
  ))!;
}

// ---------------------------------------------------------------------------
// Approve or reject a lifecycle entry
// ---------------------------------------------------------------------------

/**
 * Validate and normalise an approval validity window (UTC). Date-only values
 * become start / end of day UTC. `until` must be in the future and after `from`.
 * Throws `invalid_date`.
 */
export function resolveValidityWindow(
  validFrom?: string | null,
  validUntil?: string | null,
): { from: string | null; until: string | null } {
  let from: string | null = null;
  let fromMs: number | null = null;
  if (validFrom) {
    const normalised = normaliseUtcBoundary(validFrom, "from");
    const parsed = parseUtcMs(normalised);
    if (!normalised || isNaN(parsed)) {
      throw new CrmEmailTemplateServiceError("invalid_date", "validFrom must be a valid date.");
    }
    from = normalised;
    fromMs = parsed;
  }
  let until: string | null = null;
  let untilMs: number | null = null;
  if (validUntil) {
    const normalised = normaliseUtcBoundary(validUntil, "until");
    const parsed = parseUtcMs(normalised);
    if (!normalised || isNaN(parsed)) {
      throw new CrmEmailTemplateServiceError("invalid_date", "validUntil must be a valid date.");
    }
    if (parsed <= Date.now()) {
      throw new CrmEmailTemplateServiceError("invalid_date", "validUntil must be in the future.");
    }
    until = normalised;
    untilMs = parsed;
  }
  if (fromMs !== null && untilMs !== null && untilMs <= fromMs) {
    throw new CrmEmailTemplateServiceError("invalid_date", "validUntil must be after validFrom.");
  }
  return { from, until };
}

/** "5 h 12 min" / "3 d 4 h" — how long until `ms` (UTC epoch ms), for error messages. */
export function describeTimeUntil(ms: number, nowMs: number = Date.now()): string {
  const mins = Math.max(1, Math.round((ms - nowMs) / 60_000));
  if (mins < 60) return `${mins} min`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} h ${mins % 60} min`;
  return `${Math.floor(hours / 24)} d ${hours % 24} h`;
}

/** Does this tenant require a template's reviewer to be someone other than its submitter? (On unless the platform admin turned it off.) */
export async function isSeparationOfDutiesEnforced(tdb: TenantDb): Promise<boolean> {
  const settings = await tdb
    .get<{ crm_enforce_separation_of_duties?: number }>("SELECT crm_enforce_separation_of_duties FROM tenant_settings")
    .catch(() => null);
  return settings?.crm_enforce_separation_of_duties !== 0;
}

/**
 * Separation of duties: the submitter cannot also approve or reject their own template. It applies to
 * everyone, tenant admins included; a tenant that wants single-person approval has the platform admin
 * switch `crm_enforce_separation_of_duties` off.
 */
async function assertSeparationOfDuties(
  tdb: TenantDb,
  lc: CrmEmailTemplateLifecycle,
  opts: { actorId: number; actorIp: string | null; tenantId: number; action: "approve" | "reject" },
): Promise<void> {
  if (lc.submitted_by === null || lc.submitted_by !== opts.actorId || !(await isSeparationOfDutiesEnforced(tdb))) return;
  await writeAudit(rawDb, {
    actorId: opts.actorId,
    actorType: "user",
    action: "crm_email_template.self_approval_blocked",
    targetType: "crm_email_template_lifecycle",
    targetId: lc.id,
    after: { submitted_by: lc.submitted_by, action: opts.action },
    ipAddress: opts.actorIp,
    module: "crm_email_templates",
    tenantId: opts.tenantId,
  });
  throw new CrmEmailTemplateServiceError(
    "self_approval_not_allowed",
    `The user who submitted this template cannot also ${opts.action} it.`,
  );
}

/**
 * The service-level approval of a submission. NOT reachable from any route: since migration 182 an email
 * template is approved only by its review document's workflow (approveLifecycleFromDocument, called from the
 * document transition). Kept for service-level tests and maintenance scripts; same checks.
 */
export async function approveTemplateLifecycle(
  tdb: TenantDb,
  opts: {
    lifecycleId: number;
    tenantId: number;
    approverId: number;
    notes?: string | null;
    validFrom?: string | null;
    validUntil?: string | null;
    actorIp?: string | null;
  },
): Promise<CrmEmailTemplateLifecycle> {
  const lc = await tdb.get<CrmEmailTemplateLifecycle>(
    "SELECT * FROM crm_email_template_lifecycle WHERE id = ? AND tenant_id = ?",
    [opts.lifecycleId, opts.tenantId],
  );
  if (!lc) throw new CrmEmailTemplateServiceError("lifecycle_not_found");
  if (lc.crm_status !== "pending_approval" && lc.crm_status !== "in_mlr_review") {
    throw new CrmEmailTemplateServiceError(
      "not_approved",
      `Cannot approve — current status is '${lc.crm_status}'.`,
    );
  }

  // The approved snapshot is frozen with its CRM metadata: refuse to approve a
  // submission that cannot be published (e.g. one made before these fields existed).
  assertPromotional(lc.content_type);
  const missingMeta = missingCrmMetadataFields(lc);
  if (missingMeta.length > 0) {
    throw new CrmEmailTemplateServiceError(
      "publish_metadata_missing",
      `Cannot approve — CRM metadata missing: ${missingMeta.join(", ")}. Reject and resubmit with the CRM details.`,
      { missingFields: missingMeta },
    );
  }

  const badTokens = unsupportedSnapshotTokens(lc);
  if (badTokens.length > 0) {
    throw new CrmEmailTemplateServiceError(
      "unsupported_tokens",
      `${unsupportedTokensMessage(badTokens)} Reject this template and resubmit it with the right names.`,
      { tokens: badTokens },
    );
  }
  await assertSeparationOfDuties(tdb, lc, { actorId: opts.approverId, actorIp: opts.actorIp ?? null, tenantId: opts.tenantId, action: "approve" });
  // Migration 169: a withdrawn or expired document must not ride into an approval.
  await assertTemplateDocumentsEligible(tdb, lc, "approve");

  // The window set at submit travels through the review; an approver passing dates replaces it.
  const { from: storedValidFrom, until: requestedValidUntil } = opts.validFrom === undefined && opts.validUntil === undefined
    ? { from: lc.valid_from, until: lc.valid_until }
    : resolveValidityWindow(opts.validFrom, opts.validUntil);
  // P1-12: never valid longer than a document it links or a required content it carries.
  const storedValidUntil = await capAtLinkedExpiry(tdb, lc, requestedValidUntil);

  const now = new Date().toISOString().replace("T", " ").slice(0, 19);
  const approvedVersions = await currentDocumentVersions(tdb, lc);

  const approvedRow = await tdb.get<{ id: number }>(
    `UPDATE crm_email_template_lifecycle
     SET crm_status = 'approved', approved_by = ?, approved_at = ?,
         approval_notes = ?, valid_from = ?, valid_until = ?,
         approved_render_hash = render_hash, approved_document_versions = ?,
         approved_binding_hash = ?, approved_valid_from = ?, approved_valid_until = ?,
         updated_at = ?
     WHERE id = ? AND tenant_id = ? AND crm_status IN ('pending_approval', 'in_mlr_review')
     RETURNING id`,
    [
      opts.approverId,
      now,
      opts.notes ?? null,
      storedValidFrom,
      storedValidUntil,
      JSON.stringify(approvedVersions),
      computeBindingHash(lc, { validFrom: storedValidFrom, validUntil: storedValidUntil, documentVersions: approvedVersions }),
      storedValidFrom,
      storedValidUntil,
      now,
      opts.lifecycleId,
      opts.tenantId,
    ],
  );
  if (!approvedRow) {
    throw new CrmEmailTemplateServiceError(
      "not_approved",
      "The submission changed state while it was being approved; reload and try again.",
    );
  }

  await writeAudit(rawDb, {
    actorId: opts.approverId,
    actorType: "user",
    action: "crm_email_template.approved",
    targetType: "crm_email_template_lifecycle",
    targetId: opts.lifecycleId,
    after: { status: "approved", notes: opts.notes },
    ipAddress: opts.actorIp ?? null,
    module: "crm_email_templates",
    tenantId: opts.tenantId,
  });

  const updated = await tdb.get<CrmEmailTemplateLifecycle>(
    "SELECT * FROM crm_email_template_lifecycle WHERE id = ?",
    [opts.lifecycleId],
  );
  return updated!;
}

// ---------------------------------------------------------------------------
// Migration 182: approval by the review document's MLR workflow
// ---------------------------------------------------------------------------

/**
 * Called from performTransitionTx (through services/crmEmailDocument.ts) when the review document enters its
 * approval stage — the stage that issues the approval code under an e-signature. The document-MLR checks
 * (CRM details complete, tokens supported, linked documents still eligible, distinct M/L/R deciders) run here
 * INSIDE the document transition: a failure throws and the document does not move.
 *
 * `approved_render_hash` binds the approval to the frozen email, as before. The validity the creator set at
 * submit is kept, but never runs past the document's own expiry (the approval code's expiry date).
 */
export async function approveLifecycleFromDocument(
  t: TenantDb,
  tx: Db,
  opts: {
    lifecycle: CrmEmailTemplateLifecycle;
    tenantId: number;
    approverId: number;
    notes: string | null;
    documentExpiresAt: string | null;
  },
): Promise<void> {
  let lc = opts.lifecycle;
  assertPromotional(lc.content_type);
  // An email without a document: its MLR reference is the approval code its own review document was just issued
  // (performTransitionTx issues the code before it calls the CRM sync, in this same transaction).
  if (mlrComesFromApproval(lc) && !lc.mlr_reference && lc.document_id) {
    const code = await t.get<{ code: string }>(
      `SELECT code FROM approval_codes WHERE document_id = ? AND status = 'active'
        ORDER BY issued_at DESC, id DESC LIMIT 1`,
      [lc.document_id],
    );
    if (code?.code) {
      await t.run("UPDATE crm_email_template_lifecycle SET mlr_reference = ? WHERE id = ?", [code.code, lc.id]);
      lc = { ...lc, mlr_reference: code.code };
    }
  }
  const missingMeta = missingCrmMetadataFields({ ...lc, crm_status: "approved" });
  if (missingMeta.length > 0) {
    throw new CrmEmailTemplateServiceError(
      "publish_metadata_missing",
      `The email template cannot be approved: CRM details missing (${missingMeta.join(", ")}). Send it back to its creator.`,
      { missingFields: missingMeta },
    );
  }
  const badTokens = unsupportedSnapshotTokens(lc);
  if (badTokens.length > 0) {
    throw new CrmEmailTemplateServiceError(
      "unsupported_tokens",
      `${unsupportedTokensMessage(badTokens)} Send the email template back to its creator.`,
      { tokens: badTokens },
    );
  }
  await assertTemplateDocumentsEligible(t, lc, "approve");

  // The email may not stay valid longer than the approval it rests on, nor than any document it links or any
  // required content it carries (P1-12). The review document always has an expiry by now, so every approved email
  // has one.
  let validUntil = lc.valid_until;
  if (opts.documentExpiresAt) {
    const docExpiry = opts.documentExpiresAt.replace("T", " ").slice(0, 19);
    if (!validUntil || parseUtcMs(validUntil) > parseUtcMs(docExpiry)) validUntil = docExpiry;
  }
  validUntil = await capAtLinkedExpiry(t, lc, validUntil);
  const now = new Date().toISOString().replace("T", " ").slice(0, 19);
  const approvedVersions = await currentDocumentVersions(t, lc);
  const approved = await t.get<{ id: number }>(
    `UPDATE crm_email_template_lifecycle
        SET crm_status = 'approved', approved_by = ?, approved_at = ?, approval_notes = ?,
            valid_until = ?, approved_render_hash = render_hash, approved_document_versions = ?,
            approved_binding_hash = ?, approved_valid_from = ?, approved_valid_until = ?, updated_at = ?
      WHERE id = ? AND crm_status IN ('in_mlr_review', 'pending_approval')
      RETURNING id`,
    [
      opts.approverId, now, opts.notes, validUntil, JSON.stringify(approvedVersions),
      computeBindingHash(lc, { validFrom: lc.valid_from, validUntil, documentVersions: approvedVersions }),
      lc.valid_from, validUntil, now, lc.id,
    ],
  );
  if (!approved) {
    throw new CrmEmailTemplateServiceError("not_approved", "The email template changed state during the approval; reload and try again.");
  }
  await writeAudit(tx, {
    actorId: opts.approverId,
    actorType: "user",
    action: "crm_email_template.approved",
    targetType: "crm_email_template_lifecycle",
    targetId: lc.id,
    after: { status: "approved", reviewDocumentId: lc.document_id, validUntil, renderHash: lc.render_hash },
    module: "crm_email_templates",
    tenantId: opts.tenantId,
  });
  // Version management: an earlier version approved but never published steps aside now that this one is approved
  // (until now it stayed approved, so a rejected change never cost the approved email). A published earlier version
  // stays live in the CRM until this one is published (publishApprovedTemplateToCrm supersedes it then).
  const replaced = await t.all<{ id: number; version: number }>(
    `UPDATE crm_email_template_lifecycle
        SET crm_status = 'superseded', updated_at = ?
      WHERE email_template_key = ? AND id <> ? AND crm_status = 'approved'
      RETURNING id, version`,
    [now, lc.email_template_key, lc.id],
  );
  for (const r of replaced) {
    await writeAudit(tx, {
      actorId: opts.approverId,
      actorType: "user",
      action: "crm_email_template.superseded",
      targetType: "crm_email_template_lifecycle",
      targetId: r.id,
      before: { status: "approved", version: r.version },
      after: { status: "superseded", supersededByLifecycleId: lc.id, supersededByVersion: lc.version },
      reason: `Version ${lc.version} was approved`,
      module: "crm_email_templates",
      tenantId: opts.tenantId,
    });
  }
}

/**
 * What the MLR reviewers see and annotate: the email as the doctor gets it, with a sample where each rep field
 * (picklist, text) sits. A design row shows its FROZEN artefact (migration 170) — exactly what publish will
 * send — with stand-in links on the document buttons. Stored once, at submit, as the review document's asset.
 */
export async function buildReviewHtml(tdb: TenantDb, lc: CrmEmailTemplateLifecycle, baseUrl: string | null): Promise<string> {
  return wrapForReview(await buildEmailReviewBody(tdb, lc, baseUrl), lc);
}

const escapeReviewText = (v: string): string =>
  v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * The review copy is a complete document the MLR reviewers judge as a whole: a review header with what the doctor
 * sees before opening the email (subject, preheader) and which submission this is, then the email. A full HTML email
 * (theme or design engine) keeps its own document and gets the header after <body>; a plain template's body
 * fragment is set in a 600px email frame.
 */
export function wrapForReview(
  emailHtml: string,
  lc: Pick<CrmEmailTemplateLifecycle, "subject_snapshot" | "preheader_snapshot" | "template_name" | "email_template_key" | "version" | "cms_document_id">
    & Partial<Pick<CrmEmailTemplateLifecycle, "allowed_countries" | "language_code" | "language" | "sender_json" | "content_type" | "consent_check">>,
): string {
  const row = (label: string, value: string | null | undefined) =>
    value ? `<tr><td style="padding:2px 12px 2px 0;color:#64748b;white-space:nowrap;vertical-align:top">${label}</td><td style="padding:2px 0;color:#0f172a">${escapeReviewText(value)}</td></tr>` : "";
  const header =
    `<div data-review-header="1" style="font:13px/1.45 -apple-system,Segoe UI,Roboto,Arial,sans-serif;background:#f1f5f9;border-bottom:1px solid #cbd5e1;padding:12px 16px;margin:0 0 16px">` +
    `<div style="font-weight:600;color:#334155;margin-bottom:6px">Approved Email — MLR review copy</div>` +
    `<table role="presentation" style="border-collapse:collapse">` +
    row("Subject", lc.subject_snapshot) +
    row("Preheader", lc.preheader_snapshot) +
    row("Template", `${lc.template_name || lc.email_template_key} · version ${lc.version}`) +
    row("CRM document ID", lc.cms_document_id) +
    // P1-4 / P1-11: the reviewers approve the market and the sender too.
    row("Countries", parseAllowedCountries(lc.allowed_countries).join(", ") || "No restriction (the source document names no country)") +
    row("Language", lc.language_code ?? lc.language ?? null) +
    row("Sender", describeSender(parseSender(lc.sender_json))) +
    row("Content", lc.content_type === "non_promotional"
      ? `Non-promotional · consent ${lc.consent_check === "not_required" ? "not required (an opt-out still blocks it)" : "required"}`
      : "Promotional · consent required") +
    `</table></div>`;
  const bodyOpen = /<body\b[^>]*>/i.exec(emailHtml);
  if (bodyOpen) {
    const at = bodyOpen.index + bodyOpen[0].length;
    return emailHtml.slice(0, at) + header + emailHtml.slice(at);
  }
  return (
    `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>${escapeReviewText(lc.subject_snapshot)}</title></head>` +
    `<body style="margin:0;background:#ffffff">${header}` +
    `<div style="max-width:600px;margin:0 auto;padding:0 16px 24px;font:15px/1.55 Arial,Helvetica,sans-serif;color:#1f2937">${emailHtml}</div>` +
    `</body></html>`
  );
}

/** The email as the doctor gets it (samples in the rep fields), without the review header. */
export async function buildEmailReviewBody(tdb: TenantDb, lc: CrmEmailTemplateLifecycle, baseUrl: string | null): Promise<string> {
  const origin = baseUrl || FROZEN_RENDER_ORIGIN;
  const theme = getTheme(lc.theme_id);
  const docs = await loadTemplateDocuments(tdb, lc);
  const labels = docs.numbers.map((n) => docs.titles[n] ?? n);
  const samples = fieldSampleValues(parseTemplateFields(lc.fields_json));
  const palette = lc.render_engine === "design" ? buttonPaletteOf(lc) : null;
  return lc.render_engine === "design" && lc.render_frozen && palette
    ? fillSampleTokens(
        materializeFrozenRender(lc.render_frozen, {
          palette, baseUrl: origin,
          links: labels.map((label) => ({ label, url: "#" })), inline: labels.length > 0,
        }),
        samples, false,
      )
    : theme
      ? renderThemedEmail({
          theme, subject: lc.subject_snapshot, headline: lc.headline_snapshot, preheader: lc.preheader_snapshot, bodyHtml: lc.body_html_snapshot,
          brand: lc.brand, assetBaseUrl: origin, footerLines: footerLinesOf(lc.footer_text),
          documents: labels.length > 0 ? labels.map((label) => ({ label, url: "#" })) : null, sample: true, sampleValues: samples,
        })
      : fillSampleTokens(renderPlainPreviewHtml(lc.body_html_snapshot, labels), samples);
}

// ---------------------------------------------------------------------------
// Publish approved template to Salesforce CRM
// Fix 8: Salesforce call FIRST. Only after a 2xx, in ONE transaction, supersede
//        the previously published row and then mark the new row published.
//        Old row is superseded first (because of the partial unique index on
//        published), then new row is marked published. Never supersede before
//        the Salesforce call.
// ---------------------------------------------------------------------------

function toIsoDate(raw: string | null | undefined): string {
  if (!raw) return "";
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(raw).trim());
  return match ? match[1] : "";
}

/**
 * Convert approved HTML into the plain-text body the iPad / Salesforce
 * renders: block elements become paragraph breaks, `<br>` a newline, list items
 * a "- " bullet. `{{Merge Tokens}}` are preserved verbatim.
 */
export function htmlToBodyText(html: string): string {
  return (html || "")
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h[1-6]|tr|blockquote|ul|ol)>/gi, "\n\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<\/li>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, "&")
    .replace(/[ \t]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function computeContentHash(content: string): string {
  return crypto.createHash("sha256").update(content || "", "utf8").digest("hex");
}

/**
 * P0-5: the one hash an approval stands for. It covers the frozen email (or, for a plain template that has no
 * frozen render, its stored body), the subject and header lines, the footer, the product, the validity window the
 * approver accepted and the document versions they approved with. Recomputed before publish and Re-send; any
 * difference means what would go out is not what was approved.
 */
export function computeBindingHash(
  lc: Pick<CrmEmailTemplateLifecycle, "render_hash" | "body_html_snapshot" | "body_text_frozen" | "subject_snapshot" | "preheader_snapshot" | "headline_snapshot" | "footer_text" | "product_id" | "cms_document_id" | "version">
    & { allowed_countries?: string | null; language_code?: string | null; sender_json?: string | null; consent_check?: string | null; content_type?: string | null; crm_kind?: string | null; fragment_slot_json?: string | null },
  approved: { validFrom: string | null; validUntil: string | null; documentVersions: Record<string, number> },
): string {
  const content = lc.render_hash ?? computeContentHash(`${lc.body_html_snapshot ?? ""}\u0000${lc.body_text_frozen ?? ""}`);
  const documents = Object.keys(approved.documentVersions).sort().map((k) => [k, Number(approved.documentVersions[k])]);
  return computeContentHash(JSON.stringify({
    v: 1,
    template: lc.cms_document_id ?? null,
    version: lc.version,
    content,
    subject: lc.subject_snapshot ?? "",
    preheader: lc.preheader_snapshot ?? "",
    headline: lc.headline_snapshot ?? "",
    footer: lc.footer_text ?? "",
    product: lc.product_id ?? null,
    validFrom: approved.validFrom ?? null,
    validUntil: approved.validUntil ?? null,
    documents,
    // P1-4 / P1-11 (migration 189): only when present, so approvals given before it keep their hash.
    ...(lc.allowed_countries ? { countries: parseAllowedCountries(lc.allowed_countries) } : {}),
    ...(lc.language_code ? { languageCode: lc.language_code } : {}),
    ...(lc.sender_json ? { sender: parseSender(lc.sender_json) } : {}),
    // G3 (migration 190): only when it differs from the default, so earlier approvals keep their hash.
    ...(lc.consent_check === "not_required" ? { consentCheck: "not_required" } : {}),
    ...(lc.content_type === "non_promotional" ? { contentType: "non_promotional" } : {}),
    // G1 (migration 193): the kind and the template's slot settings, only when present (earlier approvals keep their hash).
    ...(lc.crm_kind === "fragment" ? { kind: "fragment" } : {}),
    ...(lc.fragment_slot_json ? { fragmentSlot: JSON.parse(fragmentSlotJson(parseFragmentSlot(lc.fragment_slot_json) ?? DEFAULT_FRAGMENT_SLOT)) } : {}),
  }));
}

function parseDocumentVersions(raw: string | null | undefined): Record<string, number> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, number>) : {};
  } catch {
    return {};
  }
}

/**
 * Before publish and Re-send: the template is still exactly what was approved (P0-5), and its validity has not been
 * widened beyond what the approver accepted. Rows approved before migration 185 carry no binding hash and keep the
 * older render-hash check only.
 */
export function assertApprovalBinding(lc: CrmEmailTemplateLifecycle): void {
  const row = lc as CrmEmailTemplateLifecycle & { approved_binding_hash?: string | null; approved_valid_from?: string | null; approved_valid_until?: string | null };
  if (!row.approved_binding_hash) return;
  const recomputed = computeBindingHash(lc, {
    validFrom: row.approved_valid_from ?? null,
    validUntil: row.approved_valid_until ?? null,
    documentVersions: parseDocumentVersions(lc.approved_document_versions),
  });
  if (recomputed !== row.approved_binding_hash) {
    throw new CrmEmailTemplateServiceError(
      "render_changed",
      "The email changed after it was approved (content, subject, footer, product, validity or linked documents). Reopen the template and approve it again.",
    );
  }
  if (validityWidened(row.approved_valid_from ?? null, row.approved_valid_until ?? null, lc.valid_from, lc.valid_until)) {
    throw new CrmEmailTemplateServiceError(
      "validity_extended",
      "The validity is wider than the approval covered. Shorten it, or reopen the template for a new review to extend it.",
    );
  }
}

/**
 * P0-6: the content checks the publish checklist showed but publish never enforced. The product's required content
 * must be there, and a branded email must have its mandatory block and nothing that mail apps block.
 */
async function assertSendableContent(tdb: TenantDb, lc: CrmEmailTemplateLifecycle, action: "publish" | "re-send"): Promise<void> {
  await assertRequiredContent(tdb, lc, action);
  if (lc.theme_id && lc.render_frozen) {
    const blocking = themedEmailIssues(lc.body_html_snapshot, lc.render_frozen).filter((i) => i.key === "mandatory" || i.key === "unsafe");
    if (blocking.length > 0) {
      throw new CrmEmailTemplateServiceError(
        "mandatory_content_missing",
        `Cannot ${action}: ${blocking.map((i) => i.message).join(" ")}`,
        { issues: blocking },
      );
    }
  }
}

/**
 * R6: the MLR approval code an email shows. It is the code the review document's workflow issued for exactly the
 * version that was approved (migration 182), read at publish and Re-send, never typed:
 *   - active   → carried in the hashed template file and the payload; Salesforce prints it at the foot of the email;
 *   - inactive → the approval was revoked, expired or superseded: the email may not go out (publish refused);
 *   - none     → no code was ever issued for that version (rows from before the review document, or a maintenance
 *                approval): the email goes out without one, and the publish checklist warns.
 */
export type ApprovalCodeState = { state: "active"; code: string } | { state: "inactive"; code: string; status: string } | { state: "none" };

export async function approvalCodeFor(tdb: TenantDb, lc: Pick<CrmEmailTemplateLifecycle, "document_id" | "document_version_id">): Promise<ApprovalCodeState> {
  if (!lc.document_id) return { state: "none" };
  // The code of exactly the approved version; a row from before versions were tracked matches the document.
  const rows = lc.document_version_id
    ? await tdb.all<{ code: string; status: string }>(
        `SELECT code, status FROM approval_codes WHERE document_id = ? AND document_version_id = ?
          ORDER BY (status = 'active') DESC, id DESC LIMIT 1`,
        [lc.document_id, lc.document_version_id],
      )
    : await tdb.all<{ code: string; status: string }>(
        `SELECT code, status FROM approval_codes WHERE document_id = ?
          ORDER BY (status = 'active') DESC, id DESC LIMIT 1`,
        [lc.document_id],
      );
  const row = rows[0];
  if (!row) return { state: "none" };
  return row.status === "active" ? { state: "active", code: row.code } : { state: "inactive", code: row.code, status: row.status };
}

/** R6: the code to put in the file, or a refusal when the approval behind the email is no longer active. */
async function assertApprovalCode(tdb: TenantDb, lc: CrmEmailTemplateLifecycle, action: "publish" | "re-send"): Promise<string | null> {
  const c = await approvalCodeFor(tdb, lc);
  if (c.state === "inactive") {
    throw new CrmEmailTemplateServiceError(
      "approval_code_inactive",
      `Cannot ${action}: the MLR approval code ${c.code} of this email is ${c.status}. The email needs a new approval.`,
    );
  }
  return c.state === "active" ? c.code : null;
}

/** True when [from, until] reaches outside the approved window (an earlier start, a later or open end). */
export function validityWidened(approvedFrom: string | null, approvedUntil: string | null, from: string | null, until: string | null): boolean {
  if (approvedUntil && (!until || parseUtcMs(until) > parseUtcMs(approvedUntil))) return true;
  if (approvedFrom && (!from || parseUtcMs(from) < parseUtcMs(approvedFrom))) return true;
  return false;
}

// ---------------------------------------------------------------------------
// CRM payload metadata (Salesforce /cms/v1/email-template contract)
// ---------------------------------------------------------------------------

export const CRM_LANGUAGES = ["English", "Hindi", "Other"] as const;
export type CrmLanguage = (typeof CRM_LANGUAGES)[number];

export interface CrmTemplateMetadata {
  cmsDocumentId: string;
  templateName: string;
  brand: string;
  language: CrmLanguage;
  contentType: CrmContentType;
  productSkuCode: string;
  /** The product row of the source document and its name and code (null for a template from before products). */
  productId: number | null;
  productName: string | null;
  productCode: string | null;
  mlrReference: string;
  allowedContentCmsDocumentIds: string[];
  /** The link text of each document, by document number; a document without one is named by its title. */
  attachmentLabels: Record<string, string>;
  /** The brand theme id, or null for the plain email. */
  theme: string | null;
  /** The designer's footer lines (newline separated); empty = the standard address. */
  footer: string;
  fields: CrmTemplateField[];
  /** G3 (migration 190): "not_required" only for non-promotional templates. */
  consentCheck: "required" | "not_required";
  /** G1 (migration 193): the slot settings as sent; validated against the body at submit (assertKindRules). */
  fragmentSlot?: unknown;
}

export const MAX_ATTACHMENT_LABEL_LENGTH = 80;

/** The labels stored with a template, or none when the column is empty or malformed. */
export function parseAttachmentLabels(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).filter(([k, l]) => CMS_DOC_ID_RE.test(k) && typeof l === "string" && l.trim() !== ""),
    ) as Record<string, string>;
  } catch {
    return {};
  }
}

/**
 * Check the labels a designer typed: plain text, at most 80 characters, one per document number. A blank label
 * is dropped (the document's title is used). Returns an error message instead of throwing.
 */
export function validateAttachmentLabels(raw: unknown): { labels: Record<string, string>; error?: string } {
  if (raw === undefined || raw === null) return { labels: {} };
  if (typeof raw !== "object" || Array.isArray(raw)) return { labels: {}, error: "Labels must be a list of document labels." };
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_ALLOWED_CONTENT_IDS + 1) return { labels: {}, error: "Too many labels." };
  const labels: Record<string, string> = {};
  for (const [number, value] of entries) {
    if (!CMS_DOC_ID_RE.test(number)) return { labels: {}, error: `Not a document ID: ${number}.` };
    if (typeof value !== "string") return { labels: {}, error: `The label of ${number} must be text.` };
    const label = value.replace(/\s+/g, " ").trim();
    if (!label) continue;
    if (label.length > MAX_ATTACHMENT_LABEL_LENGTH) return { labels: {}, error: `The label of ${number} must be at most ${MAX_ATTACHMENT_LABEL_LENGTH} characters.` };
    if (/[<>{}\u0000-\u001f\u007f]/.test(label)) return { labels: {}, error: `The label of ${number} cannot contain < > { } or control characters.` };
    labels[number] = label;
  }
  return { labels };
}

/**
 * A field the rep fills in on the iPad (Veeva "input field" / "picklist").
 * The template text stays locked; the rep only supplies these values, in the
 * `{{key}}` positions of the subject / body. Values are plain text.
 */
export type CrmTemplateField =
  | { key: string; type: "text"; label: string; required: boolean; defaultValue: string; maxLength: number }
  | {
      key: string;
      type: "picklist";
      label: string;
      required: boolean;
      defaultValue: string;
      options: { value: string; label: string }[];
      /**
       * What the email shows for the chosen option: its value (the default, and what Salesforce writes today) or its
       * label (what the rep reads on the iPad). Only "label" is stored; a field without it shows the value.
       */
      emit?: "value" | "label";
    };

export const MAX_TEMPLATE_FIELDS = 20;
export const MAX_PICKLIST_OPTIONS = 50;
export const MAX_TEXT_FIELD_LENGTH = 2000;
const FIELD_KEY_RE = /^[a-z][a-zA-Z0-9_]{0,39}$/;
/** Placeholder where the CMS view links of the attached documents go. */
export const ATTACHMENTS_TOKEN = "attachments";
/** Tokens Salesforce / the iPad fill themselves; a rep-fillable field may not reuse them. */
const RESERVED_FIELD_KEYS = new Set([ATTACHMENTS_TOKEN, "recipient_name", "hcp", "rep", "territory"]);

export const CRM_CONTENT_TYPES = ["promotional", "non_promotional"] as const;
export type CrmContentType = (typeof CRM_CONTENT_TYPES)[number];

/** Salesforce's Approved Email only stores promotional content; nothing else may be sent to it. */
export const CRM_NON_PROMOTIONAL_MESSAGE =
  "Non-promotional content cannot be sent to the CRM: Salesforce only accepts promotional material.";

/** G3: promotional and non-promotional are both supported; anything else is refused. */
function assertPromotional(contentType: string | null | undefined): void {
  if (contentType && contentType !== "promotional" && contentType !== "non_promotional") {
    throw new CrmEmailTemplateServiceError("non_promotional_not_supported", CRM_NON_PROMOTIONAL_MESSAGE);
  }
}

const CMS_DOC_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
const MAX_ALLOWED_CONTENT_IDS = 50;

function parseIdList(raw: unknown): string[] {
  const parts = Array.isArray(raw)
    ? raw.map((v) => String(v ?? ""))
    : typeof raw === "string"
      ? raw.split(/[\s,;]+/)
      : [];
  return [...new Set(parts.map((p) => p.trim()).filter(Boolean))];
}

/**
 * Validate the CRM metadata supplied when a template is submitted. Throws
 * `invalid_crm_metadata` with `details.fields` ({ field: message }) so the UI
 * can show per-field errors.
 */
export function validateCrmMetadata(
  input: unknown,
  opts: {
    /**
     * An email without a document has no MLR reference at submit: it takes its own review document's approval
     * code when MLR approves it (approveLifecycleFromDocument). Publishing still requires one.
     */
    mlrFromApproval?: boolean;
  } = {},
): CrmTemplateMetadata {
  const src = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const errors: Record<string, string> = {};
  const str = (key: string, label: string, max: number): string => {
    const v = typeof src[key] === "string" ? (src[key] as string).trim() : "";
    if (!v) errors[key] = `${label} is required.`;
    else if (v.length > max) errors[key] = `${label} must be at most ${max} characters.`;
    return v;
  };

  const cmsDocumentId = str("cmsDocumentId", "CMS document ID", 80);
  if (cmsDocumentId && !CMS_DOC_ID_RE.test(cmsDocumentId)) {
    errors.cmsDocumentId =
      "CMS document ID may contain letters, digits, '_', '-' and '.' only (e.g. Allergo_E-2026-0001).";
  }
  const templateName = str("templateName", "Template name", 255);
  const brand = str("brand", "Brand", 100);
  const productSkuCode = str("productSkuCode", "Product SKU code", 80);
  const mlrReference = opts.mlrFromApproval && !(typeof src.mlrReference === "string" && src.mlrReference.trim())
    ? ""
    : str("mlrReference", "MLR reference", 100);

  // The product: all three or none (none = a template from before products).
  let productId: number | null = null;
  let productName: string | null = null;
  let productCode: string | null = null;
  const hasProduct = src.productId != null && src.productId !== "";
  if (hasProduct) {
    const n = Number(src.productId);
    if (!Number.isInteger(n) || n <= 0) errors.productId = "Product is invalid.";
    else productId = n;
    productName = typeof src.productName === "string" ? src.productName.trim() : "";
    productCode = typeof src.productCode === "string" ? src.productCode.trim() : "";
    if (!productName) errors.productName = "Product name is required.";
    else if (productName.length > 120) errors.productName = "Product name must be at most 120 characters.";
    if (!productCode) errors.productCode = "Product code is required.";
    else if (productCode.length > 40) errors.productCode = "Product code must be at most 40 characters.";
  }

  const language = src.language as CrmLanguage;
  if (!CRM_LANGUAGES.includes(language)) {
    errors.language = `Language must be one of ${CRM_LANGUAGES.join(", ")}.`;
  }

  const contentType = src.contentType as CrmContentType;
  if (!CRM_CONTENT_TYPES.includes(contentType)) {
    errors.contentType = `Content type must be one of ${CRM_CONTENT_TYPES.join(", ")}.`;
  }
  // G3: non-promotional templates are allowed. Consent is always required for promotional email; a non-promotional
  // template may skip the opt-in (an explicit opt-out still blocks it in the CRM).
  const consentCheck = src.consentCheck === undefined || src.consentCheck === null || src.consentCheck === "" ? "required" : src.consentCheck;
  if (consentCheck !== "required" && consentCheck !== "not_required") {
    errors.consentCheck = "Consent check must be required or not_required.";
  } else if (consentCheck === "not_required" && contentType === "promotional") {
    errors.consentCheck = "Promotional email always requires the doctor's consent.";
  }

  const allowed = parseIdList(src.allowedContentCmsDocumentIds);
  if (allowed.length > MAX_ALLOWED_CONTENT_IDS) {
    errors.allowedContentCmsDocumentIds = `At most ${MAX_ALLOWED_CONTENT_IDS} attachments may be allowed.`;
  } else {
    const bad = allowed.filter((id) => !CMS_DOC_ID_RE.test(id));
    if (bad.length > 0) {
      errors.allowedContentCmsDocumentIds = `Invalid attachment document ID(s): ${bad.join(", ")}.`;
    }
  }

  const labelCheck = validateAttachmentLabels(src.attachmentLabels);
  if (labelCheck.error) errors.attachmentLabels = labelCheck.error;

  let theme: string | null = null;
  if (typeof src.theme === "string" && src.theme.trim() !== "") {
    if (isThemeId(src.theme.trim())) theme = src.theme.trim();
    else errors.theme = "Choose one of the listed brand themes, or none.";
  }

  const footerCheck = validateFooter(src.footer);
  if (footerCheck.error) errors.footer = footerCheck.error;

  let fields: CrmTemplateField[] = [];
  try {
    fields = validateTemplateFields(src.fields);
  } catch (e) {
    errors.fields = e instanceof Error ? e.message : "Invalid fields.";
  }

  if (Object.keys(errors).length > 0) {
    throw new CrmEmailTemplateServiceError(
      "invalid_crm_metadata",
      "CRM metadata is invalid.",
      { fields: errors },
    );
  }
  return {
    cmsDocumentId,
    templateName,
    brand,
    language,
    contentType,
    productSkuCode,
    productId,
    productName: productId ? productName : null,
    productCode: productId ? productCode : null,
    mlrReference,
    allowedContentCmsDocumentIds: allowed,
    attachmentLabels: labelCheck.labels,
    theme,
    footer: footerCheck.text ?? "",
    fields,
    consentCheck: consentCheck as "required" | "not_required",
    ...(src.fragmentSlot !== undefined && src.fragmentSlot !== null ? { fragmentSlot: src.fragmentSlot } : {}),
  };
}

/**
 * Why this CMS cannot publish to Salesforce from `baseUrl`: no address, a private host, or not https. Salesforce and the
 * iPad download the template file from that address and doctors open the documents on it, so a local address would put
 * links into a shared Salesforce org that nothing can reach. Null when the address is fine.
 */
export function publicPublishUrlProblem(baseUrl: string | null | undefined): string | null {
  if (!baseUrl) return "This CMS has no public address (PUBLIC_BASE_URL is not set): there would be no file link for Salesforce and the iPad and no preview link for the documents.";
  let host = baseUrl;
  try {
    host = new URL(baseUrl).host;
  } catch {
    /* the raw value is shown */
  }
  if (isPrivateHost(baseUrl)) return `The CMS address points at this computer or a private network (${host}), which Salesforce, the iPad and a doctor's mail app cannot reach.`;
  if (!isHttpsUrl(baseUrl)) return `The CMS address is not HTTPS (${host}), so Salesforce and the iPad cannot rely on it.`;
  return null;
}
const PUBLISH_URL_ADVICE = "Publish from the dev, beta or production server, or set PUBLIC_BASE_URL to the public HTTPS address of this CMS.";

/** Refuse a publish or Re-send from an address Salesforce cannot use, unless this machine is allowed to (CRM_ALLOW_PRIVATE_PUBLISH_URL). */
export function assertPublicPublishUrl(baseUrl: string | null | undefined, allowPrivate: boolean | undefined): void {
  const problem = publicPublishUrlProblem(baseUrl);
  if (problem && !(allowPrivate ?? config.crmAllowPrivatePublishUrl)) {
    throw new CrmEmailTemplateServiceError("public_url_required", `Cannot publish: ${problem} ${PUBLISH_URL_ADVICE}`);
  }
}

/** localhost, a loopback or a private-network address: Salesforce and the iPad cannot reach it. */
function isPrivateHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return (
      host === "localhost" || host.endsWith(".local") || host === "[::1]" || host === "0.0.0.0" ||
      /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    );
  } catch {
    return false;
  }
}

/** Tokens in a submitted template's subject and body that Salesforce cannot fill. */
function unsupportedSnapshotTokens(lc: Pick<CrmEmailTemplateLifecycle, "subject_snapshot" | "body_html_snapshot" | "fields_json">): string[] {
  return unsupportedTokens(
    extractTokens([lc.subject_snapshot, lc.body_html_snapshot]),
    parseTemplateFields(lc.fields_json).map((f) => f.key),
  );
}

/**
 * What is wrong with the values a rep chose for one email, compared with the fields the template was approved with
 * (pass them as they were sent: fieldsForWire). Codes, one per problem, each ending in the field key:
 * `field_unknown`, `field_value_not_allowed` (a picklist value that is not one of the approved options),
 * `field_value_too_long` (a text value over its maximum) and, when `requireAll`, `field_required_missing`.
 * Empty when all is as approved. It never rejects: the email was already sent; this tells Salesforce what to fix.
 */
export function fieldValueProblems(fields: CrmTemplateField[], values: Record<string, string>, requireAll: boolean): string[] {
  const byKey = new Map(fields.map((f) => [f.key, f]));
  const out: string[] = [];
  for (const [key, value] of Object.entries(values)) {
    const f = byKey.get(key);
    if (!f) out.push(`field_unknown:${key}`);
    else if (f.type === "picklist" && value !== "" && !f.options.some((o) => o.value === value)) out.push(`field_value_not_allowed:${key}`);
    else if (f.type === "text" && value.length > f.maxLength) out.push(`field_value_too_long:${key}`);
  }
  if (requireAll) for (const f of fields) if (f.required && !(values[f.key] ?? "").trim()) out.push(`field_required_missing:${f.key}`);
  return out;
}

/**
 * The rep fields as they travel to Salesforce and the iPad (in the template file and in the request). A field that
 * shows the option's label in the email is sent with each option's value set to its label, so a receiver that prints
 * the chosen value (as Salesforce does) prints the label without having to know about `emit`; the default follows.
 * Every other field goes out as it is, so templates without this setting keep the exact bytes (and hash) they had.
 */
export function fieldsForWire(fields: CrmTemplateField[]): CrmTemplateField[] {
  return fields.map((f) => {
    if (f.type !== "picklist" || f.emit !== "label") return f;
    const chosen = f.options.find((o) => o.value === f.defaultValue);
    return { ...f, defaultValue: chosen ? chosen.label : "", options: f.options.map((o) => ({ value: o.label, label: o.label })) };
  });
}

/**
 * What the editor's preview shows in place of each rep field: a picklist the option the author picked in the preview
 * (`choices`: field key -> option value), or else its default option, or else its first one; a text input its
 * default, or else its label in brackets. A picklist shows what the email shows for it: the option's value, or its
 * label when the field is set to show labels (see fieldsForWire). Preview only; the rep's real choice is filled in by
 * the iPad and Salesforce.
 */
export function fieldSampleValues(fields: CrmTemplateField[], choices: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of fields) {
    if (f.type === "picklist") {
      const chosen = f.options.find((o) => o.value === choices[f.key]) ?? f.options.find((o) => o.value === f.defaultValue) ?? f.options[0];
      out[f.key] = chosen ? (f.emit === "label" ? chosen.label : chosen.value) : `[${f.label}]`;
    } else {
      out[f.key] = f.defaultValue || `[${f.label}]`;
    }
  }
  return out;
}

/**
 * The editor's "rep view" of each rep field, as HTML where its {{key}} sits: a picklist is a dropdown of its options
 * (the labels the rep reads; the chosen one, or the default, selected, else a "Select..." line) and a text field a box
 * with its label as the hint, as on the iPad. Everything is escaped. `data-pick` carries the field key so the editor
 * can hear a change.
 */
export function fieldSampleHtml(fields: CrmTemplateField[], choices: Record<string, string> = {}): Record<string, string> {
  const box = "font:inherit;color:#1d1d1b;background:#eef2ff;border:1px solid #6366f1;border-radius:4px;padding:1px 4px;max-width:100%";
  const out: Record<string, string> = {};
  for (const f of fields) {
    if (f.type === "picklist") {
      const selected = f.options.find((o) => o.value === choices[f.key])?.value ?? f.options.find((o) => o.value === f.defaultValue)?.value ?? "";
      out[f.key] =
        `<select data-pick="${escapeHtmlText(f.key)}" aria-label="${escapeHtmlText(f.label)}" style="${box}">` +
        (selected === "" ? `<option value="" selected>Select\u2026</option>` : "") +
        f.options.map((o) => `<option value="${escapeHtmlText(o.value)}"${o.value === selected ? " selected" : ""}>${escapeHtmlText(o.label)}</option>`).join("") +
        `</select>`;
    } else {
      out[f.key] = `<input type="text" data-text="${escapeHtmlText(f.key)}" placeholder="${escapeHtmlText(f.label)}" maxlength="${f.maxLength}" value="${escapeHtmlText(f.defaultValue)}" style="${box};width:12em">`;
    }
  }
  return out;
}

/** Refuse a template that uses a {{token}} Salesforce would not replace (the send would fail). */
function assertTokensSupported(subject: string, bodyHtml: string, fields: CrmTemplateField[]): void {
  const bad = unsupportedTokens(extractTokens([subject, bodyHtml]), fields.map((f) => f.key));
  if (bad.length > 0) {
    throw new CrmEmailTemplateServiceError("unsupported_tokens", unsupportedTokensMessage(bad), { tokens: bad });
  }
}

/**
 * Validate the rep-fillable field definitions. Throws an Error whose message
 * names the first problem (shown under the "Fields" editor).
 */
export function validateTemplateFields(input: unknown): CrmTemplateField[] {
  if (input === undefined || input === null || input === "") return [];
  if (!Array.isArray(input)) throw new Error("Fields must be a list.");
  if (input.length > MAX_TEMPLATE_FIELDS) throw new Error(`At most ${MAX_TEMPLATE_FIELDS} fields are allowed.`);
  const seen = new Set<string>();
  const out: CrmTemplateField[] = [];
  input.forEach((raw, i) => {
    const f = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const n = `Field ${i + 1}`;
    const key = typeof f.key === "string" ? f.key.trim() : "";
    if (!FIELD_KEY_RE.test(key)) {
      throw new Error(`${n}: the key must start with a lowercase letter and use only letters, digits and "_" (max 40).`);
    }
    if (RESERVED_FIELD_KEYS.has(key)) throw new Error(`${n}: "${key}" is reserved; pick another key.`);
    if (seen.has(key)) throw new Error(`${n}: the key "${key}" is used twice.`);
    seen.add(key);
    const label = typeof f.label === "string" ? f.label.trim() : "";
    if (!label || label.length > 100) throw new Error(`${n} (${key}): a label of 1-100 characters is required.`);
    const required = f.required === true;
    const defaultValue = typeof f.defaultValue === "string" ? f.defaultValue : "";
    if (/[<>]/.test(defaultValue) || /[<>]/.test(label)) {
      throw new Error(`${n} (${key}): labels and default values are plain text; "<" and ">" are not allowed.`);
    }
    if (f.type === "text") {
      const maxLength = f.maxLength === undefined ? 200 : Number(f.maxLength);
      if (!Number.isInteger(maxLength) || maxLength < 1 || maxLength > MAX_TEXT_FIELD_LENGTH) {
        throw new Error(`${n} (${key}): the maximum length must be 1-${MAX_TEXT_FIELD_LENGTH}.`);
      }
      if (defaultValue.length > maxLength) throw new Error(`${n} (${key}): the default is longer than the maximum length.`);
      out.push({ key, type: "text", label, required, defaultValue, maxLength });
    } else if (f.type === "picklist") {
      const rawOpts = Array.isArray(f.options) ? f.options : [];
      if (rawOpts.length < 2 || rawOpts.length > MAX_PICKLIST_OPTIONS) {
        throw new Error(`${n} (${key}): a picklist needs 2-${MAX_PICKLIST_OPTIONS} options.`);
      }
      const values = new Set<string>();
      const options = rawOpts.map((o) => {
        const ov = (o && typeof o === "object" ? o : {}) as Record<string, unknown>;
        const value = typeof ov.value === "string" ? ov.value.trim() : "";
        const olabel = typeof ov.label === "string" && ov.label.trim() ? ov.label.trim() : value;
        if (!value || value.length > 200 || olabel.length > 200 || /[<>]/.test(value + olabel)) {
          throw new Error(`${n} (${key}): every option needs plain text of 1-200 characters.`);
        }
        if (values.has(value)) throw new Error(`${n} (${key}): the option "${value}" is listed twice.`);
        values.add(value);
        return { value, label: olabel };
      });
      if (defaultValue && !values.has(defaultValue)) {
        throw new Error(`${n} (${key}): the default must be one of the options.`);
      }
      if (f.emit !== undefined && f.emit !== "value" && f.emit !== "label") {
        throw new Error(`${n} (${key}): "show in the email" must be "value" or "label".`);
      }
      const emit = f.emit === "label" ? "label" : "value";
      if (emit === "label" && new Set(options.map((o) => o.label)).size !== options.length) {
        throw new Error(`${n} (${key}): the email shows the labels, so no two options may have the same label.`);
      }
      out.push({ key, type: "picklist", label, required, defaultValue, options, ...(emit === "label" ? { emit } : {}) });
    } else {
      throw new Error(`${n} (${key}): the type must be "text" or "picklist".`);
    }
  });
  return out;
}

/** Every field must sit somewhere in the approved subject / body, or the rep could never use it. */
export function assertFieldsUsed(fields: CrmTemplateField[], texts: Array<string | null | undefined>): void {
  if (fields.length === 0) return;
  const used = new Set(extractTokens(texts));
  const missing = fields.filter((f) => !used.has(f.key)).map((f) => f.key);
  if (missing.length > 0) {
    throw new CrmEmailTemplateServiceError("invalid_crm_metadata", "CRM metadata is invalid.", {
      fields: { fields: `Add {{${missing.join("}}, {{")}}} to the subject or body, or remove the field.` },
    });
  }
}

/**
 * Extra documents reps may attach need a place in the email: the approved text must
 * contain {{attachments}}. (The placeholder itself is always fine: the document the
 * email is about is linked there even when no extra document is allowed.)
 */
export function assertAttachmentsPlaced(allowed: string[], texts: Array<string | null | undefined>): void {
  if (allowed.length > 0 && !extractTokens(texts).includes(ATTACHMENTS_TOKEN)) {
    throw new CrmEmailTemplateServiceError("invalid_crm_metadata", "CRM metadata is invalid.", {
      fields: { allowedContentCmsDocumentIds: "Add the {{attachments}} element to the email body so the attached documents have a place to appear." },
    });
  }
}

/**
 * Does this template publish a schemaVersion 2 file (rep fields or attached documents)?
 * Those need the iPad and Salesforce to understand them, so they are opt-in per tenant.
 */
export function templateNeedsRichFormat(lc: CrmEmailTemplateLifecycle, linksInBody = false): boolean {
  return (
    parseTemplateFields(lc.fields_json).length > 0 ||
    // Documents need a schemaVersion 2 file only when reps pick them; links written into the body keep it plain.
    (!linksInBody && extractTokens([lc.subject_snapshot, lc.body_html_snapshot]).includes(ATTACHMENTS_TOKEN))
  );
}

export const RICH_TEMPLATES_MESSAGE =
  "This template uses rep fields or attached documents, which the platform admin has switched off for this tenant. " +
  "Ask them to switch rich templates back on (Salesforce connection), or remove the fields and documents.";

export function parseTemplateFields(raw: string | null | undefined): CrmTemplateField[] {
  if (!raw) return [];
  try {
    return validateTemplateFields(JSON.parse(raw));
  } catch {
    return [];
  }
}

/**
 * An email without a document (no source document) has no document approval code to carry: its MLR reference is
 * its own review document's approval code, set when MLR approves it. Until then it is not missing.
 */
export function mlrComesFromApproval(lc: Pick<CrmEmailTemplateLifecycle, "source_document_id">): boolean {
  return lc.source_document_id == null;
}

const isApprovedOrLater = (status: string): boolean =>
  !["pending_approval", "in_mlr_review", "returned_to_creator"].includes(status);

/** Names of the required CRM payload fields the lifecycle row does not have. */
export function missingCrmMetadataFields(lc: CrmEmailTemplateLifecycle): string[] {
  const missing: string[] = [];
  if (!lc.cms_document_id) missing.push("cmsDocumentId");
  if (!lc.template_name) missing.push("templateName");
  if (!lc.brand) missing.push("brand");
  if (!lc.language) missing.push("language");
  if (!lc.content_type) missing.push("contentType");
  if (!lc.product_sku_code) missing.push("productSkuCode");
  if (!lc.mlr_reference && !(mlrComesFromApproval(lc) && !isApprovedOrLater(lc.crm_status))) missing.push("mlrReference");
  return missing;
}

function parseAllowedIds(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

export interface CrmTemplateFile {
  /** Exact bytes uploaded to S3 / hashed (schemaVersion 1). */
  json: string;
  /** SHA-256 hex of `json`; sent as `contentHash`. */
  hash: string;
  subject: string;
  bodyText: string;
  /** Rep-fillable fields; non-empty means the file is schemaVersion 2. */
  fields: CrmTemplateField[];
  /** R6: the MLR approval code in the file (and so in the email), when the file carries one. */
  approvalCode?: string;
  /** Documents shown where {{attachments}} sits (schemaVersion 2). */
  attachments: { cmsDocumentId: string; title: string; url?: string; main?: boolean }[];
  /** Every document reps may link: the one the email is about, then the allowed ones. */
  documentNumbers: string[];
  /** The text places the documents ({{attachments}}) and the template has some. */
  placesDocuments: boolean;
  /**
   * The labelled preview links were written into bodyText in place of {{attachments}}: the file stays plain
   * (schemaVersion 1 unless there are rep fields), lists no attachments, and no document ids are sent.
   */
  inlineLinks: boolean;
  /** With inline links: the HTML version of bodyText, each document as its label only, linked (see renderBodyHtml). Sent in the payload, not in the file. */
  bodyHtml?: string;
}

/**
 * Was this template published with its documents' links written into the body? Then its emails carry them already
 * and nothing is expected from a per-email call (POST /crm/view-links). Read from what was actually sent.
 */
export function templateHasLinksInBody(lc: CrmEmailTemplateLifecycle): boolean {
  if (!lc.crm_publish_payload) return false;
  const hasDocuments = Boolean(lc.source_document_id) || parseAllowedIds(lc.allowed_content_ids).length > 0;
  if (!hasDocuments || !extractTokens([lc.subject_snapshot, lc.body_html_snapshot]).includes(ATTACHMENTS_TOKEN)) return false;
  try {
    return !/\{\{\s*attachments\s*\}\}/i.test(String((JSON.parse(lc.crm_publish_payload) as { bodyText?: unknown }).bodyText ?? ""));
  } catch {
    return false;
  }
}

const escapeHtmlText = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/**
 * The HTML version of a plain body whose document links were written as "label: url" lines: paragraphs for blank
 * lines, <br> for single newlines, everything escaped, and each document line shown as its label only, as a link to
 * the preview page (the address is in the href, never in the text). Built from the final approved text, not from
 * hand-written HTML, so it says exactly what the approved body says. Merge fields ({{HCP Name}}) stay as they are
 * for Salesforce to fill, and the values it inserts must be HTML-escaped by it.
 */
export function renderBodyHtml(bodyText: string, links: Array<{ label: string; url: string }>): string {
  const byLine = new Map(links.map((l) => [`${l.label}: ${l.url}`, l]));
  return bodyText
    .replace(/\r\n?/g, "\n")
    .trim()
    .split(/\n{2,}/)
    .map((block) => {
      const lines = block.split("\n").map((line) => {
        const link = byLine.get(line.trim());
        return link ? `<a href="${escapeHtmlText(link.url)}">${escapeHtmlText(link.label)}</a>` : escapeHtmlText(line);
      });
      return `<p>${lines.join("<br>")}</p>`;
    })
    .join("\n");
}

/**
 * The editor's preview of a plain (no brand look) email: the very HTML the doctor gets. The body becomes plain text
 * the way the template file is built (htmlToBodyText), each document is written where {{attachments}} sits and shows
 * as its label only, linked (here to "#", the real preview link exists once published), and renderBodyHtml turns it
 * into paragraphs. No address is ever shown as text.
 */
export function renderPlainPreviewHtml(bodyHtml: string, labels: string[]): string {
  const links = labels.map((label) => ({ label, url: "#" }));
  const list = links.length > 0 ? links.map((l) => `${l.label}: ${l.url}`).join("\n") : "[No documents selected]";
  return renderBodyHtml(htmlToBodyText(bodyHtml).replace(/\{\{\s*attachments\s*\}\}/gi, () => list), links);
}

/** The text that replaces {{attachments}} when the links go in the body: "label: url", one per line, the main document first. */
export function renderInlineLinks(numbers: string[], titles: Record<string, string>, urls: Record<string, string>): string {
  return numbers.map((n) => `${titles[n] ?? n}: ${urls[n]}`).join("\n");
}

/**
 * Every document an email from this template may link: the document it is about
 * first (always linkable), then the extra documents reps may attach.
 */
export function templateDocumentNumbers(allowedRaw: string | null | undefined, sourceNumber: string | null): string[] {
  return [...new Set([...(sourceNumber ? [sourceNumber] : []), ...parseAllowedIds(allowedRaw)])];
}

/**
 * The version each linked document is at right now, keyed by document number (P0-3). Recorded on the template when it
 * is approved: a later version of any of them makes the template unsendable until it is reviewed again.
 */
export async function currentDocumentVersions(tdb: TenantDb, lc: Pick<CrmEmailTemplateLifecycle, "allowed_content_ids" | "source_document_id">): Promise<Record<string, number>> {
  const source = lc.source_document_id
    ? await tdb.get<{ document_number: string }>("SELECT document_number FROM documents WHERE id = ?", [lc.source_document_id])
    : null;
  const numbers = templateDocumentNumbers(lc.allowed_content_ids, source?.document_number ?? null);
  if (numbers.length === 0) return {};
  const rows = await tdb.all<{ document_number: string; current_version_id: number | null }>(
    `SELECT document_number, current_version_id FROM documents WHERE document_number IN (${numbers.map(() => "?").join(",")})`,
    numbers,
  );
  return Object.fromEntries(rows.filter((r) => r.current_version_id != null).map((r) => [r.document_number, Number(r.current_version_id)]));
}

/**
 * P1-12: the earliest expiry among the documents an email links (the one it is about included) and the documents its
 * required content comes from, applied to `until`. Returns the earlier of the two (or that expiry when `until` is
 * open).
 */
export async function capAtLinkedExpiry(
  tdb: TenantDb,
  lc: Pick<CrmEmailTemplateLifecycle, "allowed_content_ids" | "source_document_id" | "product_id">,
  until: string | null,
): Promise<string | null> {
  const source = lc.source_document_id
    ? await tdb.get<{ document_number: string }>("SELECT document_number FROM documents WHERE id = ?", [lc.source_document_id])
    : null;
  const numbers = templateDocumentNumbers(lc.allowed_content_ids, source?.document_number ?? null);
  const fragmentDocs = (await requiredContentFor(tdb, lc.product_id ?? null, (lc as { content_type?: string | null }).content_type ?? "promotional")).map((r) => r.document_id);
  if (numbers.length === 0 && fragmentDocs.length === 0) return until;
  const rows = await tdb.all<{ expires_at: string | null }>(
    `SELECT expires_at FROM documents
      WHERE expires_at IS NOT NULL AND (document_number IN (${numbers.length ? numbers.map(() => "?").join(",") : "NULL"})
                                        OR id IN (${fragmentDocs.length ? fragmentDocs.map(() => "?").join(",") : "NULL"}))`,
    [...numbers, ...fragmentDocs],
  );
  let out = until;
  for (const r of rows) {
    const e = String(r.expires_at).replace("T", " ").slice(0, 19);
    if (!out || parseUtcMs(e) < parseUtcMs(out)) out = e;
  }
  return out;
}

/** The names of a template's allowed countries, from the tenant's reference data (for the CRM payload). */
export async function countryNamesOf(tdb: TenantDb, lc: CrmEmailTemplateLifecycle): Promise<Record<string, string>> {
  const codes = parseAllowedCountries(lc.allowed_countries);
  return Object.fromEntries((await countriesForCrm(tdb, codes)).map((c) => [c.code, c.name]));
}

export interface TemplateDocuments {
  numbers: string[];
  titles: Record<string, string>;
  /** The permanent CMS preview link of each document, once the template is published on an application address. */
  urls?: Record<string, string>;
  /** The tenant puts the links inside the email body (see buildCrmTemplateFile); needs `urls` for every document. */
  inline?: boolean;
}

/** The documents of a template with their titles (the template file lists them where {{attachments}} sits). */
export async function loadTemplateDocuments(tdb: TenantDb, lc: CrmEmailTemplateLifecycle): Promise<TemplateDocuments> {
  const source = lc.source_document_id
    ? await tdb.get<{ document_number: string }>("SELECT document_number FROM documents WHERE id = ?", [lc.source_document_id])
    : null;
  const numbers = templateDocumentNumbers(lc.allowed_content_ids, source?.document_number ?? null);
  const inline = isInlineDocumentLinksEnabled(await getCrmOAuthSettings(tdb));
  if (numbers.length === 0) return { numbers, titles: {}, inline };
  const rows = await tdb.all<{ document_number: string; title: string }>(
    `SELECT document_number, title FROM documents WHERE document_number IN (${numbers.map(() => "?").join(",")})`,
    numbers,
  );
  // The designer's label is the link text; a document without one is named by its title.
  const labels = parseAttachmentLabels(lc.attachment_labels);
  return { numbers, titles: Object.fromEntries(rows.map((r) => [r.document_number, labels[r.document_number] ?? r.title])), inline };
}

/**
 * Where a themed email's pictures are: in the tenant's S3 under brand/ (copied there when `upload` is set), or null when
 * the tenant has no S3 or the template has no theme, in which case the email links to the CMS's own address.
 */
export async function brandUrlsFor(
  tdb: TenantDb,
  tenantId: number,
  lc: Pick<CrmEmailTemplateLifecycle, "theme_id" | "brand">,
  upload: boolean,
): Promise<Record<string, string> | null> {
  const theme = getTheme(lc.theme_id);
  if (!theme) return null;
  const files = themeAssetFiles(theme, lc.brand);
  return upload ? publishBrandAssetUrls(tenantId, tdb, files) : plannedBrandAssetUrls(tenantId, tdb, files);
}

/** The status and message of the "documents sent as ids" check, shared by the publish checklist and the payload check. */
function idModeLinksCheck(salesforceUsesPreviewLinks: boolean): [PublishCheck["status"], string] {
  return salesforceUsesPreviewLinks
    ? ["ok", "The documents are sent as ids, each with its CMS preview link in the request. Salesforce is confirmed to use those links."]
    : [
        "warn",
        "The documents are sent as ids, each with its CMS preview link in the request. Until Salesforce is changed to use those links it builds the doctor's link from the document's storage address, so use this only for test mail. For doctors, switch on \"Put document links in the email body\", or confirm the Salesforce change (Integrations > Salesforce).",
      ];
}

/** The template has documents and says where they go ({{attachments}}). */
function placedDocuments(lc: Pick<CrmEmailTemplateLifecycle, "subject_snapshot" | "body_html_snapshot">, numbers: string[]): boolean {
  return numbers.length > 0 && extractTokens([lc.subject_snapshot, lc.body_html_snapshot]).includes(ATTACHMENTS_TOKEN);
}

// ---------------------------------------------------------------------------
// Frozen render (migration 169): the approved email is the email that is sent.
//
// A branded template's HTML is rendered ONCE, when it is submitted (and refreshed while it is still editable, on
// each CRM-details change — the review resets then anyway). The approver signs that HTML's hash, and publish and
// Re-send send the stored bytes. Only two substitutions are allowed afterwards:
//   1. the CMS origin — frozen as the placeholder below, replaced with the real public address, and
//   2. in inline mode, the {{attachments}} element, filled with the document buttons whose links are only minted
//      at publish. In id mode the element stays for Salesforce to fill.
// A deploy that changes the theme code can therefore never change an approved email again.
// ---------------------------------------------------------------------------

export const FROZEN_RENDER_ORIGIN = "https://cms.invalid";
const FROZEN_ATTACHMENTS_ELEMENT_RE = /<(p|div)\b[^>]*>\s*\{\{\s*attachments\s*\}\}\s*<\/\1>/gi;
const FROZEN_ATTACHMENTS_TOKEN_RE = /\{\{\s*attachments\s*\}\}/gi;

/**
 * The frozen render of a lifecycle row: the themed HTML (legacy engine), or the compiled design plus its plain
 * text (design engine, migration 170). Nulls for a plain, unthemed legacy template.
 */
export async function computeFrozenRender(
  tdb: TenantDb,
  lc: CrmEmailTemplateLifecycle,
): Promise<{ html: string | null; hash: string | null; text: string | null }> {
  if (lc.render_engine === "design" && lc.design_json) {
    const design = parseDesign(lc.design_json);
    const compiled = compileDesign(design, { assetBaseUrl: FROZEN_RENDER_ORIGIN });
    const html = wireSafeHtml(compiled.html);
    return { html, hash: computeContentHash(html), text: compiled.text };
  }
  const theme = getTheme(lc.theme_id);
  if (!theme) return { html: null, hash: null, text: null };
  // The brand pictures: the tenant's S3 addresses are content-named and stable, so they freeze as they are;
  // without S3 the CMS's own address is frozen as the placeholder origin and substituted at publish.
  const brandAssetUrls = await brandUrlsFor(tdb, lc.tenant_id, lc, false);
  const headline = lc.headline_snapshot?.trim() ?? "";
  const html = renderThemedEmail({
    theme, subject: lc.subject_snapshot, headline, preheader: lc.preheader_snapshot, brand: lc.brand,
    bodyHtml: lc.body_html_snapshot, assetBaseUrl: FROZEN_RENDER_ORIGIN, assetUrls: brandAssetUrls,
    footerLines: footerLinesOf(lc.footer_text), documents: null,
  });
  return { html, hash: computeContentHash(html), text: null };
}

/**
 * The review lock: while the latest version of a template is being decided (pending approval or in MLR review),
 * its draft may not be edited — reviewers must judge a standing target. Returns that status, or null when
 * editing is allowed (no lifecycle yet, returned to creator, approved, published, ...).
 */
export async function latestLifecycleUnderReview(tdb: TenantDb, emailTemplateKey: string): Promise<string | null> {
  const row = await tdb.get<{ crm_status: string }>(
    `SELECT crm_status FROM crm_email_template_lifecycle
      WHERE email_template_key = ? ORDER BY version DESC, id DESC LIMIT 1`,
    [emailTemplateKey],
  );
  return row && (row.crm_status === "pending_approval" || row.crm_status === "in_mlr_review") ? row.crm_status : null;
}

/** Recompute and store the frozen render of a row — at submit, and on every content or CRM-details change. */
export async function refreshFrozenRender(tdb: TenantDb, lifecycleId: number): Promise<void> {
  const lc = await tdb.get<CrmEmailTemplateLifecycle>(
    "SELECT * FROM crm_email_template_lifecycle WHERE id = ?",
    [lifecycleId],
  );
  if (!lc) return;
  const { html, hash, text } = await computeFrozenRender(tdb, lc);
  await tdb.run(
    "UPDATE crm_email_template_lifecycle SET render_frozen = ?, render_hash = ?, body_text_frozen = ? WHERE id = ?",
    [html, hash, text, lifecycleId],
  );
}

/** What renderDocumentButtons needs of a theme; a design row supplies its own colours here. */
export interface ButtonPalette {
  primary: string;
  onPrimary: string;
}

/** The button palette of a lifecycle row: its theme's, or its design's settings. */
export function buttonPaletteOf(lc: CrmEmailTemplateLifecycle): ButtonPalette | null {
  const theme = getTheme(lc.theme_id);
  if (theme) return theme;
  if (lc.render_engine === "design" && lc.design_json) {
    try {
      const d = parseDesign(lc.design_json);
      return { primary: d.settings.primary, onPrimary: d.settings.onPrimary };
    } catch {
      return null;
    }
  }
  return null;
}

/** Apply the only two substitutions the frozen HTML allows: the real CMS origin, and the document buttons. */
export function materializeFrozenRender(
  frozen: string,
  opts: { palette: ButtonPalette; baseUrl?: string | null; links: Array<{ label: string; url?: string }>; inline: boolean },
): string {
  let out = frozen;
  const base = opts.baseUrl?.trim().replace(/\/+$/, "");
  if (base) out = out.split(FROZEN_RENDER_ORIGIN).join(base);
  if (opts.inline && opts.links.length > 0 && opts.links.every((l) => Boolean(l.url))) {
    // The buttons are spliced into wire-safe HTML, so they go through the same wire-safing themselves.
    // renderDocumentButtons reads only the palette colours of its theme argument.
    const buttons = wireSafeHtml(
      renderDocumentButtons(opts.palette as Parameters<typeof renderDocumentButtons>[0], opts.links as Array<{ label: string; url: string }>),
    );
    out = out.replace(FROZEN_ATTACHMENTS_ELEMENT_RE, () => buttons).replace(FROZEN_ATTACHMENTS_TOKEN_RE, () => buttons);
  }
  return out;
}

/**
 * The documents of a template must not have been recalled by the time a person decides something about it.
 * Submit checked eligibility once (only distributed documents can be picked), but a document can be withdrawn,
 * superseded, disabled or expired afterwards — approve, publish and Re-send must not ride over that. Only these
 * NEGATIVE markers are checked: a document that merely cannot be found is the route layer's concern, and the
 * positive gates (approval code, distribution) were the submit-time rule.
 */
export async function assertTemplateDocumentsEligible(
  tdb: TenantDb,
  lc: CrmEmailTemplateLifecycle,
  action: "approve" | "publish" | "re-send",
): Promise<void> {
  // P0-3: a document that no longer exists blocks too (it used to be skipped), and so does a newer version of a
  // document than the one the template was approved with (recorded at approval; nothing recorded before approval).
  const recalls = await recalledLinkedDocuments(tdb, lc);
  if (recalls.length > 0) {
    const bad = recalls.map((r) => r.documentNumber);
    throw new CrmEmailTemplateServiceError(
      "document_not_eligible",
      `Cannot ${action}: ${describeRecalls(recalls)}. Remove or replace the document${bad.length === 1 ? "" : "s"} and submit the template again.`,
      { documents: bad, recalls },
    );
  }
}

/** Build the authoritative template file the iPad and Salesforce download and verify. */
export function buildCrmTemplateFile(
  lc: CrmEmailTemplateLifecycle,
  opts: { documents?: TemplateDocuments; /** The public address of this CMS: a themed email loads its logos and picture from it. */ assetBaseUrl?: string | null; /** The final address of each picture (the tenant's S3); see brandUrlsFor. */ brandAssetUrls?: Record<string, string> | null; /** R6: the MLR approval code the email must show (Salesforce prints it at its foot). */ approvalCode?: string | null } = {},
): CrmTemplateFile {
  const documentNumbers = opts.documents?.numbers ?? parseAllowedIds(lc.allowed_content_ids);
  const subject = normaliseSubject(lc.subject_snapshot);
  const theme = getTheme(lc.theme_id);
  const isDesign = lc.render_engine === "design";
  const headline = lc.headline_snapshot?.trim() ?? "";
  // A themed email shows its headline, so the plain text starts with it too: both parts say the same.
  // A design row's text was compiled and frozen together with its HTML (migration 170): both parts are one artefact.
  let bodyText = isDesign && lc.body_text_frozen != null
    ? lc.body_text_frozen
    : htmlToBodyText(theme ? blocksToPlainHtml(lc.body_html_snapshot) : lc.body_html_snapshot);
  if (!isDesign && theme && headline) bodyText = `${headline}\n\n${bodyText}`;
  const fields = fieldsForWire(parseTemplateFields(lc.fields_json));
  // Documents are listed only when the text says where they go ({{attachments}}).
  const placed = extractTokens([lc.subject_snapshot, lc.body_html_snapshot]).includes(ATTACHMENTS_TOKEN);
  const placesDocuments = placed && documentNumbers.length > 0;
  const urls = opts.documents?.urls ?? {};
  // With the links known (the template is being published on an application address) and the tenant asking for it,
  // they are written into the body itself: Salesforce sends the body, the iPad needs no attachment handling.
  const inlineLinks = placesDocuments && opts.documents?.inline === true && documentNumbers.every((n) => Boolean(urls[n]));
  if (inlineLinks) {
    const list = renderInlineLinks(documentNumbers, opts.documents?.titles ?? {}, urls);
    bodyText = bodyText.replace(/\{\{\s*attachments\s*\}\}/gi, () => list);
  }
  const attachments = placed && !inlineLinks
    ? documentNumbers.map((id) => ({
        cmsDocumentId: id,
        title: opts.documents?.titles[id] ?? id,
        ...(urls[id] ? { url: urls[id] } : {}),
        // The document the email is about, so the iPad can show it first and know which one it is.
        ...(lc.source_document_id && id === documentNumbers[0] ? { main: true } : {}),
      }))
    : [];
  // Plain templates keep the exact schemaVersion 1 bytes (and hash) they always had.
  const v2 = fields.length > 0 || attachments.length > 0;
  // R6: the approval code travels in the hashed file, so Salesforce prints exactly the code the CMS issued. Only when
  // given, so a file without one keeps its earlier bytes and hash.
  const code = opts.approvalCode ? { approvalCode: opts.approvalCode } : {};
  const json = JSON.stringify(
    v2
      ? { schemaVersion: 2, subject, bodyText, ...(fields.length > 0 ? { fields } : {}), ...(attachments.length > 0 ? { attachments } : {}), ...code }
      : { schemaVersion: 1, subject, bodyText, ...code },
  );
  const links = documentNumbers.map((n) => ({ label: opts.documents?.titles[n] ?? n, url: urls[n] }));
  // A branded template is always sent as the theme draws it, whatever the document setting: with the links in the body
  // the documents are its buttons; with the documents sent as ids the {{attachments}} element stays in the HTML, as in
  // the plain text, for Salesforce to fill with the documents the rep picked. The brand look never depends on the setting.
  //
  // Migration 169: a row with a frozen render sends exactly those stored bytes — only the CMS origin and, in inline
  // mode, the document buttons are filled in (materializeFrozenRender). Rows from before the migration, and plain
  // templates, keep the fresh render.
  const palette = buttonPaletteOf(lc);
  const bodyHtml = (isDesign || theme) && lc.render_frozen && palette
    ? materializeFrozenRender(lc.render_frozen, { palette, baseUrl: opts.assetBaseUrl, links, inline: inlineLinks })
    : theme
      ? renderThemedEmail({ theme, subject: lc.subject_snapshot, headline, preheader: lc.preheader_snapshot, brand: lc.brand, bodyHtml: lc.body_html_snapshot, assetBaseUrl: opts.assetBaseUrl, assetUrls: opts.brandAssetUrls, footerLines: footerLinesOf(lc.footer_text), documents: inlineLinks ? links : null })
      : inlineLinks
        ? renderBodyHtml(bodyText, links)
        : undefined;
  return { json, hash: computeContentHash(json), subject, bodyText, fields, attachments, documentNumbers, placesDocuments, inlineLinks, ...(bodyHtml ? { bodyHtml } : {}), ...(opts.approvalCode ? { approvalCode: opts.approvalCode } : {}) };
}

/**
 * Build the body Salesforce's CMSEmailTemplateReceiver expects (the 14 fields, plus productName and productCode).
 * `expiryDate` and `assetUrl` are omitted (not sent blank) when unknown; productName and productCode are omitted for a
 * template submitted before products ("product not set"). They are not part of the hashed template file.
 */
export function buildCrmPayload(
  lc: CrmEmailTemplateLifecycle,
  file: CrmTemplateFile,
  opts: { assetUrl?: string | null; countryNames?: Record<string, string> } = {},
): Record<string, unknown> {
  const expiryDate = toIsoDate(lc.valid_until);
  // P1-4 / P1-11: the approved market and sender. Salesforce refuses a doctor outside allowedCountries.
  const countries = parseAllowedCountries(lc.allowed_countries);
  const sender = parseSender(lc.sender_json);
  const market = {
    ...(countries.length > 0 ? { allowedCountries: countries.map((code) => ({ code, name: opts.countryNames?.[code] ?? code })) } : {}),
    ...(lc.language_code ? { languageCode: lc.language_code } : {}),
    ...(sender ? { sender: { display: sender.display, displayName: sender.display === "company" ? sender.companyName : null, replyTo: sender.replyTo === "fixed" ? sender.replyToAddress : "rep" } } : {}),
    // G3: the CRM evaluates consent only when it is required; promotional is always "Required".
    consentCheck: lc.content_type === "non_promotional" && lc.consent_check === "not_required" ? "Not Required" : "Required",
  };
  return {
    ...market,
    cmsDocumentId: lc.cms_document_id ?? "",
    templateName: lc.template_name ?? "",
    subject: file.subject,
    approvalStatus: mapCmsPushApprovalStatus(lc.content_type),
    brand: lc.brand ?? "",
    language: lc.language ?? "",
    productSkuCode: lc.product_sku_code ?? "",
    ...(lc.product_name && lc.product_code ? { productName: lc.product_name, productCode: lc.product_code } : {}),
    ...(expiryDate ? { expiryDate } : {}),
    mlrReference: lc.mlr_reference ?? "",
    version: `${lc.version}.0`,
    ...(opts.assetUrl ? { assetUrl: opts.assetUrl } : {}),
    contentHash: file.hash,
    bodyText: file.bodyText,
    // Ids go only where the email places them ({{attachments}}): a template without the element attaches nothing, so no
    // id is ever sent without its link. With the links in the body there is nothing left to attach either.
    allowedContentCmsDocumentIds: file.inlineLinks || !file.placesDocuments ? [] : file.documentNumbers,
    // The HTML version of the body, so the email shows each document as its label and not its address. Salesforce
    // ignores a field it does not know; the plain bodyText stays the approved, hashed text. bodyHtmlHash lets the
    // receiver (and an audit) pin exactly which HTML was delivered (migration 169).
    ...(file.bodyHtml ? { bodyHtml: file.bodyHtml, bodyHtmlHash: computeContentHash(file.bodyHtml) } : {}),
    // The rep fields (picklists with their options) in the request itself, so Salesforce does not have to fetch the
    // template file at assetUrl to learn them. A receiver that does not know the property ignores it.
    ...(file.fields.length > 0 ? { fields: file.fields } : {}),
    // Documents sent as ids: each one with its CMS preview link in the request itself (the same list as the file's
    // attachments), so a document is only ever opened through the CMS viewer and Salesforce never has to fall back
    // to the storage address of the id. Absent when the links are in the body (nothing to attach).
    ...(file.attachments.length > 0 ? { attachments: file.attachments } : {}),
    // R6: the MLR approval code the email shows (the same value as in the hashed file).
    ...(file.approvalCode ? { approvalCode: file.approvalCode } : {}),
    // G1: the template's fragment slot (absent without one). Fragments themselves go to the fragment receiver.
    ...(lc.crm_kind === "fragment" ? {} : fragmentSlotForWire(lc.fragment_slot_json)),
  };
}

/** G1: the payload and receiver for a lifecycle: a fragment goes to /cms/v1/email-fragment, never as a template. */
export function crmPushFor(lc: CrmEmailTemplateLifecycle, templatePayload: Record<string, unknown>): { payload: Record<string, unknown>; target: CrmPushTarget } {
  return kindOf(lc.crm_kind) === "fragment"
    ? { payload: toFragmentPayload(templatePayload, lc), target: "email_fragment" }
    : { payload: templatePayload, target: "email_template" };
}

/** Dry-run: the payload that would be pushed now, plus any missing metadata. */
export function previewCrmPayload(lc: CrmEmailTemplateLifecycle, opts: { documents?: TemplateDocuments; baseUrl?: string | null; brandAssetUrls?: Record<string, string> | null; countryNames?: Record<string, string>; /** R6: the active approval code publish will carry (approvalCodeFor). */ approvalCode?: string | null } = {}): {
  payload: Record<string, unknown>;
  missingFields: string[];
  /** Not blocking: e.g. "product not set" on a template from before products. */
  warnings: string[];
  templateFile: { schemaVersion: 1 | 2; subject: string; bodyText: string; fields?: CrmTemplateField[]; attachments?: CrmTemplateFile["attachments"] };
} {
  const file = buildCrmTemplateFile(lc, { documents: opts.documents, assetBaseUrl: opts.baseUrl, brandAssetUrls: opts.brandAssetUrls, approvalCode: opts.approvalCode });
  // With an application address the file link is known before publishing (it is built from the template's own
  // id and hash), so the dry run shows the very value Salesforce will receive.
  let assetUrl: string = lc.asset_url ?? "(set at publish: needs the public address of this CMS)";
  if (!lc.asset_url && opts.baseUrl) {
    try {
      assetUrl = templateFileUrl(opts.baseUrl, lc.tenant_id, lc.id, file.hash);
    } catch {
      /* too long for Salesforce: the publish checklist says so */
    }
  }
  const productWarning = productNotSetWarning(lc);
  return {
    payload: buildCrmPayload(lc, file, { assetUrl, countryNames: opts.countryNames }),
    missingFields: missingCrmMetadataFields(lc),
    warnings: productWarning ? [productWarning] : [],
    templateFile: (JSON.parse(file.json) as ReturnType<typeof previewCrmPayload>["templateFile"]),
  };
}

/** HTTP status for a service error code (shared by admin + integration routes). */
export function crmErrorHttpStatus(code: string): number {
  const map: Record<string, number> = {
    template_not_found: 404,
    template_not_custom: 400,
    template_too_large: 413,
    already_pending: 409,
    already_published: 409,
    lifecycle_not_found: 404,
    not_approved: 409,
    already_expired: 409,
    already_withdrawn: 409,
    self_approval_not_allowed: 403,
    not_assigned_approver: 403,
    unsupported_tokens: 422,
    document_links_failed: 422,
    public_url_required: 422,
    invalid_approver: 400,
    crm_not_configured: 503,
    crm_publish_failed: 502,
    publish_bookkeeping_failed: 500,
    invalid_crm_metadata: 400,
    publish_metadata_missing: 422,
    non_promotional_not_supported: 422,
    rich_templates_not_enabled: 422,
    publish_state_changed: 409,
    validity_extended: 409,
    validity_extension_needs_review: 409,
    mandatory_content_missing: 422,
    approval_code_inactive: 409,
    review_workflow_incomplete: 422,
    invalid_required_content: 400,
    invalid_test_addresses: 400,
    not_stageable: 409,
    no_test_addresses: 422,
    not_a_test_address: 403,
    test_send_failed: 502,
    crm_publish_no_id: 502,
    request_id_conflict: 409,
    invalid_email_log: 400,
    template_not_yet_valid: 409,
    invalid_date: 400,
    invalid_reviewers: 400,
    not_in_review: 409,
    not_assigned_reviewer: 403,
    review_step_not_pending: 409,
    reviewer_not_eligible: 409,
    review_comment_required: 400,
    render_changed: 409,
    review_workflow_missing: 409,
    review_document_failed: 422,
    review_metadata_invalid: 422,
    document_not_eligible: 422,
    design_invalid: 422,
    design_locked: 422,
    layout_not_found: 404,
    stale_draft_design: 409,
    workflow_invalid: 422,
    workflow_not_active: 409,
    workflow_in_progress: 409,
    workflow_not_authorized: 403,
    workflow_already_decided: 409,
    workflow_comment_required: 400,
    workflow_email_comment_required: 400,
    workflow_assignee_required: 400,
    workflow_assignee_invalid: 400,
    workflow_esign_required: 400,
    workflow_esign_invalid: 400,
    invalid_review_target: 400,
    not_returned_to_creator: 409,
  };
  return map[code] ?? 400;
}

// ---------------------------------------------------------------------------
// Salesforce push
// ---------------------------------------------------------------------------

/**
 * POST a payload to the tenant's Salesforce email-template endpoint.
 * Throws `crm_not_configured` before any network call when CRM is unusable, and
 * `crm_publish_failed` when Salesforce is unreachable, returns non-2xx, or
 * answers 200 with `success: false` (Salesforce acknowledges-and-ignores bad
 * input that way). Returns the CRM record id when Salesforce supplies one.
 */
export async function pushTemplateToCrm(
  tdb: TenantDb,
  payload: Record<string, unknown>,
  idempotencyKey: string,
  opts: { requireId?: boolean; target?: CrmPushTarget } = {},
): Promise<{ crmTemplateId: string | null; responseBody: string; message: string | null }> {
  const crmSettings = await getCrmOAuthSettings(tdb);
  if (!crmSettings || !isCrmOAuthReady(crmSettings, "email_template")) {
    throw new CrmEmailTemplateServiceError(
      "crm_not_configured",
      "Salesforce CRM is not configured for this tenant.",
    );
  }
  if (!isHttpsUrl(crmSettings.api_url)) {
    throw new CrmEmailTemplateServiceError("crm_not_configured", "CRM API URL must be HTTPS.");
  }
  const templateUrl = getCrmEndpoint(crmSettings, "email_template");
  // G1: fragments go to the fragment receiver, next to the template one (never to the template URL itself).
  const targetUrl = opts.target === "email_fragment" ? fragmentEndpointFrom(crmEndpointMap(crmSettings), templateUrl) : templateUrl;
  if (!targetUrl || !isHttpsUrl(targetUrl)) {
    throw new CrmEmailTemplateServiceError(
      "crm_not_configured",
      opts.target === "email_fragment"
        ? "The Salesforce email-fragment URL is not known: set endpoints_json.email_fragment, or use an email-template URL ending in /cms/v1/email-template."
        : "CRM Email Template API URL must be HTTPS.",
    );
  }

  let response: Response;
  let responseBody: string;
  try {
    const secret = crmSettings.client_secret_enc
      ? await decryptCrmSecret(crmSettings.client_secret_enc)
      : "";
    const accessToken = await fetchSalesforceToken({
      accessTokenUrl: crmSettings.access_token_url,
      clientId: crmSettings.client_id,
      clientSecret: secret,
      scope: crmSettings.scope || undefined,
      clientAuth: crmSettings.client_auth as "basic" | "body",
    });
    response = await fetchWithRetry(targetUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
        "X-Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify(payload),
    });
    responseBody = await response.text();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error({ err }, "CRM email template push failed");
    throw new CrmEmailTemplateServiceError("crm_publish_failed", msg, {
      dbError: msg.slice(0, 500),
    });
  }

  if (!response.ok) {
    throw new CrmEmailTemplateServiceError(
      "crm_publish_failed",
      `Salesforce returned HTTP ${response.status}`,
      {
        status: response.status,
        body: responseBody.slice(0, 500),
        dbError: `HTTP ${response.status}: ${responseBody.slice(0, 500)}`,
      },
    );
  }

  let parsed: Record<string, unknown> | null = null;
  try {
    const json = JSON.parse(responseBody);
    parsed = json && typeof json === "object" ? (json as Record<string, unknown>) : null;
  } catch {
    /* non-JSON 2xx — treated as accepted, id stays null */
  }
  if (parsed && parsed.success === false) {
    const reason = typeof parsed.message === "string" ? parsed.message : "no reason given";
    throw new CrmEmailTemplateServiceError(
      "crm_publish_failed",
      `Salesforce rejected the template: ${reason}`,
      { status: response.status, body: responseBody.slice(0, 500), dbError: `Rejected: ${reason}`.slice(0, 500) },
    );
  }

  const rawId =
    parsed?.id ?? parsed?.templateId ?? parsed?.salesforce_id ?? parsed?.recordId ?? null;
  const crmTemplateId = rawId == null || rawId === "" ? null : String(rawId);
  if (opts.requireId && !crmTemplateId) {
    // A 2xx without a record id is not proof the template was stored.
    throw new CrmEmailTemplateServiceError(
      "crm_publish_no_id",
      "Salesforce answered 2xx but returned no template id; the template was not marked published.",
      {
        status: response.status,
        body: responseBody.slice(0, 500),
        dbError: `No template id in response (HTTP ${response.status}): ${responseBody.slice(0, 400)}`,
      },
    );
  }
  const message = typeof parsed?.message === "string" && parsed.message.trim() ? parsed.message.trim() : null;
  return { crmTemplateId, responseBody: responseBody.slice(0, 1000), message };
}

/**
 * A 2xx answer that still says something was not found: the template is stored but some of its documents are not in
 * Salesforce, so the iPad is not offered them. Returns the warning to keep and show, or null.
 */
export function salesforcePublishWarning(message: string | null): string | null {
  if (!message || !/not found|could not find|unresolved|missing|unknown/i.test(message)) return null;
  return (
    `Salesforce answered: "${message.slice(0, 300)}". Some documents of this template are not in Salesforce, so reps cannot attach or review them. ` +
    "Distribute those documents to Salesforce (Distribution), then use Re-send on this template."
  );
}

/**
 * Store the template JSON file and return the short CMS link Salesforce and the iPad download it from.
 * The file is written to the tenant's storage (S3 or local disk) and served by routes/publicTemplate.ts, so the
 * link fits Salesforce's 255-character `Asset_URL__c`, never expires, and needs no public bucket. Without a
 * public base URL there is no link to give: the payload then carries `bodyText` only.
 * Throws if the upload fails.
 */
export async function uploadCrmTemplateFile(
  tdb: TenantDb,
  tenantId: number,
  lc: CrmEmailTemplateLifecycle,
  file: CrmTemplateFile,
  baseUrl: string | null,
): Promise<{ assetUrl: string | null; assetKey: string | null }> {
  if (!baseUrl) {
    logger.warn({ tenantId, lifecycleId: lc.id }, "CRM email template: no public base URL — publishing bodyText only (no assetUrl)");
    return { assetUrl: null, assetKey: null };
  }
  const driver = await getStorageDriver(tenantId, tdb);
  const assetKey = templateFileKey(tenantId, lc.cms_document_id ?? "", lc.version, file.hash);
  await driver.write(assetKey, Buffer.from(file.json, "utf8"));
  return { assetUrl: templateFileUrl(baseUrl, tenantId, lc.id, file.hash), assetKey };
}

/**
 * Tell Salesforce a template is no longer sendable (re-push with a Withdrawn /
 * Expired status): it is flagged `Is_Withdrawn__c`, the iPad prunes it on next
 * sync and the server rejects queued sends. Works for legacy rows without the
 * metadata columns (the key then falls back to `email_template_key`).
 */
export async function pushLifecycleStatusToCrm(
  tdb: TenantDb,
  lc: CrmEmailTemplateLifecycle,
  approvalStatus: "Withdrawn" | "Expired",
): Promise<void> {
  const name = lc.template_name || lc.headline_snapshot || lc.email_template_key;
  const fragment = kindOf(lc.crm_kind) === "fragment";
  await pushTemplateToCrm(
    tdb,
    fragment
      // G1: a fragment's status goes to the fragment receiver (contract §1: id, name, status, version).
      ? { cmsDocumentId: lc.cms_document_id || lc.email_template_key, fragmentName: name, approvalStatus, version: `${lc.version}.0` }
      : {
          cmsDocumentId: lc.cms_document_id || lc.email_template_key,
          templateName: name,
          subject: normaliseSubject(lc.subject_snapshot),
          approvalStatus,
          version: `${lc.version}.0`,
        },
    `crm-etl-${lc.tenant_id}-${lc.id}-v${lc.version}-${approvalStatus.toLowerCase()}`,
    { target: fragment ? "email_fragment" : "email_template" },
  );
}

/**
 * The preview links publishing will give each document, worked out without creating anything (the tokens are
 * derived from the template and the document), so the dry run shows the template file exactly as it will be
 * published. They open only once the template is published.
 */
export async function predictTemplateDocumentUrls(
  tdb: TenantDb,
  tenantId: number,
  lc: CrmEmailTemplateLifecycle,
  documents: TemplateDocuments,
  baseUrl: string,
): Promise<Record<string, string>> {
  if (!lc.cms_document_id || documents.numbers.length === 0) return {};
  const rows = await tdb.all<{ id: number; document_number: string; current_version_id: number | null }>(
    `SELECT id, document_number, current_version_id FROM documents WHERE document_number IN (${documents.numbers.map(() => "?").join(",")})`,
    documents.numbers,
  );
  // The links publishing will make are pinned to each document's current version (P0-3).
  return Object.fromEntries(rows.map((r) => [r.document_number, templatePreviewUrl(baseUrl, tenantId, lc.cms_document_id!, r.id, r.current_version_id ?? null)]));
}

/** The permanent preview link of each document of a template, or an error naming the documents that cannot be linked. */
export async function templateDocumentLinks(
  tdb: TenantDb,
  tenantId: number,
  lc: CrmEmailTemplateLifecycle,
  baseUrl: string,
): Promise<Record<string, string>> {
  const links = await mintTemplateViewLinks(tdb, tenantId, lc, baseUrl);
  const failed = links.filter((l) => !l.ok || !l.url);
  if (failed.length > 0) {
    throw new CrmEmailTemplateServiceError(
      "document_links_failed",
      `These documents cannot be shown to a doctor: ${failed.map((l) => `${l.cmsDocumentId} (${l.error ?? "no link"})`).join(", ")}. ` +
        "Each must be distributed to the CRM, approved and viewable (PDF, Office, image, video or audio).",
      { documents: failed.map((l) => ({ cmsDocumentId: l.cmsDocumentId, error: l.error ?? null })) },
    );
  }
  return Object.fromEntries(links.map((l) => [l.cmsDocumentId, l.url!]));
}

/**
 * Check, in one go, that a published template's payload is what Salesforce and the iPad need and that everything it
 * points to works: the request fields (productName and productCode included when the template has them), the file link and the file's hash, the documents and their order, the place of
 * {{attachments}} in the text, each preview link, and what Salesforce answered. It reads what was actually sent
 * (crm_publish_payload) and fetches nothing from outside; a "fail" is a defect on the CMS side, and when all is
 * green the cause of a missing attachment lies in Salesforce or on the iPad.
 */
export async function verifyPublishedPayload(
  rawDb: Db,
  tenantId: number,
  lc: CrmEmailTemplateLifecycle,
  baseUrl: string,
): Promise<PublishCheck[]> {
  const tdb = getTenantDb(rawDb, tenantId);
  const checks: PublishCheck[] = [];
  const add = (key: string, label: string, status: PublishCheck["status"], message: string) => void checks.push({ key, label, status, message });

  if (!lc.crm_publish_payload) {
    add("payload", "Request body", "fail", "No request body is stored for this template (it was published before this was kept). Use Re-send to send it again and keep it.");
    return checks;
  }
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(lc.crm_publish_payload) as Record<string, unknown>;
  } catch {
    add("payload", "Request body", "fail", "The stored request body is not valid JSON.");
    return checks;
  }

  // 1. The contract: the fields Salesforce's receiver expects.
  const required = ["cmsDocumentId", "templateName", "subject", "approvalStatus", "brand", "language", "productSkuCode", "mlrReference", "version", "contentHash", "bodyText", "allowedContentCmsDocumentIds"];
  // A template with a product sends productName and productCode; one from before products has none to send.
  if (lc.product_name && lc.product_code) required.push("productName", "productCode");
  const absent = required.filter((k) => payload[k] === undefined || payload[k] === null || payload[k] === "");
  add(
    "fields", "The request body", absent.length === 0 ? "ok" : "fail",
    absent.length === 0 ? `All required fields are present (${Object.keys(payload).length} sent).` : `Missing or empty: ${absent.join(", ")}.`,
  );
  if (lc.product_name && lc.product_code) {
    const same = payload.productName === lc.product_name && payload.productCode === lc.product_code;
    add(
      "product", "Product", same ? "ok" : "fail",
      same ? `${lc.product_name} (${lc.product_code}).` : `The request sent ${String(payload.productName ?? "-")} (${String(payload.productCode ?? "-")}), not the template's ${lc.product_name} (${lc.product_code}). Use Re-send.`,
    );
  } else {
    add("product", "Product", "warn", productNotSetWarning(lc)!);
  }
  add(
    "approval_status", "Approval status", payload.approvalStatus === "Approved Promotional" ? "ok" : "fail",
    payload.approvalStatus === "Approved Promotional" ? "Approved Promotional: the only status Salesforce stores." : `"${String(payload.approvalStatus)}": Salesforce ignores everything but "Approved Promotional".`,
  );

  // The rep fields (picklists with their options) travel in the request as well as in the file.
  const expectedFields = buildCrmTemplateFile(lc).fields;
  if (expectedFields.length > 0) {
    const sentFields = payload.fields;
    if (sentFields === undefined) {
      add("rep_fields", "Picklists and rep fields in the request", "warn", "No fields list was sent: Salesforce only learns the options from the template file at assetUrl. Use Re-send to include it.");
    } else {
      const same = JSON.stringify(sentFields) === JSON.stringify(expectedFields);
      add(
        "rep_fields", "Picklists and rep fields in the request", same ? "ok" : "fail",
        same ? `${expectedFields.length} field(s) sent with their options, the same as in the template file.` : "The fields sent differ from the template's fields now. Use Re-send.",
      );
    }
  }

  // 2. The template file link and the file itself.
  const assetUrl = typeof payload.assetUrl === "string" ? payload.assetUrl : "";
  let fileText: string | null = null;
  if (!assetUrl) {
    add("file_link", "Template file link", "fail", "No assetUrl was sent: Salesforce and the iPad have no file to verify, only the plain bodyText.");
  } else {
    const token = parseTemplateFileToken(assetUrl.split("/").pop() ?? "");
    const problems = [
      assetUrl.length > SALESFORCE_ASSET_URL_MAX_LENGTH ? `${assetUrl.length} characters, over Salesforce's ${SALESFORCE_ASSET_URL_MAX_LENGTH}` : null,
      !token || token.tenantId !== tenantId || token.lifecycleId !== lc.id ? "the link's token is not this template's" : null,
    ].filter(Boolean);
    const insecure = !assetUrl.startsWith("https://");
    add(
      "file_link", "Template file link", problems.length > 0 ? "fail" : insecure ? "warn" : "ok",
      problems.length > 0
        ? `${assetUrl}: ${problems.join("; ")}.`
        : insecure ? `${assetUrl.length} characters, signed for this template, but not https: Salesforce and the iPad cannot rely on it. Set PUBLIC_BASE_URL to the public https address and Re-send.`
        : `${assetUrl.length} characters, https, signed for this template.`,
    );
    try {
      const driver = await getStorageDriver(tenantId, tdb);
      const bytes = await driver.read(templateFileKey(tenantId, lc.cms_document_id ?? "", lc.version, String(payload.contentHash ?? "")));
      fileText = bytes.toString("utf8");
      const hash = crypto.createHash("sha256").update(bytes).digest("hex");
      add(
        "file_hash", "Template file and its hash", hash === payload.contentHash ? "ok" : "fail",
        hash === payload.contentHash ? "The stored file hashes to the contentHash that was sent: the iPad's and Salesforce's integrity checks will pass." : `The stored file hashes to ${hash.slice(0, 12)}…, not the contentHash sent (${String(payload.contentHash).slice(0, 12)}…).`,
      );
    } catch {
      add("file_hash", "Template file and its hash", "fail", "The template file is not in storage, so the link at assetUrl answers 404. Use Re-send to write it again.");
    }
  }

  // 3. The documents: either written into the body (no ids sent) or sent as ids with the links in the file.
  const docs = await loadTemplateDocuments(tdb, lc);
  const sentIds = Array.isArray(payload.allowedContentCmsDocumentIds) ? (payload.allowedContentCmsDocumentIds as string[]) : [];
  const placed = extractTokens([lc.subject_snapshot, lc.body_html_snapshot]).includes(ATTACHMENTS_TOKEN);
  const bodyText = typeof payload.bodyText === "string" ? payload.bodyText : "";
  const tokenInBody = /\{\{\s*attachments\s*\}\}/i.test(bodyText);
  const linksInBody = placed && docs.numbers.length > 0 && !tokenInBody;
  const expectedUrls = linksInBody || (placed && docs.numbers.length > 0)
    ? await predictTemplateDocumentUrls(tdb, tenantId, lc, docs, baseUrl)
    : {};

  if (docs.numbers.length > 0 && !placed) {
    // The email has no place for its documents: nothing is attached, and no id must be sent (an id without a link would
    // make Salesforce fall back to the storage address).
    add("placement", "Where the documents appear", "warn", `The template has ${docs.numbers.length} document(s) but no {{attachments}} in its text, so the email attaches nothing. Add the Attached documents element and publish a new version if the doctor should get them.`);
    add(
      "documents", "Documents sent", sentIds.length === 0 ? "ok" : "fail",
      sentIds.length === 0 ? "No document ids are sent: the email places none, so Salesforce has nothing to attach." : `${JSON.stringify(sentIds)} was sent as attachment ids although the email has no place for them; Salesforce would build their links from the storage address. Use Re-send.`,
    );
  } else if (linksInBody) {
    // The documents are in the email body itself: every label and link is there, main first, and no id is sent.
    const lines = docs.numbers.map((n) => `${docs.titles[n] ?? n}: `);
    const missingInBody = docs.numbers.filter((n, i) => !bodyText.includes(lines[i]) || !bodyText.includes(expectedUrls[n] ?? "\u0000"));
    const orderOk = (() => {
      let at = -1;
      for (const n of docs.numbers) {
        const i = bodyText.indexOf(expectedUrls[n] ?? "\u0000");
        if (i <= at) return false;
        at = i;
      }
      return true;
    })();
    add(
      "placement", "Document links in the email body", missingInBody.length === 0 && orderOk ? "ok" : "fail",
      missingInBody.length === 0 && orderOk
        ? `${docs.numbers.length} labelled link(s) are written into the body, the main document first; Salesforce only has to send it.`
        : `${missingInBody.length ? `Not in the body: ${missingInBody.join(", ")}. ` : ""}${!orderOk ? "The links are not in the template's order. " : ""}Use Re-send.`,
    );
    add(
      "documents", "Documents sent", sentIds.length === 0 ? "ok" : "warn",
      sentIds.length === 0 ? "No document ids are sent: nothing for Salesforce to attach or drop." : `The links are in the body, but ${JSON.stringify(sentIds)} was also sent as attachment ids.`,
    );
    // The HTML version: each document is its label only, the address is in the href.
    const sentHtml = typeof payload.bodyHtml === "string" ? payload.bodyHtml : "";
    if (lc.theme_id || lc.render_engine === "design") {
      /* a themed or design email is checked below, against its frozen artefact */
    } else if (!sentHtml) {
      add("body_html", "HTML version of the body", "warn", "No bodyHtml was sent: Salesforce can only send the plain text, where each document shows its web address after the label. Re-send to include it.");
    } else {
      const links = docs.numbers.map((n) => ({ label: docs.titles[n] ?? n, url: expectedUrls[n] ?? "" }));
      const visible = sentHtml.replace(/<a href="[^"]*">/g, "<a>").replace(/<[^>]+>/g, "");
      const showsAddress = links.some((l) => l.url && visible.includes(l.url));
      const same = sentHtml === renderBodyHtml(bodyText, links);
      add(
        "body_html", "HTML version of the body", same && !showsAddress ? "ok" : "fail",
        same && !showsAddress
          ? "Each document is its label only, linked to its preview page; the address is not shown in the text."
          : `${!same ? "bodyHtml differs from the approved bodyText. " : ""}${showsAddress ? "A web address is visible in the text. " : ""}Use Re-send.`,
      );
    }
  } else {
    const sameIds = JSON.stringify(sentIds) === JSON.stringify(docs.numbers);
    add(
      "documents", "Documents sent", sameIds ? "ok" : "fail",
      sameIds
        ? docs.numbers.length > 0 ? `${docs.numbers.length} document(s), the main one first: ${docs.numbers.join(", ")}.` : "The template has no documents."
        : `Sent ${JSON.stringify(sentIds)}, but the template's documents are ${JSON.stringify(docs.numbers)}. Use Re-send.`,
    );
    if (docs.numbers.length > 0) {
      add("placement", "Where the documents appear", tokenInBody ? "ok" : "fail", tokenInBody ? "{{attachments}} is in the bodyText Salesforce received." : "{{attachments}} is missing from the bodyText that was sent.");
    }
  }

  // The branded look: what was sent is exactly the frozen artefact of this template — the theme's email, or the
  // compiled design (migration 170) — and it is fit to send.
  const theme = getTheme(lc.theme_id);
  const designLook = !theme && lc.render_engine === "design";
  if (theme || designLook) {
    const lookName = theme ? `${theme.name} look` : "Designed look";
    const sentHtml = typeof payload.bodyHtml === "string" ? payload.bodyHtml : "";
    const brandUrls = await brandUrlsFor(tdb, tenantId, lc, false);
    const expected = buildCrmTemplateFile(lc, { documents: { ...docs, urls: expectedUrls, inline: docs.inline }, assetBaseUrl: baseUrl, brandAssetUrls: brandUrls }).bodyHtml ?? "";
    if (!sentHtml) {
      add("body_html", lookName, "fail", "No bodyHtml was sent, so the email goes out in the plain layout. Use Re-send.");
    } else {
      const issues = theme ? themedEmailIssues(lc.body_html_snapshot, sentHtml) : [];
      const same = sentHtml === expected;
      // With the documents sent as ids the element must still be in the HTML, else Salesforce has nothing to fill.
      const idsWithoutElement = docs.numbers.length > 0 && docs.inline !== true && !/\{\{\s*attachments\s*\}\}/i.test(sentHtml);
      // An address that is not HTTPS is a setting to fix, not a defect of the email itself.
      const defects = issues.filter((i) => i.key !== "images");
      const insecure = issues.some((i) => i.key === "images");
      const documentsNote = docs.numbers.length === 0
        ? "no documents"
        : docs.inline === true ? "documents shown as labels" : "the Attached documents element kept for Salesforce to fill with the documents the rep picks";
      add(
        "body_html", lookName, !same || defects.length > 0 || idsWithoutElement ? "fail" : insecure ? "warn" : "ok",
        same && issues.length === 0 && !idsWithoutElement
          ? `The email is sent as designed: ${Math.round(Buffer.byteLength(sentHtml, "utf8") / 1024)} KB, ${documentsNote}, no address visible.`
          : `${!same ? "bodyHtml is not the frozen email of this template (the template or the links changed). " : ""}${idsWithoutElement ? "The documents are sent as ids but {{attachments}} is missing from the bodyHtml that was sent. " : ""}${issues.map((i) => i.message).join(" ")} Use Re-send.`,
      );
    }
  }

  // The pictures of the branded email: in the tenant's S3 under brand/, readable by anyone (the CMS cannot grant that).
  if (theme && typeof payload.bodyHtml === "string" && payload.bodyHtml) {
    const brandUrls = await brandUrlsFor(tdb, tenantId, lc, false);
    const driver = brandUrls ? await driverForBrandProbe(tenantId, tdb) : null;
    if (!brandUrls || !driver) {
      add("brand_images", "Brand pictures", "warn", "The pictures are loaded from the CMS's own address, not from S3 (the tenant has no S3 storage, or the copy failed). The email then depends on the CMS being reachable when it is opened.");
    } else {
      const probes = await probeBrandAssets(driver, brandUrls);
      const missing = probes.filter((p) => !p.inBucket).map((p) => p.file);
      const blocked = probes.filter((p) => p.inBucket && p.publicStatus === 403).map((p) => p.file);
      const unreachable = probes.filter((p) => p.inBucket && p.publicStatus !== 200 && p.publicStatus !== 403).map((p) => p.file);
      const prefix = new URL(Object.values(brandUrls)[0]).pathname.replace(/[^/]*$/, "").replace(/^\//, "");
      add(
        "brand_images", "Brand pictures",
        missing.length > 0 || blocked.length > 0 ? "fail" : unreachable.length > 0 ? "warn" : "ok",
        missing.length > 0
          ? `Not in the bucket yet: ${missing.join(", ")}. Use Re-send to copy them.`
          : blocked.length > 0
            ? `S3 refuses public reads of ${prefix}* (HTTP 403), so doctors' mail apps cannot show the pictures. Ask whoever manages the bucket to allow s3:GetObject on ${prefix}* for everyone.`
            : unreachable.length > 0
              ? `Could not reach ${unreachable.join(", ")} from here (the bucket or network may be blocking this check).`
              : `${probes.length} picture(s) are in S3 under ${prefix} and readable by anyone.`,
      );
    }
  }

  // 4. What the file lists, and each preview link.
  const host = (() => { try { return new URL(baseUrl).host; } catch { return ""; } })();
  const checkLinks = async (urls: Array<{ id: string; url: string }>) => {
    const verdicts = await Promise.all(urls.map(async (a) => ({ id: a.id, v: await diagnoseViewLink(rawDb, tenantId, a.url, host) })));
    const failed = verdicts.filter((x) => !x.v.ok);
    add(
      "preview_links", "Preview links open", failed.length === 0 ? "ok" : "fail",
      failed.length === 0 ? `All ${verdicts.length} preview link(s) open the CMS viewer.` : failed.map((x) => `${x.id}: ${x.v.message}`).join(" "),
    );
  };
  if (fileText) {
    try {
      const file = JSON.parse(fileText) as { subject?: string; bodyText?: string; attachments?: Array<{ cmsDocumentId: string; url?: string; main?: boolean }> };
      add(
        "file_text", "File text matches the request body", file.subject === payload.subject && file.bodyText === payload.bodyText ? "ok" : "fail",
        file.subject === payload.subject && file.bodyText === payload.bodyText ? "Subject and bodyText are the same in the file and in the request body." : "The file and the request body carry different text.",
      );
      if (linksInBody) {
        await checkLinks(docs.numbers.filter((n) => expectedUrls[n]).map((n) => ({ id: n, url: expectedUrls[n] })));
      } else if (placed && docs.numbers.length > 0) {
        const listed = file.attachments ?? [];
        const order = JSON.stringify(listed.map((a) => a.cmsDocumentId)) === JSON.stringify(docs.numbers);
        const noUrl = listed.filter((a) => !a.url).map((a) => a.cmsDocumentId);
        add(
          "file_attachments", "Documents listed in the file", order && noUrl.length === 0 ? "ok" : "fail",
          order && noUrl.length === 0
            ? `${listed.length} attachment(s) with a preview link each${listed[0]?.main ? ", the first marked main" : ""}.`
            : `${!order ? `The file lists ${JSON.stringify(listed.map((a) => a.cmsDocumentId))}, expected ${JSON.stringify(docs.numbers)}. ` : ""}${noUrl.length ? `No preview link for ${noUrl.join(", ")} (publish without a public address?).` : ""}`,
        );
        await checkLinks(listed.filter((a) => a.url).map((a) => ({ id: a.cmsDocumentId, url: a.url! })));
        // The request itself carries the same list, so Salesforce opens a document only through its CMS preview link
        // and never needs the storage address that its id resolves to.
        const sentList = payload.attachments;
        const sameList = JSON.stringify(sentList) === JSON.stringify(listed);
        add(
          "payload_attachments", "Preview links in the request", sentList === undefined ? "warn" : sameList ? "ok" : "fail",
          sentList === undefined
            ? "The request sent only document ids, no preview links: a document without its link can only come from its storage address. Use Re-send to include them."
            : sameList
              ? `${listed.length} document(s) sent with their CMS preview link, the same as in the template file.`
              : "The documents and links in the request differ from the template file. Use Re-send.",
        );
      }
    } catch {
      add("file_text", "File text matches the request body", "fail", "The stored template file is not valid JSON.");
    }
  }

  // 5. Merge fields, what was distributed, and what Salesforce answered.
  const bad = unsupportedSnapshotTokens(lc);
  add("merge_fields", "Merge fields", bad.length === 0 ? "ok" : "fail", bad.length === 0 ? "Every {{field}} is one Salesforce fills, a rep field, or the document list." : unsupportedTokensMessage(bad));
  // What was sent must not name a storage address: the text, the HTML and the subject a doctor receives.
  const sentStorage = findStorageAddresses([payload.subject, payload.bodyText, payload.bodyHtml].filter((v) => typeof v === "string").join("\n"));
  add(
    "storage_address", "No storage address in what was sent", sentStorage.length === 0 ? "ok" : "fail",
    sentStorage.length === 0
      ? "The subject, text and HTML name no storage address (brand pictures are not counted)."
      : `The request names a storage address (${describeStorageAddresses(sentStorage)}). A doctor would open it outside the CMS. Remove it and Re-send.`,
  );
  if (docs.numbers.length > 0 && docs.inline !== true && tokenInBody) {
    add("id_mode_links", "Documents sent as ids", ...idModeLinksCheck(isSalesforcePreviewLinksEnabled(await getCrmOAuthSettings(tdb))));
  }
  const readiness = await evaluatePublishReadiness(tdb, tenantId, lc, Date.now(), { baseUrl });
  const inCrm = readiness.checks.find((c) => c.key === "documents_in_crm");
  if (inCrm) checks.push(inCrm);
  add(
    "salesforce_answer", "What Salesforce answered", lc.crm_publish_warning ? "fail" : lc.crm_publish_response ? "ok" : "warn",
    lc.crm_publish_warning ?? (lc.crm_publish_response ? "Salesforce answered without a warning." : "No answer is stored (published before it was kept); Re-send to capture it."),
  );
  return checks;
}

/**
 * Send an already published template to Salesforce again, as the same version, so that Salesforce rebuilds what it
 * derived from it. This is what fixes a template whose documents reached Salesforce AFTER it did: the receiver drops
 * document ids it does not know, and only a new push links the ones that exist now. The template's wording, version
 * and approval do not change and it stays published; only Salesforce's copy is refreshed. A failure leaves the
 * published template as it was.
 */
export async function resyncPublishedTemplate(
  rawDb: Db,
  opts: { lifecycleId: number; tenantId: number; actorId?: number | null; actorIp?: string | null; baseUrl?: string | null; /** See publishApprovedTemplateToCrm. */ allowPrivateBaseUrl?: boolean },
): Promise<CrmEmailTemplateLifecycle> {
  const tdb = getTenantDb(rawDb, opts.tenantId);
  const lc = await tdb.get<CrmEmailTemplateLifecycle>(
    "SELECT * FROM crm_email_template_lifecycle WHERE id = ? AND tenant_id = ?",
    [opts.lifecycleId, opts.tenantId],
  );
  if (!lc) throw new CrmEmailTemplateServiceError("lifecycle_not_found");
  assertPublicPublishUrl(opts.baseUrl, opts.allowPrivateBaseUrl);
  if (lc.crm_status !== "published") {
    throw new CrmEmailTemplateServiceError("not_approved", `Only a published template can be sent again (status is '${lc.crm_status}').`);
  }
  if (lc.valid_until && Date.now() > parseUtcMs(lc.valid_until)) {
    throw new CrmEmailTemplateServiceError("already_expired", "This approval has expired.");
  }
  assertPromotional(lc.content_type);
  const missing = missingCrmMetadataFields(lc);
  if (missing.length > 0) {
    throw new CrmEmailTemplateServiceError("publish_metadata_missing", `CRM metadata missing: ${missing.join(", ")}.`, { missingFields: missing });
  }
  // Migration 169: a Re-send sends the signed bytes too, and never a withdrawn document.
  if (lc.render_frozen && lc.approved_render_hash && lc.approved_render_hash !== lc.render_hash) {
    throw new CrmEmailTemplateServiceError(
      "render_changed",
      "The email changed after it was approved: the approver signed a different HTML. Reopen the template and approve it again.",
    );
  }
  assertApprovalBinding(lc);
  await assertSendableContent(tdb, lc, "re-send");
  await assertTemplateDocumentsEligible(tdb, lc, "re-send");
  const approvalCode = await assertApprovalCode(tdb, lc, "re-send");

  const documents = await loadTemplateDocuments(tdb, lc);
  // The pictures of a branded email go to the tenant's S3 (brand/); without S3 the email links to the CMS's own address.
  const brandAssetUrls = await brandUrlsFor(tdb, opts.tenantId, lc, true);
  let file = buildCrmTemplateFile(lc, { documents, assetBaseUrl: opts.baseUrl, brandAssetUrls, approvalCode });
  if (opts.baseUrl && file.placesDocuments) {
    documents.urls = await templateDocumentLinks(tdb, opts.tenantId, lc, opts.baseUrl);
    file = buildCrmTemplateFile(lc, { documents, assetBaseUrl: opts.baseUrl, brandAssetUrls, approvalCode });
  }
  const { assetUrl, assetKey } = await uploadCrmTemplateFile(tdb, opts.tenantId, lc, file, opts.baseUrl ?? null);
  const { payload, target } = crmPushFor(lc, buildCrmPayload(lc, file, { assetUrl, countryNames: await countryNamesOf(tdb, lc) }));
  // A new key: Salesforce may treat a repeated one as the same request and skip the work this is for.
  const pushed = await pushTemplateToCrm(tdb, payload, `crm-etl-${opts.tenantId}-${lc.id}-v${lc.version}-resync-${Date.now()}`, { requireId: true, target });

  const now = new Date().toISOString().replace("T", " ").slice(0, 19);
  await tdb.run(
    `UPDATE crm_email_template_lifecycle
        SET crm_last_sync_at = ?, crm_publish_error = NULL, updated_at = ?,
            crm_template_id = COALESCE(?, crm_template_id),
            asset_url = ?, asset_key = ?, content_hash = ?,
            crm_publish_payload = ?, crm_publish_response = ?, crm_publish_warning = ?
      WHERE id = ? AND tenant_id = ? AND crm_status = 'published'`,
    [
      now, now, pushed.crmTemplateId, assetUrl, assetKey, file.hash,
      JSON.stringify(payload), pushed.responseBody || null, salesforcePublishWarning(pushed.message),
      lc.id, opts.tenantId,
    ],
  );
  await writeAudit(rawDb, {
    actorId: opts.actorId ?? null,
    actorType: "user",
    action: "crm_email_template.resynced",
    targetType: "crm_email_template_lifecycle",
    targetId: lc.id,
    after: { crmTemplateId: pushed.crmTemplateId, contentHash: file.hash, warning: salesforcePublishWarning(pushed.message) },
    ipAddress: opts.actorIp ?? null,
    module: "crm_email_templates",
    tenantId: opts.tenantId,
  });
  return (await getCrmTemplateLifecycle(tdb, lc.id, opts.tenantId))!;
}

export async function publishApprovedTemplateToCrm(
  rawDb: Db,
  opts: {
    lifecycleId: number;
    tenantId: number;
    actorId?: number | null;
    actorIp?: string | null;
    /** Public origin of this CMS, for the template file link (see resolvePublicBaseUrl). */
    baseUrl?: string | null;
    /** Publish from a private or http address anyway (default: CRM_ALLOW_PRIVATE_PUBLISH_URL). */
    allowPrivateBaseUrl?: boolean;
  },
): Promise<CrmEmailTemplateLifecycle> {
  const tdb = getTenantDb(rawDb, opts.tenantId);

  const lc = await tdb.get<CrmEmailTemplateLifecycle>(
    "SELECT * FROM crm_email_template_lifecycle WHERE id = ? AND tenant_id = ?",
    [opts.lifecycleId, opts.tenantId],
  );
  if (!lc) throw new CrmEmailTemplateServiceError("lifecycle_not_found");
  if (lc.crm_status !== "approved" && lc.crm_status !== "publish_failed") {
    throw new CrmEmailTemplateServiceError(
      "not_approved",
      `Cannot publish — current status is '${lc.crm_status}'.`,
    );
  }

  // Expiry / validity window, evaluated in explicit UTC.
  if (lc.valid_until) {
    if (Date.now() > parseUtcMs(lc.valid_until)) {
      await tdb.run(
        `UPDATE crm_email_template_lifecycle SET crm_status = 'expired', updated_at = to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS') WHERE id = ?`,
        [opts.lifecycleId],
      );
      throw new CrmEmailTemplateServiceError("already_expired", "This approval has expired.");
    }
  }
  if (lc.valid_from) {
    const validFromUtcMs = parseUtcMs(lc.valid_from);
    if (Date.now() < validFromUtcMs) {
      throw new CrmEmailTemplateServiceError(
        "template_not_yet_valid",
        `This template is not yet valid for publishing: valid from ${lc.valid_from} UTC (in ${describeTimeUntil(validFromUtcMs)}).`,
      );
    }
  }

  assertPromotional(lc.content_type);

  // A schemaVersion 2 file would make sends fail until the iPad and Salesforce understand it.
  const publishSettings = await getCrmOAuthSettings(tdb);
  if (templateNeedsRichFormat(lc, isInlineDocumentLinksEnabled(publishSettings)) && !isRichTemplatesEnabled(publishSettings)) {
    throw new CrmEmailTemplateServiceError("rich_templates_not_enabled", RICH_TEMPLATES_MESSAGE);
  }

  // Never push placeholder brand / SKU / MLR values to a regulated CRM.
  const missing = missingCrmMetadataFields(lc);
  if (missing.length > 0) {
    throw new CrmEmailTemplateServiceError(
      "publish_metadata_missing",
      `Cannot publish — CRM metadata missing: ${missing.join(", ")}. Resubmit the template with the CRM details.`,
      { missingFields: missing },
    );
  }

  const crmSettings = await getCrmOAuthSettings(tdb);
  if (!crmSettings || !isCrmOAuthReady(crmSettings, "email_template")) {
    throw new CrmEmailTemplateServiceError(
      "crm_not_configured",
      "Salesforce CRM is not configured for this tenant.",
    );
  }
  // A local address must never reach a shared Salesforce org: nothing there could download the file or open a document.
  assertPublicPublishUrl(opts.baseUrl, opts.allowPrivateBaseUrl);

  // Migration 169: what goes out must be what was signed, and its documents must still be sendable.
  if (lc.render_frozen && lc.approved_render_hash && lc.approved_render_hash !== lc.render_hash) {
    throw new CrmEmailTemplateServiceError(
      "render_changed",
      "The email changed after it was approved: the approver signed a different HTML. Reopen the template and approve it again.",
    );
  }
  assertApprovalBinding(lc);
  await assertSendableContent(tdb, lc, "publish");
  await assertTemplateDocumentsEligible(tdb, lc, "publish");
  const approvalCode = await assertApprovalCode(tdb, lc, "publish");

  const idempotencyKey =
    lc.publish_idempotency_key ??
    `crm-etl-${opts.tenantId}-${opts.lifecycleId}-v${lc.version}`;

  await tdb.run(
    `UPDATE crm_email_template_lifecycle
     SET crm_publish_attempts = crm_publish_attempts + 1,
         publish_idempotency_key = ?,
         updated_at = to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
     WHERE id = ?`,
    [idempotencyKey, opts.lifecycleId],
  );

  // STEP 1 — upload the template file and call Salesforce. Do NOT touch the
  // published/superseded rows yet.
  const documents = await loadTemplateDocuments(tdb, lc);
  // The pictures of a branded email go to the tenant's S3 (brand/); without S3 the email links to the CMS's own address.
  const brandAssetUrls = await brandUrlsFor(tdb, opts.tenantId, lc, true);
  let file = buildCrmTemplateFile(lc, { documents, assetBaseUrl: opts.baseUrl, brandAssetUrls, approvalCode });
  let crmTemplateId: string | null = null;
  let crmResponse: { responseBody: string; message: string | null } = { responseBody: "", message: null };
  let assetUrl: string | null = null;
  let assetKey: string | null = null;
  try {
    // Where the template places its documents, each gets a permanent preview link on this application's address,
    // written into the file the iPad downloads: the doctor's click opens the CMS viewer, no call per email needed.
    if (opts.baseUrl && file.placesDocuments) {
      documents.urls = await templateDocumentLinks(tdb, opts.tenantId, lc, opts.baseUrl);
      file = buildCrmTemplateFile(lc, { documents, assetBaseUrl: opts.baseUrl, brandAssetUrls, approvalCode });
    }
    ({ assetUrl, assetKey } = await uploadCrmTemplateFile(tdb, opts.tenantId, lc, file, opts.baseUrl ?? null));
    const { payload, target } = crmPushFor(lc, buildCrmPayload(lc, file, { assetUrl, countryNames: await countryNamesOf(tdb, lc) }));
    // Keep exactly what is about to be sent, so a test or an audit can read it back (also when Salesforce refuses it).
    await tdb.run("UPDATE crm_email_template_lifecycle SET crm_publish_payload = ? WHERE id = ? AND tenant_id = ?", [
      JSON.stringify(payload),
      opts.lifecycleId,
      opts.tenantId,
    ]);
    const pushed = await pushTemplateToCrm(tdb, payload, idempotencyKey, { requireId: true, target });
    crmTemplateId = pushed.crmTemplateId;
    crmResponse = { responseBody: pushed.responseBody, message: pushed.message };
  } catch (err) {
    if (err instanceof CrmEmailTemplateServiceError && err.code === "crm_not_configured") {
      throw err;
    }
    const details = (err as CrmEmailTemplateServiceError).details as
      | { dbError?: string }
      | undefined;
    const msg = err instanceof Error ? err.message : String(err);
    await tdb.run(
      `UPDATE crm_email_template_lifecycle
       SET crm_status = 'publish_failed', crm_publish_error = ?,
           updated_at = to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')
       WHERE id = ?`,
      [(details?.dbError ?? msg).slice(0, 500), opts.lifecycleId],
    );
    if (err instanceof CrmEmailTemplateServiceError) throw err;
    logger.error({ err, lifecycleId: opts.lifecycleId }, "CRM email template publish failed");
    throw new CrmEmailTemplateServiceError("crm_publish_failed", msg);
  }

  // STEP 2 — Salesforce accepted. Supersede the previous published row and mark
  // this one published in ONE transaction. If this fails Salesforce already has
  // the template, so do NOT mark publish_failed.
  const now = new Date().toISOString().replace("T", " ").slice(0, 19);
  const STATE_CHANGED = Symbol("publish_state_changed");
  try {
    await withTransaction(async (txDb) => {
      const txTdb = getTenantDb(txDb, opts.tenantId);
      await txTdb.run(
        `UPDATE crm_email_template_lifecycle
         SET crm_status = 'superseded', updated_at = ?
         WHERE tenant_id = ? AND email_template_key = ? AND id <> ? AND crm_status = 'published'`,
        [now, opts.tenantId, lc.email_template_key, opts.lifecycleId],
      );
      // Only a row that is still approved / publish_failed may become published:
      // a withdraw, reject or expiry that landed while Salesforce was being
      // called must win. Rolling back also undoes the supersede above.
      const marked = await txTdb.get<{ id: number }>(
        `UPDATE crm_email_template_lifecycle
         SET crm_status = 'published', crm_template_id = ?, crm_published_at = ?,
             crm_last_sync_at = ?, crm_publish_error = NULL, updated_at = ?,
             asset_url = ?, asset_key = ?, content_hash = ?,
             crm_publish_response = ?, crm_publish_warning = ?
         WHERE id = ? AND tenant_id = ? AND crm_status IN ('approved', 'publish_failed')
         RETURNING id`,
        [
          crmTemplateId, now, now, now, assetUrl, assetKey, file.hash,
          crmResponse.responseBody || null, salesforcePublishWarning(crmResponse.message),
          opts.lifecycleId, opts.tenantId,
        ],
      );
      if (!marked) throw STATE_CHANGED;
    });
  } catch (txErr) {
    if (txErr === STATE_CHANGED) {
      const current = await tdb.get<{ crm_status: string }>(
        "SELECT crm_status FROM crm_email_template_lifecycle WHERE id = ? AND tenant_id = ?",
        [opts.lifecycleId, opts.tenantId],
      );
      logger.error(
        { lifecycleId: opts.lifecycleId, tenantId: opts.tenantId, crmTemplateId, currentStatus: current?.crm_status },
        "CRITICAL: Salesforce accepted the template but the CMS row changed state during publish; row left unchanged",
      );
      // Salesforce now holds a live template the CMS no longer wants live: retract it.
      if (current?.crm_status === "withdrawn" || current?.crm_status === "expired") {
        try {
          await pushLifecycleStatusToCrm(
            tdb,
            lc,
            current.crm_status === "expired" ? "Expired" : "Withdrawn",
          );
        } catch (retractErr) {
          logger.error(
            { err: retractErr, lifecycleId: opts.lifecycleId },
            "CRITICAL: could not retract the template from Salesforce after a publish/withdraw race — retract it manually",
          );
        }
      }
      throw new CrmEmailTemplateServiceError(
        "publish_state_changed",
        `The template changed state (now '${current?.crm_status ?? "unknown"}') while publishing; it was not marked published.`,
        { crmTemplateId, currentStatus: current?.crm_status ?? null },
      );
    }
    logger.error(
      { err: txErr, lifecycleId: opts.lifecycleId, crmTemplateId },
      "CRITICAL: Salesforce published template successfully (2xx), but database bookkeeping transaction failed to commit",
    );
    throw new CrmEmailTemplateServiceError(
      "publish_bookkeeping_failed",
      "Salesforce accepted publish, but local database transaction failed to record published state.",
      { crmTemplateId, error: txErr instanceof Error ? txErr.message : String(txErr) },
    );
  }
  // G2: the live template replaces the staged test copy; the outbox withdraws it.
  if (lc.crm_staged_at && !lc.crm_unstaged_at) {
    const { unstageTemplate } = await import("./crmEmailStaging.js");
    await unstageTemplate(tdb, lc, "published");
  }
  // The Publishing dashboards: this version is live on the email channel, the one it replaced is not.
  await mirrorPublications(tdb, lc.email_template_key, opts.actorId ?? null);

  try {
    await writeAudit(rawDb, {
      actorId: opts.actorId ?? null,
      actorType: opts.actorId ? "user" : "system",
      action: "crm_email_template.published",
      targetType: "crm_email_template_lifecycle",
      targetId: opts.lifecycleId,
      after: { crmTemplateId, status: "published", contentHash: file.hash, hasAssetUrl: !!assetUrl },
      ipAddress: opts.actorIp ?? null,
      module: "crm_email_templates",
      tenantId: opts.tenantId,
    });
  } catch (auditErr) {
    logger.error(
      { err: auditErr, lifecycleId: opts.lifecycleId },
      "crmEmailTemplates: audit write failed after publish",
    );
  }

  const updated = await tdb.get<CrmEmailTemplateLifecycle>(
    "SELECT * FROM crm_email_template_lifecycle WHERE id = ?",
    [opts.lifecycleId],
  );
  return updated!;
}

// ---------------------------------------------------------------------------
// Withdraw a published template from CRM
// ---------------------------------------------------------------------------

export async function withdrawCrmTemplate(
  tdb: TenantDb,
  opts: {
    lifecycleId: number;
    tenantId: number;
    withdrawnBy: number;
    reason?: string | null;
    actorIp?: string | null;
    /** Don't wait for Salesforce (CRM unreachable): the withdrawal is queued and delivered with retries (P0-4). */
    localOnly?: boolean;
  },
): Promise<CrmEmailTemplateLifecycle> {
  const lc = await tdb.get<CrmEmailTemplateLifecycle>(
    "SELECT * FROM crm_email_template_lifecycle WHERE id = ? AND tenant_id = ?",
    [opts.lifecycleId, opts.tenantId],
  );
  if (!lc) throw new CrmEmailTemplateServiceError("lifecycle_not_found");
  // P0-4: a failed publish may still have reached Salesforce, so it can (and must be able to) be withdrawn too.
  if (lc.crm_status !== "published" && lc.crm_status !== "approved" && lc.crm_status !== "publish_failed") {
    throw new CrmEmailTemplateServiceError(
      "already_withdrawn",
      `Cannot withdraw — status is '${lc.crm_status}'.`,
    );
  }

  // A published template is live on the iPads: Salesforce must be told first,
  // otherwise reps could keep sending it. Fail closed if the CRM call fails.
  let crmNotified = false;
  if (lc.crm_status === "published" && !opts.localOnly) {
    await pushLifecycleStatusToCrm(tdb, lc, "Withdrawn");
    crmNotified = true;
  }
  const mayBeInCrm = lc.crm_status === "published" || lc.crm_status === "publish_failed";

  const now = new Date().toISOString().replace("T", " ").slice(0, 19);
  // Conditional: a concurrent publish / expiry / withdraw must not be overwritten.
  const withdrawnRow = await tdb.get<{ id: number }>(
    `UPDATE crm_email_template_lifecycle
     SET crm_status = 'withdrawn', withdrawn_by = ?, withdrawn_at = ?,
         withdrawal_reason = ?, crm_last_sync_at = CASE WHEN ? THEN ? ELSE crm_last_sync_at END,
         updated_at = ?
     WHERE id = ? AND tenant_id = ? AND crm_status = ?
     RETURNING id`,
    [opts.withdrawnBy, now, opts.reason ?? null, crmNotified, now, now, opts.lifecycleId, opts.tenantId, lc.crm_status],
  );
  if (!withdrawnRow) {
    throw new CrmEmailTemplateServiceError(
      "already_withdrawn",
      "The template changed state while it was being withdrawn; reload and try again.",
    );
  }
  // P0-4: what the CRM was told is recorded; what it was not told yet is queued and retried until it is.
  if (mayBeInCrm) await enqueueCrmStatus(tdb, lc.id, "Withdrawn", opts.reason ?? null, { delivered: crmNotified });
  await mirrorPublications(tdb, lc.email_template_key, opts.withdrawnBy);
  // G2: a staged test copy goes too.
  if (lc.crm_staged_at && !lc.crm_unstaged_at) {
    const { unstageTemplate } = await import("./crmEmailStaging.js");
    await unstageTemplate(tdb, lc, "withdrawn");
  }

  await writeAudit(rawDb, {
    actorId: opts.withdrawnBy,
    actorType: "user",
    action: "crm_email_template.withdrawn",
    targetType: "crm_email_template_lifecycle",
    targetId: opts.lifecycleId,
    after: { status: "withdrawn", reason: opts.reason, crmNotified },
    ipAddress: opts.actorIp ?? null,
    module: "crm_email_templates",
    tenantId: opts.tenantId,
  });

  const updated = await tdb.get<CrmEmailTemplateLifecycle>(
    "SELECT * FROM crm_email_template_lifecycle WHERE id = ?",
    [opts.lifecycleId],
  );
  return updated!;
}

// ---------------------------------------------------------------------------
// Query helpers
// ---------------------------------------------------------------------------

/** The value of "not set" in a facet filter (no brand, no product, no type): the same one the screens use. */
export const FACET_NONE = "__none__";

/** The list filters of the CRM Email screen: any of the chosen brands, products and distribution types. */
export interface CrmTemplateFacetFilter {
  /** Brand names; FACET_NONE = templates without a brand. */
  brands?: string[];
  /** Product ids as text; FACET_NONE = templates without a product (made before products). */
  productIds?: string[];
  /** promotional | non_promotional; FACET_NONE = no type recorded. */
  types?: string[];
}

/** `col IN (...)`, plus "unset" when FACET_NONE is chosen. Empty list = no condition. */
function facetCondition(col: string, values: string[] | undefined, numeric = false): { sql: string; params: unknown[] } | null {
  if (!values || values.length === 0) return null;
  const real = values.filter((v) => v !== FACET_NONE).filter((v) => !numeric || /^\d+$/.test(v));
  const parts: string[] = [];
  const params: unknown[] = [];
  if (real.length > 0) {
    parts.push(`${col} IN (${real.map(() => "?").join(",")})`);
    params.push(...real.map((v) => (numeric ? Number(v) : v)));
  }
  if (values.includes(FACET_NONE)) parts.push(numeric ? `${col} IS NULL` : `(${col} IS NULL OR ${col} = '')`);
  // Only unknown values were asked for (e.g. a non-numeric product id): nothing matches.
  return { sql: parts.length > 0 ? `(${parts.join(" OR ")})` : "1 = 0", params };
}

export interface CrmTemplateFacetOption {
  value: string;
  label: string;
  count: number;
}

export interface CrmTemplateFacets {
  brand: CrmTemplateFacetOption[];
  product: CrmTemplateFacetOption[];
  type: CrmTemplateFacetOption[];
}

const CONTENT_TYPE_LABEL: Record<string, string> = { promotional: "Promotional", non_promotional: "Non-promotional" };

/**
 * The choices of the Brand / Product / Distribution type filters with how many templates each holds. Counted over
 * every template the caller may see (not over the current status tab or the chosen filters), so an option never
 * disappears while the others are used; the screen narrows the list, not the choices.
 */
export async function listCrmTemplateFacets(
  tdb: TenantDb,
  opts: { tenantId: number; lifecycleIds?: number[] },
): Promise<CrmTemplateFacets> {
  const empty: CrmTemplateFacets = { brand: [], product: [], type: [] };
  if (opts.lifecycleIds && opts.lifecycleIds.length === 0) return empty;
  const conds = ["tenant_id = ?"];
  const params: unknown[] = [opts.tenantId];
  if (opts.lifecycleIds) {
    conds.push(`id IN (${opts.lifecycleIds.map(() => "?").join(",")})`);
    params.push(...opts.lifecycleIds);
  }
  const rows = await tdb.all<{ brand: string | null; product_id: number | null; product_name: string | null; content_type: string | null; n: number | string }>(
    `SELECT brand, product_id, product_name, content_type, COUNT(*) AS n
       FROM crm_email_template_lifecycle WHERE ${conds.join(" AND ")}
      GROUP BY brand, product_id, product_name, content_type`,
    params,
  );
  const tally = (pick: (r: (typeof rows)[number]) => { value: string; label: string }): CrmTemplateFacetOption[] => {
    const map = new Map<string, CrmTemplateFacetOption>();
    for (const r of rows) {
      const p = pick(r);
      const cur = map.get(p.value);
      if (cur) cur.count += Number(r.n);
      else map.set(p.value, { ...p, count: Number(r.n) });
    }
    return [...map.values()].sort((a, b) => a.label.localeCompare(b.label));
  };
  return {
    brand: tally((r) => (r.brand?.trim() ? { value: r.brand, label: r.brand } : { value: FACET_NONE, label: "No brand" })),
    product: tally((r) =>
      r.product_id != null
        ? { value: String(r.product_id), label: r.product_name?.trim() || `Product ${r.product_id}` }
        : { value: FACET_NONE, label: "No product" },
    ),
    type: tally((r) =>
      r.content_type ? { value: r.content_type, label: CONTENT_TYPE_LABEL[r.content_type] ?? r.content_type } : { value: FACET_NONE, label: "Not set" },
    ),
  };
}

export async function listCrmTemplateLifecycles(
  tdb: TenantDb,
  opts: {
    tenantId: number;
    status?: CrmTemplateStatus | "all";
    limit?: number;
    offset?: number;
    /** Only these lifecycle rows (a reviewer sees the templates assigned to them). */
    lifecycleIds?: number[];
    /** Brand / product / distribution type: a template matches when it has one of the chosen values of each filter. */
    facets?: CrmTemplateFacetFilter;
  },
): Promise<{ total: number; rows: CrmEmailTemplateLifecycle[] }> {
  if (opts.lifecycleIds && opts.lifecycleIds.length === 0) return { total: 0, rows: [] };
  const conds = ["tenant_id = ?"];
  const params: unknown[] = [opts.tenantId];
  if (opts.status && opts.status !== "all") {
    conds.push("crm_status = ?");
    params.push(opts.status);
  }
  if (opts.lifecycleIds) {
    conds.push(`id IN (${opts.lifecycleIds.map(() => "?").join(",")})`);
    params.push(...opts.lifecycleIds);
  }
  for (const c of [
    facetCondition("brand", opts.facets?.brands),
    facetCondition("product_id", opts.facets?.productIds, true),
    facetCondition("content_type", opts.facets?.types),
  ]) {
    if (c) {
      conds.push(c.sql);
      params.push(...c.params);
    }
  }
  const where = `WHERE ${conds.join(" AND ")}`;

  const countRow = await tdb.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM crm_email_template_lifecycle ${where}`,
    params,
  );
  const total = countRow?.n ?? 0;

  const limit = opts.limit ?? 50;
  const offset = opts.offset ?? 0;
  const rows = await tdb.all<CrmEmailTemplateLifecycle>(
    `SELECT * FROM crm_email_template_lifecycle ${where}
     ORDER BY submitted_at DESC, id DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset],
  );

  return { total, rows };
}

/**
 * How many templates are in each status for the same scope and facet filters as the list, whichever status tab is
 * open: the tab labels and the summary strip read these, so they stay right when another tab is selected.
 */
export async function countCrmTemplatesByStatus(
  tdb: TenantDb,
  opts: { tenantId: number; lifecycleIds?: number[]; facets?: CrmTemplateFacetFilter },
): Promise<Record<string, number>> {
  if (opts.lifecycleIds && opts.lifecycleIds.length === 0) return {};
  const conds = ["tenant_id = ?"];
  const params: unknown[] = [opts.tenantId];
  if (opts.lifecycleIds) {
    conds.push(`id IN (${opts.lifecycleIds.map(() => "?").join(",")})`);
    params.push(...opts.lifecycleIds);
  }
  for (const c of [
    facetCondition("brand", opts.facets?.brands),
    facetCondition("product_id", opts.facets?.productIds, true),
    facetCondition("content_type", opts.facets?.types),
  ]) {
    if (c) {
      conds.push(c.sql);
      params.push(...c.params);
    }
  }
  const rows = await tdb.all<{ crm_status: string; n: number | string }>(
    `SELECT crm_status, COUNT(*) AS n FROM crm_email_template_lifecycle WHERE ${conds.join(" AND ")} GROUP BY crm_status`,
    params,
  );
  return Object.fromEntries(rows.map((r) => [r.crm_status, Number(r.n)]));
}

export async function getCrmTemplateLifecycle(
  tdb: TenantDb,
  id: number,
  tenantId: number,
): Promise<CrmEmailTemplateLifecycle | null> {
  return (
    (await tdb.get<CrmEmailTemplateLifecycle>(
      "SELECT * FROM crm_email_template_lifecycle WHERE id = ? AND tenant_id = ?",
      [id, tenantId],
    )) ?? null
  );
}

/**
 * Emails reported for a template version (newest first). Reports Salesforce made
 * for this document id but could not be matched to any version are included.
 */
export async function getCrmSendHistory(
  tdb: TenantDb,
  lifecycleId: number,
  tenantId: number,
  cmsDocumentId: string | null = null,
): Promise<CrmEmailSendLog[]> {
  return tdb.all<CrmEmailSendLog>(
    `SELECT * FROM crm_email_send_log
     WHERE tenant_id = ?
       AND (lifecycle_id = ? OR (lifecycle_id IS NULL AND cms_document_id = ?))
     ORDER BY initiated_at DESC, id DESC LIMIT 100`,
    [tenantId, lifecycleId, cmsDocumentId],
  );
}

/** Keep the Publishing dashboards' publication records in step; never fails the CRM action it follows. */
async function mirrorPublications(tdb: TenantDb, templateKey: string | null, actorId: number | null): Promise<void> {
  try {
    const { syncCrmEmailPublications } = await import("./crmEmailPublication.js");
    await syncCrmEmailPublications(tdb, templateKey ? { templateKey, actorId } : { actorId });
  } catch (err) {
    logger.warn({ err, templateKey }, "could not update the email channel's publication records");
  }
}
export { mirrorPublications as mirrorCrmEmailPublications };
