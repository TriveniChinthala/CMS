// ---------------------------------------------------------------------------
// CMS-hosted, view-only links to the documents attached to an approved email.
//
// WHY: an S3 URL in an email is a bearer link nobody can revoke, track or tie to
// an approval state — it keeps working after the document is withdrawn or
// expired, and it hands the doctor the file. Instead the email carries
//     https://<cms>/v/<token>
// and everything behind that link stays inside the CMS:
//   * the token is random-looking and tied to ONE email and ONE document version;
//   * on EVERY request the document must still be approved, current, unexpired,
//     promotional and not withdrawn — otherwise the link is simply "not available";
//   * the approved (watermarked) rendition is STREAMED by the CMS, inline; the
//     storage location is never exposed;
//   * each open is recorded (IPs hashed) and shown with the email in the CMS.
//
// ACCESS CONTROL — the link IS the credential (the doctor is busy: no code, no login):
//   * the token is unguessable (HMAC-SHA256) and stored only as a hash;
//   * the links of an email can be recalled at once, and expire (90 days by default);
//   * the content endpoints only answer requests made by our own page (same-origin),
//     so other sites cannot embed, hotlink or fetch the document, and the file URL
//     cannot be opened directly from the address bar;
//   * requests are rate limited per IP and per link.
// Anyone who has the link can open it until it expires or is recalled; the
// watermark and the audit trail are the deterrents.
//
// Honest limit: a browser can always screenshot what it shows. "View-only" means
// no download UI, no storage URL, no stale content and an audit trail — not DRM.
// ---------------------------------------------------------------------------

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Db } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { config } from "../config/env.js";
import { UPLOADS_ROOT, tierForExt, extFromName, EXTENSION_TO_MIME } from "./assetStorage.js";
import { getDriverForAsset } from "./storageConfig.js";
import { isDocumentEligible, isPromotionalContentType, loadDistributionDocument } from "./crmDistribution.js";
import { listDistributedDocuments, parseAttachmentLabels, templateDocumentNumbers } from "./crmEmailTemplates.js";
import { maskEmail } from "./crmEmailLog.js";
import { malwareBlock } from "./malwareScan.js";

export const VIEW_LINK_DEFAULT_DAYS = 90;
export const VIEW_LINK_MAX_DAYS = 365;
export const VIEW_LINK_MAX_DOCUMENTS = 20;
/** `request_id` of the permanent links made for a published template (not for one email): "tpl:<template CMS document ID>". */
export const TEMPLATE_LINK_PREFIX = "tpl:";
const TEMPLATE_LINK_DEFAULT_DAYS = 1825;
const isTemplateRequest = (requestId: string) => requestId.startsWith(TEMPLATE_LINK_PREFIX);

const utcNow = () => new Date().toISOString().replace("T", " ").slice(0, 19);
const toUtc = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 19);
const parseUtc = (s: string | null): number => (s ? Date.parse(s.replace(" ", "T") + "Z") : NaN);

function secret(): string {
  return `crm-view-links:${config.sessionSecret}`;
}
const hmac = (data: string) => crypto.createHmac("sha256", secret()).update(data).digest("base64url");
export const hashToken = (token: string) => crypto.createHash("sha256").update(token, "utf8").digest("hex");

/**
 * The link token for one (tenant, email, document version). Deterministic, so a
 * retried mint returns the same URL; unguessable without the server secret.
 */
export function deriveViewToken(tenantId: number, requestId: string, documentId: number, versionId: number | null): string {
  return hmac(`tok|${tenantId}|${requestId}|${documentId}|${versionId ?? 0}`);
}

export const hashIp = (ip: string | null | undefined) =>
  ip ? crypto.createHmac("sha256", secret()).update(`ip|${ip}`).digest("hex").slice(0, 24) : null;

export type ViewKind = "pdf" | "image" | "video" | "audio";

export interface ViewAssetRow {
  id: number;
  document_id: number;
  file_name: string;
  mime_type: string;
  file_path: string;
  is_locked: number;
  watermarked_file_path: string | null;
  converted_pdf_path: string | null;
  conversion_status: string | null;
  storage_provider: string | null;
  scan_status: string | null;
  document_version_id: number | null;
}

/**
 * Which stored file may be shown to a doctor, and as what. Never the raw Office
 * file, never HTML, never an unwatermarked copy of a locked (approved) asset.
 */
export function pickViewFile(a: ViewAssetRow): { relPath: string; mime: string; kind: ViewKind } | null {
  const ext = extFromName(a.file_name);
  const tier = tierForExt(ext);
  if (malwareBlock({ scan_status: a.scan_status })) return null;
  if (tier === "tier2") {
    if (a.is_locked === 1) return a.watermarked_file_path ? { relPath: a.watermarked_file_path, mime: "application/pdf", kind: "pdf" } : null;
    return a.conversion_status === "completed" && a.converted_pdf_path
      ? { relPath: a.converted_pdf_path, mime: "application/pdf", kind: "pdf" }
      : null;
  }
  if (tier === "tier1") {
    const rel = a.is_locked === 1 ? a.watermarked_file_path : a.file_path;
    if (!rel) return null;
    const mime = a.is_locked === 1 ? (EXTENSION_TO_MIME[extFromName(rel)] ?? a.mime_type) : a.mime_type;
    if (mime === "application/pdf") return { relPath: rel, mime, kind: "pdf" };
    if (mime.startsWith("image/") && mime !== "image/svg+xml") return { relPath: rel, mime, kind: "image" };
    return null;
  }
  if (tier === "tier2_5_video") return { relPath: a.file_path, mime: a.mime_type, kind: "video" };
  if (tier === "tier2_5_audio") return { relPath: a.file_path, mime: a.mime_type, kind: "audio" };
  return null; // HTML, archives, Adobe source …: not viewable here
}

const ASSET_COLS = `id, document_id, file_name, mime_type, file_path, is_locked, watermarked_file_path,
            converted_pdf_path, conversion_status, storage_provider, scan_status, document_version_id`;

// ---------------------------------------------------------------------------
// Minting (Salesforce calls this before it builds the email)
// ---------------------------------------------------------------------------

export type MintError =
  | "not_found"
  | "not_distributed"
  | "not_allowed"
  | "not_eligible"
  | "not_viewable"
  | "revoked";

/** What the links need to know of a template: its documents and the labels of their links. */
export interface TemplateLinkSource {
  allowed_content_ids: string | null;
  attachment_labels: string | null;
  source_number: string | null;
  /** G3: the template's kind; it links documents of the same kind only. */
  content_type?: string | null;
}

/** G3: a document may be opened from an email of its own kind (promotional with promotional, and so on). */
const sameKind = (docType: string | null | undefined, templateType: string | null | undefined) =>
  isPromotionalContentType(docType) === (templateType == null || isPromotionalContentType(templateType));

export interface MintedLink {
  cmsDocumentId: string;
  ok: boolean;
  title?: string;
  url?: string;
  expiresAt?: string;
  error?: MintError;
  /** The document the email is about (the template's source document): always linked, always first. */
  main?: boolean;
  /** The preview API the viewer page calls for this link (same server as `url`): GET returns the document's details. */
  apiUrl?: string;
  /** The text the link should carry in the email: the designer's label, else the document title. Never the address. */
  label?: string;
  /** `<a href="url">label</a>`, escaped, for an HTML email. */
  html?: string;
  /** `label: url`, for a plain-text email, where a label cannot be a hyperlink. */
  text?: string;
}

const escapeHtml = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * Create (or return the existing) view links for the documents a rep attached to
 * one email. A document must be: distributed to the CRM (so promotional, current),
 * on the allow-list of the email template it was attached to, still approved, and
 * viewable (PDF / Office / image / video / audio).
 */
export async function mintViewLinks(
  tdb: TenantDb,
  tenantId: number,
  opts: {
    requestId: string;
    templateCmsDocumentId: string;
    /** The extra documents the rep attached; empty means every document the template allows. The main document is always included. */
    documents: string[];
    /** Who the email goes to (optional): only a masked form is kept, for the log. */
    recipientEmail?: string | null;
    expiresInDays?: number | null;
    keyId: number | null;
    baseUrl: string;
    /**
     * Permanent links for a template (made when it is published, before it is 'published'): the template is given,
     * not looked up; the links are not tied to one email, one document version or one asset, and last until `expiresAt`.
     */
    forTemplate?: { template: TemplateLinkSource; expiresAt: string };
  },
): Promise<MintedLink[]> {
  const masked = opts.recipientEmail ? maskEmail(opts.recipientEmail.trim().toLowerCase()) : null;
  const permanent = opts.forTemplate !== undefined;

  const template: TemplateLinkSource | undefined = permanent
    ? opts.forTemplate!.template
    : await tdb.get<TemplateLinkSource>(
        `SELECT l.allowed_content_ids, l.attachment_labels, d.document_number AS source_number, l.content_type
           FROM crm_email_template_lifecycle l
           LEFT JOIN documents d ON d.id = l.source_document_id
          WHERE l.tenant_id = ? AND l.cms_document_id = ? AND l.crm_status = 'published'
          ORDER BY l.id DESC LIMIT 1`,
        [tenantId, opts.templateCmsDocumentId],
      );
  // The document the email is about, plus the extra ones reps may attach.
  const labels = parseAttachmentLabels(template?.attachment_labels);
  const templateDocs = template ? templateDocumentNumbers(template.allowed_content_ids, template.source_number) : [];
  const allowed = new Set(templateDocs);
  // The doctor always gets the document the email is about, first, whether or not the rep attached more.
  const mainNumber = template?.source_number ?? null;
  const requested = opts.documents.length > 0 ? opts.documents : templateDocs;
  const wanted = [...new Set([...(mainNumber ? [mainNumber] : []), ...requested])];

  const days = Math.min(Math.max(Math.trunc(opts.expiresInDays ?? VIEW_LINK_DEFAULT_DAYS), 1), VIEW_LINK_MAX_DAYS);
  const expiresAt = permanent ? opts.forTemplate!.expiresAt : toUtc(Date.now() + days * 86_400_000);
  const distributed = new Map((await listDistributedDocuments(tdb, tenantId)).map((d) => [d.documentNumber, d]));
  const out: MintedLink[] = [];

  for (const number of wanted) {
    const fail = (error: MintError): void => void out.push({ cmsDocumentId: number, ok: false, error });
    const dist = distributed.get(number);
    if (!dist) {
      const exists = await tdb.get<{ id: number }>("SELECT id FROM documents WHERE document_number = ?", [number]);
      fail(exists ? "not_distributed" : "not_found");
      continue;
    }
    if (!template || !allowed.has(number)) {
      fail("not_allowed");
      continue;
    }
    const doc = await loadDistributionDocument(tdb, dist.id);
    if (!doc || !isDocumentEligible(doc) || !sameKind(doc.content_type, template?.content_type) || (doc.expires_at && parseUtc(doc.expires_at) < Date.now())) {
      fail("not_eligible");
      continue;
    }
    const asset = await tdb.get<ViewAssetRow>(
      `SELECT ${ASSET_COLS} FROM assets WHERE document_id = ? ORDER BY asset_version DESC, id DESC LIMIT 1`,
      [doc.id],
    );
    if (!asset || !pickViewFile(asset)) {
      fail("not_viewable");
      continue;
    }
    // P0-3: every link, a template's permanent one included, is pinned to the approved version current when it was
    // made. A newer version never rides on the old approval: the link stops and the template is expired for review.
    const pinnedVersion = doc.current_version_id ?? null;
    const token = deriveViewToken(tenantId, opts.requestId, doc.id, pinnedVersion);
    const hash = hashToken(token);
    const existing = await tdb.get<{ id: number; expires_at: string; revoked_at: string | null }>(
      "SELECT id, expires_at, revoked_at FROM crm_email_view_links WHERE token_hash = ?",
      [hash],
    );
    if (existing?.revoked_at) {
      fail("revoked");
      continue;
    }
    if (existing && permanent && existing.expires_at !== expiresAt) {
      // Re-publishing the template moves the end of its links with its own validity.
      await tdb.run("UPDATE crm_email_view_links SET expires_at = ? WHERE id = ?", [expiresAt, existing.id]);
    }
    if (!existing) {
      await tdb.run(
        `INSERT INTO crm_email_view_links
           (token_hash, request_id, template_cms_document_id, document_id, document_version_id, asset_id,
            cms_document_id, created_by_key_id, created_at, expires_at, recipient_masked)
         VALUES (?, ?, ?, ?, CAST(? AS integer), ?, ?, CAST(? AS integer), ?, ?, ?)`,
        [hash, opts.requestId, opts.templateCmsDocumentId, doc.id, pinnedVersion, asset.id, number, opts.keyId, utcNow(), expiresAt, masked],
      );
    }
    const url = `${opts.baseUrl}/v/${token}`;
    const label = labels[number] ?? doc.title;
    out.push({
      cmsDocumentId: number,
      ok: true,
      title: doc.title,
      label,
      html: `<a href="${escapeHtml(url)}">${escapeHtml(label)}</a>`,
      text: `${label}: ${url}`,
      url,
      apiUrl: `${opts.baseUrl}/api/public-view/${token}`,
      expiresAt: permanent ? expiresAt : existing?.expires_at ?? expiresAt,
      ...(number === mainNumber ? { main: true } : {}),
    });
  }
  return out;
}

/**
 * The permanent preview links of a template: one per document (the main one first, then the attachable ones), on
 * the application's own address, ready to be written into the published template file. They open the same CMS
 * viewer as per-email links, follow the document (always its current approved copy) and work for as long as the
 * template stays published; withdrawing, expiring or replacing the template closes them (see resolveViewLink).
 */
export async function mintTemplateViewLinks(
  tdb: TenantDb,
  tenantId: number,
  lc: { cms_document_id: string | null; source_document_id: number | null; allowed_content_ids: string | null; attachment_labels: string | null; valid_until: string | null; content_type?: string | null },
  baseUrl: string,
): Promise<MintedLink[]> {
  const source = lc.source_document_id
    ? await tdb.get<{ document_number: string }>("SELECT document_number FROM documents WHERE id = ?", [lc.source_document_id])
    : null;
  const cmsId = lc.cms_document_id ?? "";
  return mintViewLinks(tdb, tenantId, {
    requestId: `${TEMPLATE_LINK_PREFIX}${cmsId}`,
    templateCmsDocumentId: cmsId,
    documents: [],
    keyId: null,
    baseUrl,
    forTemplate: {
      template: { allowed_content_ids: lc.allowed_content_ids, attachment_labels: lc.attachment_labels, source_number: source?.document_number ?? null, content_type: lc.content_type ?? null },
      expiresAt: lc.valid_until ?? toUtc(Date.now() + TEMPLATE_LINK_DEFAULT_DAYS * 86_400_000),
    },
  });
}

/** `{base}/v/{token}` of a template's permanent link for one document (the token is derived, nothing is stored here). */
export const templatePreviewUrl = (baseUrl: string, tenantId: number, templateCmsDocumentId: string, documentId: number, documentVersionId: number | null) =>
  `${baseUrl}/v/${deriveViewToken(tenantId, `${TEMPLATE_LINK_PREFIX}${templateCmsDocumentId}`, documentId, documentVersionId)}`;

/**
 * The permanent preview links a published template carries, rebuilt from their stable tokens on `baseUrl`, so an admin
 * can open exactly what a doctor would and check that this server shows the document. Nothing is created here.
 */
export async function getTemplatePreviewLinks(
  tdb: TenantDb,
  tenantId: number,
  lc: { cms_document_id: string | null; attachment_labels: string | null },
  baseUrl: string,
): Promise<Array<{ cmsDocumentId: string; label: string; url: string }>> {
  if (!lc.cms_document_id) return [];
  const requestId = `${TEMPLATE_LINK_PREFIX}${lc.cms_document_id}`;
  // One link per document and pinned version (P0-3); a link closed when its version was replaced is not shown.
  const rows = await tdb.all<{ cms_document_id: string; document_id: number; document_version_id: number | null; title: string | null }>(
    `SELECT l.cms_document_id, l.document_id, l.document_version_id, d.title
       FROM crm_email_view_links l LEFT JOIN documents d ON d.id = l.document_id
      WHERE l.tenant_id = ? AND l.request_id = ? AND l.revoked_at IS NULL ORDER BY l.id`,
    [tenantId, requestId],
  );
  const labels = parseAttachmentLabels(lc.attachment_labels);
  return rows.map((r) => ({
    cmsDocumentId: r.cms_document_id,
    label: labels[r.cms_document_id] ?? r.title ?? r.cms_document_id,
    url: templatePreviewUrl(baseUrl, tenantId, lc.cms_document_id!, r.document_id, r.document_version_id ?? null),
  }));
}

/** Recall an email: every link made for it stops working immediately. */
export async function revokeViewLinks(tdb: TenantDb, tenantId: number, requestId: string, reason: string | null): Promise<number> {
  const rows = await tdb.all<{ id: number }>(
    `UPDATE crm_email_view_links SET revoked_at = ?, revoked_reason = ?
      WHERE tenant_id = ? AND request_id = ? AND revoked_at IS NULL RETURNING id`,
    [utcNow(), (reason ?? "").trim().slice(0, 300) || null, tenantId, requestId],
  );
  return rows.length;
}

// ---------------------------------------------------------------------------
// Resolving a link (public, no session)
// ---------------------------------------------------------------------------

export interface ResolvedView {
  linkId: number;
  tenantId: number;
  title: string;
  documentNumber: string;
  versionLabel: string;
  expiresAt: string;
  file: { relPath: string; mime: string; kind: ViewKind; storageProvider: string };
  tdb: TenantDb;
}

export type ViewDenial = "unknown" | "revoked" | "expired" | "document_unavailable" | "not_viewable";

/**
 * The ONLY gate in front of a doctor. Everything is re-checked against the live
 * document, so withdrawing, expiring or superseding it ends access at once.
 * Takes a raw handle: the tenant is not known until the link row is found.
 */
export async function resolveViewLink(
  rawDb: Db,
  token: string,
): Promise<{ ok: true; view: ResolvedView } | { ok: false; reason: ViewDenial; linkId?: number; tenantId?: number }> {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return { ok: false, reason: "unknown" };
  const link = await rawDb.get<{
    id: number; tenant_id: number; document_id: number; document_version_id: number | null; asset_id: number;
    cms_document_id: string; expires_at: string; revoked_at: string | null; request_id: string; template_cms_document_id: string | null;
  }>("SELECT * FROM crm_email_view_links WHERE token_hash = ?", [hashToken(token)]);
  if (!link) return { ok: false, reason: "unknown" };
  const deny = (reason: ViewDenial) => ({ ok: false as const, reason, linkId: link.id, tenantId: link.tenant_id });

  if (link.revoked_at) return deny("revoked");
  if (parseUtc(link.expires_at) < Date.now()) return deny("expired");

  const tdb = getTenantDb(rawDb, link.tenant_id);
  // A permanent template link lives exactly as long as its template is published, or staged for testing (G2: only
  // testers can send a staged copy, and only to the tenant's test addresses).
  const permanent = isTemplateRequest(link.request_id);
  if (permanent) {
    const live = await tdb.get<{ id: number }>(
      `SELECT id FROM crm_email_template_lifecycle WHERE tenant_id = ? AND cms_document_id = ?
          AND (crm_status = 'published' OR (crm_staged_at IS NOT NULL AND crm_unstaged_at IS NULL)) LIMIT 1`,
      [link.tenant_id, link.template_cms_document_id],
    );
    if (!live) return deny("document_unavailable");
  }
  const doc = await loadDistributionDocument(tdb, link.document_id);
  // G3: the email's kind decides which documents it may open (its latest version of the template, in any status).
  const templateKind = link.template_cms_document_id
    ? (await tdb.get<{ content_type: string | null }>(
        "SELECT content_type FROM crm_email_template_lifecycle WHERE tenant_id = ? AND cms_document_id = ? ORDER BY version DESC, id DESC LIMIT 1",
        [link.tenant_id, link.template_cms_document_id],
      ))?.content_type ?? null
    : null;
  if (
    !doc ||
    !isDocumentEligible(doc) ||
    !sameKind(doc.content_type, templateKind) ||
    (doc.expires_at && parseUtc(doc.expires_at) < Date.now()) ||
    // A newer approved version replaced the one that was emailed: never show stale claims.
    (link.document_version_id !== null && doc.current_version_id !== link.document_version_id)
  ) {
    return deny("document_unavailable");
  }
  // P0-3: every link shows exactly the file it was made for (the approved version it is pinned to).
  const asset = await tdb.get<ViewAssetRow>(`SELECT ${ASSET_COLS} FROM assets WHERE id = ?`, [link.asset_id]);
  const file = asset ? pickViewFile(asset) : null;
  if (!asset || !file) return deny("not_viewable");

  const ver = link.document_version_id
    ? await tdb.get<{ major_version: number; minor_version: number }>(
        "SELECT major_version, minor_version FROM document_versions WHERE id = ?",
        [link.document_version_id],
      )
    : null;
  return {
    ok: true,
    view: {
      linkId: link.id,
      tenantId: link.tenant_id,
      title: doc.title,
      documentNumber: doc.document_number,
      versionLabel: ver ? `${ver.major_version}.${ver.minor_version}` : "",
      expiresAt: link.expires_at,
      file: { ...file, storageProvider: asset.storage_provider || "local" },
      tdb,
    },
  };
}

export interface LinkDiagnosis {
  ok: boolean;
  code:
    | "ok" | "invalid_url" | "storage_address" | "not_cms_link" | "no_token" | "unknown" | "other_tenant"
    | "revoked" | "expired" | "document_unavailable" | "not_viewable";
  message: string;
  /** Things worth knowing even when the link opens (another server, plain http). */
  warnings: string[];
  document?: { title: string; documentNumber: string };
}

/**
 * Tell an admin why a link from a doctor's email does or does not open, in plain words. Same checks as the
 * public viewer (resolveViewLink), plus the mistakes seen in practice: a storage address instead of a CMS link,
 * a link cut off before its token, a link made on another server. Read-only; answers for this tenant only.
 */
export async function diagnoseViewLink(rawDb: Db, tenantId: number, rawUrl: string, requestHost: string): Promise<LinkDiagnosis> {
  const warnings: string[] = [];
  const fail = (code: LinkDiagnosis["code"], message: string): LinkDiagnosis => ({ ok: false, code, message, warnings });
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    return fail("invalid_url", "That is not a web address. Paste the whole link from the email, starting with https://.");
  }
  if (/(^|\.)amazonaws\.com$/i.test(url.hostname) || /\.s3[.-]/i.test(url.hostname)) {
    return fail(
      "storage_address",
      "This is a storage (S3) address, not a CMS preview link. The email was built from the document's storage address, so the CMS never sees the click. " +
        "The iPad or Salesforce must put the template's preview link (attachments[].url, https://<cms>/v/<token>) in the email instead.",
    );
  }
  const m = /^\/(?:v|api\/public-view)(?:\/([^/]*)(?:\/file)?)?\/?$/.exec(url.pathname);
  if (!m) return fail("not_cms_link", "This is not a CMS preview link. A preview link looks like https://<cms>/v/<long token>.");
  const token = decodeURIComponent(m[1] ?? "");
  if (!token) {
    return fail("no_token", "The link ends at /v/ with no token, so there is nothing to open. Whatever built the email left the token out.");
  }
  if (url.host.toLowerCase() !== requestHost.toLowerCase()) {
    warnings.push(`This link points to ${url.host}, but you are on ${requestHost}. Each environment (cmsdev, cmsbeta, cms) only knows the links it made.`);
  }
  if (url.protocol !== "https:") warnings.push("The link is not https.");

  const r = await resolveViewLink(rawDb, token);
  if (!r.ok) {
    if (r.reason === "unknown") {
      return fail(
        "unknown",
        "This server has no such link. It was made by another environment, or the template was published before preview links existed (publish a new version), or the token was altered or cut short.",
      );
    }
    if (r.tenantId !== undefined && r.tenantId !== tenantId) return fail("other_tenant", "This link belongs to another organisation.");
    const messages: Record<string, [LinkDiagnosis["code"], string]> = {
      revoked: ["revoked", "The email was recalled, so its links were closed."],
      expired: ["expired", "The link has expired."],
      document_unavailable: [
        "document_unavailable",
        "The link is known but closed: its template is no longer published (withdrawn, expired or replaced), or the document is no longer approved, distributed or promotional, or has expired.",
      ],
      not_viewable: ["not_viewable", "The document has no file the viewer can show (PDF, Office, image, video or audio)."],
    };
    const [code, message] = messages[r.reason] ?? ["document_unavailable", "The link is closed."];
    return fail(code, message);
  }
  if (r.view.tenantId !== tenantId) return fail("other_tenant", "This link belongs to another organisation.");
  return {
    ok: true,
    code: "ok",
    message: "This link is valid: a doctor who opens it sees the document.",
    warnings,
    document: { title: r.view.title, documentNumber: r.view.documentNumber },
  };
}

/** Read the bytes behind a resolved view (local disk or the asset's own storage provider). */
export async function readViewFile(view: ResolvedView): Promise<{ buffer?: Buffer; absPath?: string; size: number } | null> {
  if (view.file.storageProvider === "s3") {
    try {
      const driver = await getDriverForAsset(view.tenantId, view.tdb, "s3");
      const buffer = await driver.read(view.file.relPath);
      return { buffer, size: buffer.length };
    } catch {
      return null;
    }
  }
  const abs = path.join(UPLOADS_ROOT, view.file.relPath);
  // The stored relative path is ours, but never let it climb out of the uploads root.
  if (!abs.startsWith(path.resolve(UPLOADS_ROOT) + path.sep) || !fs.existsSync(abs)) return null;
  return { absPath: abs, size: fs.statSync(abs).size };
}

export async function recordViewEvent(
  rawDb: Db,
  linkId: number,
  tenantId: number,
  kind: "open" | "file" | "denied" | "blocked",
  req: { ip?: string | null; userAgent?: string | null },
  detail: string | null = null,
): Promise<void> {
  try {
    const tdb = getTenantDb(rawDb, tenantId);
    const now = utcNow();
    await tdb.run(
      "INSERT INTO crm_email_view_events (link_id, occurred_at, kind, detail, ip_hash, user_agent) VALUES (?, ?, ?, ?, ?, ?)",
      [linkId, now, kind, detail, hashIp(req.ip), (req.userAgent ?? "").slice(0, 200) || null],
    );
    if (kind === "open") {
      await tdb.run(
        `UPDATE crm_email_view_links SET view_count = view_count + 1, last_viewed_at = ?,
                first_viewed_at = COALESCE(first_viewed_at, ?) WHERE id = ?`,
        [now, now, linkId],
      );
    }
  } catch {
    /* tracking must never break viewing */
  }
}

export interface ViewStat {
  requestId: string;
  cmsDocumentId: string;
  title: string | null;
  viewCount: number;
  lastViewedAt: string | null;
  revoked: boolean;
  expiresAt: string;
}

/** Links and views for a set of emails (shown next to each email in the log). */
/** How often each document was opened through a published template's permanent links, across all emails. */
export async function getTemplateViewStats(tdb: TenantDb, tenantId: number, templateCmsDocumentId: string): Promise<ViewStat[]> {
  const map = await getViewStatsByRequest(tdb, tenantId, [`${TEMPLATE_LINK_PREFIX}${templateCmsDocumentId}`]);
  return map.get(`${TEMPLATE_LINK_PREFIX}${templateCmsDocumentId}`) ?? [];
}

export async function getViewStatsByRequest(tdb: TenantDb, tenantId: number, requestIds: string[]): Promise<Map<string, ViewStat[]>> {
  const out = new Map<string, ViewStat[]>();
  if (requestIds.length === 0) return out;
  const rows = await tdb.all<{
    request_id: string; cms_document_id: string; view_count: number; last_viewed_at: string | null;
    revoked_at: string | null; expires_at: string; title: string | null;
  }>(
    `SELECT l.request_id, l.cms_document_id, l.view_count, l.last_viewed_at, l.revoked_at, l.expires_at, d.title
       FROM crm_email_view_links l LEFT JOIN documents d ON d.id = l.document_id
      WHERE l.tenant_id = ? AND l.request_id IN (${requestIds.map(() => "?").join(",")})
      ORDER BY l.id`,
    [tenantId, ...requestIds],
  );
  for (const r of rows) {
    const list = out.get(r.request_id) ?? [];
    list.push({
      requestId: r.request_id,
      cmsDocumentId: r.cms_document_id,
      title: r.title,
      viewCount: Number(r.view_count),
      lastViewedAt: r.last_viewed_at,
      revoked: Boolean(r.revoked_at),
      expiresAt: r.expires_at,
    });
    out.set(r.request_id, list);
  }
  return out;
}
