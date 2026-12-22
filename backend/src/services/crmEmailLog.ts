// ---------------------------------------------------------------------------
// Email log capture: Salesforce / the iPad send the approved emails themselves
// (their own mail settings) and report each one here, so the CMS knows WHICH
// TEMPLATE is being used, how often, and whether it worked. The CMS never
// sends these emails and never sees their content.
//
//   POST /api/integrations/crm/email-log   (Bearer key, scope crm:send-email)
//
// A report is identified by `requestId` (e.g. Sent_Email__c.Client_Id__c) and is
// idempotent: Salesforce can report "queued", then "sent" or "failed", or simply
// retry, and the same row is updated — never duplicated.
// ---------------------------------------------------------------------------

import type { TenantDb } from "../db/pg/tenantDb.js";
import {
  CrmEmailTemplateServiceError,
  buildCrmTemplateFile,
  fieldValueProblems,
  fieldsForWire,
  parseTemplateFields,
  templateHasLinksInBody,
  loadTemplateDocuments,
  sanitizeRecipientName,
  type CrmEmailTemplateLifecycle,
  type CrmEmailSendLog,
} from "./crmEmailTemplates.js";

export const EMAIL_LOG_MAX_BATCH = 50;
export const EMAIL_LOG_STATUSES = ["queued", "sent", "failed"] as const;
export type EmailLogStatus = (typeof EMAIL_LOG_STATUSES)[number];
export const EMAIL_LOG_CHANNELS = ["ipad", "crm", "other"] as const;
export type EmailLogChannel = (typeof EMAIL_LOG_CHANNELS)[number];

const CMS_DOC_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;

export interface EmailLogInput {
  requestId: string;
  cmsDocumentId: string;
  /** Template version the email was composed from (1 for "1.0"); null = latest known. */
  templateVersion: number | null;
  status: EmailLogStatus;
  statusMessage: string | null;
  /** When the email was actually sent ('YYYY-MM-DD HH:MM:SS' UTC). */
  sentAt: string | null;
  channel: EmailLogChannel;
  repName: string | null;
  /** Masked: the CMS keeps usage, not the doctor's address. */
  recipientMasked: string | null;
  crmRecordRef: string | null;
  messageId: string | null;
  /** What the rep chose or typed in the template's fields for this email (field key -> value); null when not reported. Only picklist choices are stored. */
  fieldValues: Record<string, string> | null;
  /** P1-10: delivery and engagement the CRM's mail provider reported for this email; null when not reported. */
  delivery: EmailDelivery | null;
  /** G2 (migration 192): a test send of a staged template (its CRM id ends in ~TEST). Logged apart from doctor email. */
  isTest: boolean;
  /** G1 (migration 194): the fragments the email carried, in order, with the file hash Salesforce verified; null = not reported. */
  fragments: EmailLogFragment[] | null;
}

export interface EmailLogFragment {
  cmsDocumentId: string;
  contentHash: string | null;
}

/** G1: at most this many fragments per email (the slot's hard ceiling, services/crmEmailFragments.ts). */
const MAX_LOGGED_FRAGMENTS = 5;
const HASH_RE = /^[0-9a-f]{64}$/i;

/** `fragments` is optional: a list of { cmsDocumentId, contentHash }. Anything else is reported back, never stored half-way. */
function parseFragments(raw: unknown): EmailLogFragment[] | null | "invalid" {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || raw.length > MAX_LOGGED_FRAGMENTS) return "invalid";
  const out: EmailLogFragment[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return "invalid";
    const f = item as Record<string, unknown>;
    const id = typeof f.cmsDocumentId === "string" ? f.cmsDocumentId.trim() : "";
    const hash = f.contentHash === undefined || f.contentHash === null || f.contentHash === "" ? null : String(f.contentHash).trim();
    if (!id || !CMS_DOC_ID_RE.test(id) || seen.has(id) || (hash !== null && !HASH_RE.test(hash))) return "invalid";
    seen.add(id);
    out.push({ cmsDocumentId: id, contentHash: hash ? hash.toLowerCase() : null });
  }
  return out;
}

/** P1-10 (migration 189): what happened to an email after it left the CRM. Each report is cumulative. */
export const DELIVERY_STATUSES = ["accepted", "temporary_failure", "delivered", "bounced", "complained"] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];
export interface EmailDelivery {
  status: DeliveryStatus | null;
  deliveredAt: string | null;
  bouncedAt: string | null;
  bounceReason: string | null;
  openCount: number | null;
  firstOpenedAt: string | null;
  clickCount: number | null;
  lastClickedAt: string | null;
  unsubscribedAt: string | null;
  complainedAt: string | null;
  /** N2 (migration 191): false = sent untracked (no tracking consent); null = the CRM did not say. */
  tracked: boolean | null;
}

/** Statuses only move forward (as in Salesforce's MailgunEventWebhook): a late "accepted" never undoes "delivered". */
const DELIVERY_RANK: Record<DeliveryStatus, number> = { accepted: 1, temporary_failure: 2, delivered: 3, bounced: 4, complained: 5 };

function parseDelivery(raw: unknown): EmailDelivery | null | "invalid" {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return "invalid";
  const d = raw as Record<string, unknown>;
  const time = (v: unknown): string | null | "invalid" => {
    if (v === undefined || v === null || v === "") return null;
    const t = parseSentAt(v);
    return t === "invalid" ? "invalid" : (t as string | null);
  };
  const count = (v: unknown): number | null | "invalid" => {
    if (v === undefined || v === null) return null;
    const n = Number(v);
    return Number.isInteger(n) && n >= 0 && n < 1_000_000 ? n : "invalid";
  };
  const status = d.status === undefined || d.status === null ? null : String(d.status).trim().toLowerCase();
  if (status !== null && !DELIVERY_STATUSES.includes(status as DeliveryStatus)) return "invalid";
  const out = {
    status: status as DeliveryStatus | null,
    deliveredAt: time(d.deliveredAt), bouncedAt: time(d.bouncedAt),
    bounceReason: typeof d.bounceReason === "string" ? d.bounceReason.trim().slice(0, 255) || null : null,
    openCount: count(d.openCount), firstOpenedAt: time(d.firstOpenedAt),
    clickCount: count(d.clickCount), lastClickedAt: time(d.lastClickedAt),
    unsubscribedAt: time(d.unsubscribedAt), complainedAt: time(d.complainedAt),
    tracked: d.tracked === undefined || d.tracked === null ? null : typeof d.tracked === "boolean" ? d.tracked : "invalid",
  };
  return Object.values(out).some((v) => v === "invalid") ? "invalid" : (out as EmailDelivery);
}

/** At most the template's field limit, and the text field's value limit, are kept. */
const MAX_FIELD_VALUES = 20;
const MAX_FIELD_VALUE_LENGTH = 2000;
const FIELD_VALUE_KEY_RE = /^[a-z][a-zA-Z0-9_]{0,39}$/;

/** `fieldValues` is optional: an object of field key -> text. Anything else is reported back, never stored half-way. */
function parseFieldValues(raw: unknown): Record<string, string> | null | "invalid" {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return "invalid";
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length === 0) return null;
  if (entries.length > MAX_FIELD_VALUES) return "invalid";
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (!FIELD_VALUE_KEY_RE.test(k) || typeof v !== "string" || v.length > MAX_FIELD_VALUE_LENGTH) return "invalid";
    out[k] = v.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "");
  }
  return out;
}

/** "jane.doe@hospital.org" -> "j***@hospital.org". Anything else -> null. */
export function maskEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const m = /^([^@\s]+)@([^@\s]+\.[^@\s]+)$/.exec(raw.trim());
  if (!m) return null;
  return `${m[1][0]}***@${m[2].toLowerCase()}`.slice(0, 254);
}

const str = (v: unknown, max: number): string | null => {
  if (typeof v !== "string") return null;
  const t = v.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "").trim();
  return t ? t.slice(0, max) : null;
};

function parseVersion(raw: unknown): number | null | "invalid" {
  if (raw === undefined || raw === null || raw === "") return null;
  const m = /^(\d{1,6})(?:\.\d+)?$/.exec(String(raw).trim());
  return m ? Number(m[1]) : "invalid";
}

function parseSentAt(raw: unknown): string | null | "invalid" {
  if (raw === undefined || raw === null || raw === "") return null;
  const ms = typeof raw === "string" ? Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(raw) ? raw : raw.replace(" ", "T") + "Z") : NaN;
  if (isNaN(ms)) return "invalid";
  return new Date(ms).toISOString().replace("T", " ").slice(0, 19);
}

/** Validate one report. Throws `invalid_email_log` with per-field messages. */
export function normalizeEmailLog(input: unknown): EmailLogInput {
  const src = (input && typeof input === "object" && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  const errors: Record<string, string> = {};

  const requestId = str(src.requestId, 100);
  if (!requestId) errors.requestId = "requestId is required (e.g. Sent_Email__c.Client_Id__c).";

  // G2: a staged copy's CRM id is the template's id + "~TEST"; it is logged against its template, marked as a test.
  const stagedSuffix = "~TEST";
  const rawDocumentId = str(src.cmsDocumentId, 80);
  const stagedCopy = rawDocumentId != null && rawDocumentId.endsWith(stagedSuffix);
  const cmsDocumentId = stagedCopy ? rawDocumentId!.slice(0, -stagedSuffix.length) || null : rawDocumentId;
  if (!cmsDocumentId) errors.cmsDocumentId = "cmsDocumentId is required.";
  else if (!CMS_DOC_ID_RE.test(cmsDocumentId)) errors.cmsDocumentId = "cmsDocumentId has invalid characters.";

  const version = parseVersion(src.templateVersion);
  if (version === "invalid") errors.templateVersion = 'templateVersion must look like 1 or "1.0".';

  const status = typeof src.status === "string" ? (src.status.trim().toLowerCase() as EmailLogStatus) : undefined;
  if (!status || !EMAIL_LOG_STATUSES.includes(status)) errors.status = `status must be one of ${EMAIL_LOG_STATUSES.join(", ")}.`;

  const sentAt = parseSentAt(src.sentAt);
  if (sentAt === "invalid") errors.sentAt = "sentAt must be a valid date-time.";

  const fieldValues = parseFieldValues(src.fieldValues);
  if (fieldValues === "invalid") {
    errors.fieldValues = `fieldValues must be an object of field key -> text (at most ${MAX_FIELD_VALUES} fields, keys like "follow_up_type", values up to ${MAX_FIELD_VALUE_LENGTH} characters).`;
  }

  const delivery = parseDelivery(src.delivery);
  if (delivery === "invalid") {
    errors.delivery = `delivery must be an object: status (${DELIVERY_STATUSES.join(", ")}), counts as whole numbers, times as date-times.`;
  }

  const fragments = parseFragments(src.fragments);
  if (fragments === "invalid") {
    errors.fragments = `fragments must be a list of at most ${MAX_LOGGED_FRAGMENTS} { cmsDocumentId, contentHash } (distinct ids, a 64-character hex hash).`;
  }

  const channelRaw = typeof src.channel === "string" ? src.channel.trim().toLowerCase() : "crm";
  if (!EMAIL_LOG_CHANNELS.includes(channelRaw as EmailLogChannel)) errors.channel = `channel must be one of ${EMAIL_LOG_CHANNELS.join(", ")}.`;

  if (Object.keys(errors).length > 0) {
    throw new CrmEmailTemplateServiceError("invalid_email_log", "The email log entry is invalid.", { fields: errors });
  }
  return {
    isTest: src.test === true || stagedCopy,
    requestId: requestId!,
    cmsDocumentId: cmsDocumentId!,
    templateVersion: version as number | null,
    status: status!,
    statusMessage: str(src.statusMessage, 500),
    sentAt: sentAt as string | null,
    channel: channelRaw as EmailLogChannel,
    repName: sanitizeRecipientName(typeof src.repName === "string" ? src.repName : null),
    recipientMasked: maskEmail(src.recipientEmail),
    crmRecordRef: str(src.crmRecordRef, 100),
    messageId: str(src.messageId, 200),
    fieldValues: fieldValues as Record<string, string> | null,
    delivery: delivery as EmailDelivery | null,
    fragments: fragments as EmailLogFragment[] | null,
  };
}

/**
 * G1: replace the fragments recorded for one email with the reported ones (a report that leaves them out keeps what is
 * there). Each is matched to the fragment version whose published file has that hash, else the latest version of that
 * fragment; an unknown fragment is kept unmatched and reported back as a warning.
 */
async function recordFragments(tdb: TenantDb, logId: number, fragments: EmailLogFragment[] | null): Promise<string[]> {
  if (fragments === null) return [];
  await tdb.run("DELETE FROM crm_email_send_log_fragments WHERE log_id = ?", [logId]);
  const warnings: string[] = [];
  for (const [i, f] of fragments.entries()) {
    const byHash = f.contentHash
      ? await tdb.get<{ id: number }>(
          "SELECT id FROM crm_email_template_lifecycle WHERE crm_kind = 'fragment' AND cms_document_id = ? AND content_hash = ? ORDER BY id DESC LIMIT 1",
          [f.cmsDocumentId, f.contentHash],
        )
      : null;
    const match = byHash ?? (await tdb.get<{ id: number }>(
      "SELECT id FROM crm_email_template_lifecycle WHERE crm_kind = 'fragment' AND cms_document_id = ? ORDER BY (crm_status = 'published') DESC, id DESC LIMIT 1",
      [f.cmsDocumentId],
    ));
    if (!match) warnings.push(`fragment_unknown:${f.cmsDocumentId}`);
    else if (f.contentHash && !byHash) warnings.push(`fragment_hash_unknown:${f.cmsDocumentId}`);
    await tdb.run(
      "INSERT INTO crm_email_send_log_fragments (log_id, position, cms_document_id, content_hash, fragment_lifecycle_id) VALUES (?, ?, ?, ?, ?)",
      [logId, i + 1, f.cmsDocumentId, f.contentHash, match?.id ?? null],
    );
  }
  return warnings;
}

/** Warnings from recording the fragments, merged into the report Salesforce gets back. */
function withWarnings<T extends { warnings?: string[] }>(base: T, extra: string[]): T {
  return extra.length === 0 ? base : { ...base, warnings: [...(base.warnings ?? []), ...extra] };
}

/**
 * Merge a delivery report into the send. Cumulative and order-proof: the status only moves forward, counts only
 * grow, the first delivery / open time is kept, the latest click / unsubscribe / complaint time is kept.
 */
async function applyDelivery(tdb: TenantDb, logId: number, d: EmailDelivery | null): Promise<void> {
  if (!d) return;
  const cur = await tdb.get<{ delivery_status: string | null }>("SELECT delivery_status FROM crm_email_send_log WHERE id = ?", [logId]);
  const curRank = cur?.delivery_status ? DELIVERY_RANK[cur.delivery_status as DeliveryStatus] ?? 0 : 0;
  const status = d.status && DELIVERY_RANK[d.status] > curRank ? d.status : (cur?.delivery_status ?? null);
  await tdb.run(
    `UPDATE crm_email_send_log SET
       delivery_status = ?,
       delivered_at = COALESCE(delivered_at, ?),
       bounced_at = COALESCE(bounced_at, ?),
       bounce_reason = COALESCE(?, bounce_reason),
       open_count = GREATEST(open_count, CAST(? AS integer)),
       first_opened_at = COALESCE(first_opened_at, ?),
       click_count = GREATEST(click_count, CAST(? AS integer)),
       last_clicked_at = CASE WHEN last_clicked_at IS NULL OR ? > last_clicked_at THEN COALESCE(?, last_clicked_at) ELSE last_clicked_at END,
       unsubscribed_at = COALESCE(unsubscribed_at, ?),
       complained_at = COALESCE(complained_at, ?),
       tracked = COALESCE(CAST(? AS integer), tracked)
     WHERE id = ?`,
    [
      status, d.deliveredAt, d.bouncedAt, d.bounceReason, d.openCount ?? 0, d.firstOpenedAt, d.clickCount ?? 0,
      d.lastClickedAt ?? "", d.lastClickedAt, d.unsubscribedAt, d.complainedAt,
      d.tracked === null ? null : d.tracked ? 1 : 0, logId,
    ],
  );
}

export interface EmailLogResult {
  requestId: string;
  /** Matched a template version known to this CMS. */
  matched: boolean;
  /** This requestId was already logged (row updated, not duplicated). */
  duplicate: boolean;
  logId: number;
  /** For a template that lists documents: how many CMS links the email should have had and how many were minted. */
  documentLinks?: { expected: number; issued: number };
  /** Things Salesforce should fix, e.g. "no_cms_document_links". */
  warnings?: string[];
}

/**
 * An email of a template with a document list must carry CMS view links (POST /crm/view-links). When none
 * were minted for its requestId, Salesforce built the email from storage addresses instead, which skips
 * the watermark, the tracking and the recall.
 */
export async function documentLinkReport(
  tdb: TenantDb,
  tenantId: number,
  lc: CrmEmailTemplateLifecycle | null,
  requestId: string,
  status: EmailLogStatus,
): Promise<Pick<EmailLogResult, "documentLinks" | "warnings">> {
  // A template published with its links written into the body needs no call: its emails carry them already.
  const expected = lc && !templateHasLinksInBody(lc) ? buildCrmTemplateFile(lc, { documents: await loadTemplateDocuments(tdb, lc) }).attachments.length : 0;
  if (expected === 0) return {};
  const row = await tdb.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM crm_email_view_links WHERE tenant_id = ? AND request_id = ?",
    [tenantId, requestId],
  );
  const issued = Number(row?.n ?? 0);
  return {
    documentLinks: { expected, issued },
    ...(status === "sent" && issued === 0 ? { warnings: ["no_cms_document_links"] } : {}),
  };
}

/**
 * What is kept of the reported field values: the picklist choices only. A picklist value is approved wording, so the
 * CMS can show which wording a rep sent. A text field can hold a doctor's name, so its value is checked (see
 * withFieldWarnings) but never stored. Nothing is kept for an email whose template the CMS cannot match.
 */
function storableFieldValues(lc: CrmEmailTemplateLifecycle | null, values: Record<string, string> | null): string | null {
  if (!lc || !values) return null;
  const picklists = new Set(parseTemplateFields(lc.fields_json).filter((f) => f.type === "picklist").map((f) => f.key));
  const kept = Object.fromEntries(Object.entries(values).filter(([key]) => picklists.has(key)));
  return Object.keys(kept).length > 0 ? JSON.stringify(kept) : null;
}

/**
 * Add what is wrong with the rep's field values to the report's warnings, judged against the fields the template was
 * approved and sent with. Nothing is rejected: the email is already out; Salesforce is told what to fix.
 */
function withFieldWarnings(
  base: Pick<EmailLogResult, "documentLinks" | "warnings">,
  lc: CrmEmailTemplateLifecycle | null,
  entry: EmailLogInput,
): Pick<EmailLogResult, "documentLinks" | "warnings"> {
  if (!lc) return base;
  const fields = fieldsForWire(parseTemplateFields(lc.fields_json));
  // Only a report that carries the values can be judged: one that leaves them out (an integration that does not send
  // them) is not told that its fields are missing.
  if (fields.length === 0 || !entry.fieldValues) return base;
  const problems = fieldValueProblems(fields, entry.fieldValues, entry.status === "sent");
  return problems.length === 0 ? base : { ...base, warnings: [...(base.warnings ?? []), ...problems] };
}

const DB_STATUS: Record<EmailLogStatus, string> = { queued: "pending", sent: "sent", failed: "failed" };

/**
 * Record (or update) one reported email for the tenant. Idempotent per requestId:
 *  - same requestId, other template → request_id_conflict (409)
 *  - a 'sent' report is never downgraded back to 'queued'
 * A template the CMS cannot match is still recorded (matched: false) so no log is lost.
 */
export async function recordEmailLog(
  tdb: TenantDb,
  tenantId: number,
  entry: EmailLogInput,
  ip: string | null,
): Promise<EmailLogResult> {
  const lc = await resolveLoggedTemplate(tdb, tenantId, entry.cmsDocumentId, entry.templateVersion);
  const now = new Date().toISOString().replace("T", " ").slice(0, 19);
  const dbStatus = DB_STATUS[entry.status];

  const existing = await tdb.get<{ id: number; cms_document_id: string | null; status: string }>(
    "SELECT id, cms_document_id, status FROM crm_email_send_log WHERE tenant_id = ? AND request_id = ?",
    [tenantId, entry.requestId],
  );

  if (existing) {
    if (existing.cms_document_id && existing.cms_document_id !== entry.cmsDocumentId) {
      throw new CrmEmailTemplateServiceError(
        "request_id_conflict",
        "This requestId was already logged for a different template. Use a new requestId.",
      );
    }
    const keepStatus = existing.status === "sent" && dbStatus === "pending";
    await tdb.run(
      `UPDATE crm_email_send_log SET
         status = ?, error = ?, message_id = COALESCE(?, message_id),
         sent_at = COALESCE(?, sent_at), channel = ?, rep_name = COALESCE(?, rep_name),
         lifecycle_id = COALESCE(?, lifecycle_id), template_version = COALESCE(CAST(? AS integer), template_version),
         placeholder_values = COALESCE(?, placeholder_values),
         is_test = GREATEST(is_test, CAST(? AS integer)),
         attempts = attempts + 1, updated_at = ?
       WHERE id = ?`,
      [
        keepStatus ? existing.status : dbStatus,
        keepStatus ? null : entry.status === "failed" ? (entry.statusMessage ?? "failed") : null,
        entry.messageId,
        entry.sentAt,
        entry.channel,
        entry.repName,
        lc?.id ?? null,
        lc?.version ?? entry.templateVersion,
        storableFieldValues(lc, entry.fieldValues),
        entry.isTest ? 1 : 0,
        now,
        existing.id,
      ],
    );
    await applyDelivery(tdb, existing.id, entry.delivery);
    const fragmentWarnings = await recordFragments(tdb, existing.id, entry.fragments);
    return { requestId: entry.requestId, matched: Boolean(lc), duplicate: true, logId: existing.id, ...withWarnings(withFieldWarnings(await documentLinkReport(tdb, tenantId, lc, entry.requestId, entry.status), lc, entry), fragmentWarnings) };
  }

  // tenant_id is injected by the tenant wrapper.
  const inserted = await tdb.get<{ id: number }>(
    `INSERT INTO crm_email_send_log
       (lifecycle_id, request_id, recipient_email, crm_record_ref, status, error, message_id,
        initiated_by_ip, initiated_at, attempts, cms_document_id, template_version, channel,
        rep_name, sent_at, updated_at, placeholder_values, is_test)
     VALUES (CAST(? AS integer), ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, CAST(? AS integer), ?, ?, ?, ?, ?, CAST(? AS integer))
     RETURNING id`,
    [
      lc?.id ?? null,
      entry.requestId,
      entry.recipientMasked ?? "(not provided)",
      entry.crmRecordRef,
      dbStatus,
      entry.status === "failed" ? (entry.statusMessage ?? "failed") : null,
      entry.messageId,
      ip,
      now,
      entry.cmsDocumentId,
      lc?.version ?? entry.templateVersion,
      entry.channel,
      entry.repName,
      entry.sentAt ?? (entry.status === "sent" ? now : null),
      now,
      storableFieldValues(lc, entry.fieldValues),
      entry.isTest ? 1 : 0,
    ],
  );
  await applyDelivery(tdb, inserted!.id, entry.delivery);
  const fragmentWarnings = await recordFragments(tdb, inserted!.id, entry.fragments);
  return { requestId: entry.requestId, matched: Boolean(lc), duplicate: false, logId: inserted!.id, ...withWarnings(withFieldWarnings(await documentLinkReport(tdb, tenantId, lc, entry.requestId, entry.status), lc, entry), fragmentWarnings) };
}

/**
 * The template row an email was composed from: by cmsDocumentId (what Salesforce
 * stores) and, when given, the version — in ANY status, because the email was
 * sent when the template was live even if it has since been withdrawn.
 */
export async function resolveLoggedTemplate(
  tdb: TenantDb,
  tenantId: number,
  cmsDocumentId: string,
  version: number | null,
): Promise<CrmEmailTemplateLifecycle | null> {
  if (version !== null) {
    const exact = await tdb.get<CrmEmailTemplateLifecycle>(
      `SELECT * FROM crm_email_template_lifecycle
        WHERE tenant_id = ? AND cms_document_id = ? AND version = ?
        ORDER BY id DESC LIMIT 1`,
      [tenantId, cmsDocumentId, version],
    );
    if (exact) return exact;
  }
  return (
    (await tdb.get<CrmEmailTemplateLifecycle>(
      `SELECT * FROM crm_email_template_lifecycle
        WHERE tenant_id = ? AND cms_document_id = ?
        ORDER BY (crm_status = 'published') DESC, id DESC LIMIT 1`,
      [tenantId, cmsDocumentId],
    )) ?? null
  );
}

export interface TemplateUsage {
  sent: number;
  failed: number;
  queued: number;
  lastSentAt: string | null;
}

/** Usage of every template version of a tenant, keyed by lifecycle id. */
export async function getTemplateUsage(tdb: TenantDb, tenantId: number): Promise<Map<number, TemplateUsage>> {
  const rows = await tdb.all<{ lifecycle_id: number; status: string; n: number; last_sent: string | null }>(
    `SELECT lifecycle_id, status, COUNT(*) AS n, MAX(sent_at) AS last_sent
       FROM crm_email_send_log
      WHERE tenant_id = ? AND lifecycle_id IS NOT NULL AND is_test = 0  -- G2: test sends are not usage
      GROUP BY lifecycle_id, status`,
    [tenantId],
  );
  const out = new Map<number, TemplateUsage>();
  for (const r of rows) {
    const u = out.get(r.lifecycle_id) ?? { sent: 0, failed: 0, queued: 0, lastSentAt: null };
    const n = Number(r.n);
    if (r.status === "sent") u.sent += n;
    else if (r.status === "failed") u.failed += n;
    else u.queued += n;
    if (r.last_sent && (!u.lastSentAt || r.last_sent > u.lastSentAt)) u.lastSentAt = r.last_sent;
    out.set(r.lifecycle_id, u);
  }
  return out;
}

/** G1: usage of every fragment version, keyed by its lifecycle id: emails sent with it, and their opens and clicks. */
export interface FragmentUsage {
  sent: number;
  opened: number;
  clicked: number;
  lastSentAt: string | null;
}

export async function getFragmentUsage(tdb: TenantDb, tenantId: number): Promise<Map<number, FragmentUsage>> {
  const rows = await tdb.all<{ fragment_lifecycle_id: number; sent: number; opened: number; clicked: number; last_sent: string | null }>(
    `SELECT f.fragment_lifecycle_id,
            COUNT(*) AS sent,
            SUM(CASE WHEN COALESCE(l.open_count, 0) > 0 THEN 1 ELSE 0 END) AS opened,
            SUM(CASE WHEN COALESCE(l.click_count, 0) > 0 THEN 1 ELSE 0 END) AS clicked,
            MAX(l.sent_at) AS last_sent
       FROM crm_email_send_log_fragments f
       JOIN crm_email_send_log l ON l.id = f.log_id
      WHERE f.tenant_id = ? AND f.fragment_lifecycle_id IS NOT NULL AND l.status = 'sent' AND l.is_test = 0  -- test sends are not usage
      GROUP BY f.fragment_lifecycle_id`,
    [tenantId],
  );
  return new Map(rows.map((r) => [Number(r.fragment_lifecycle_id), { sent: Number(r.sent), opened: Number(r.opened), clicked: Number(r.clicked), lastSentAt: r.last_sent }]));
}

/** G1: the fragments of each listed email, in order, named by the fragment version they were matched to. */
export async function fragmentsByLog(tdb: TenantDb, logIds: number[]): Promise<Map<number, Array<{ cmsDocumentId: string; name: string | null; contentHash: string | null; lifecycleId: number | null }>>> {
  const out = new Map<number, Array<{ cmsDocumentId: string; name: string | null; contentHash: string | null; lifecycleId: number | null }>>();
  if (logIds.length === 0) return out;
  const rows = await tdb.all<{ log_id: number; cms_document_id: string; content_hash: string | null; fragment_lifecycle_id: number | null; template_name: string | null }>(
    `SELECT f.log_id, f.cms_document_id, f.content_hash, f.fragment_lifecycle_id, lc.template_name
       FROM crm_email_send_log_fragments f
       LEFT JOIN crm_email_template_lifecycle lc ON lc.id = f.fragment_lifecycle_id
      WHERE f.log_id IN (${logIds.map(() => "?").join(", ")})
      ORDER BY f.log_id, f.position`,
    logIds,
  );
  for (const r of rows) {
    const list = out.get(Number(r.log_id)) ?? [];
    list.push({ cmsDocumentId: r.cms_document_id, name: r.template_name, contentHash: r.content_hash, lifecycleId: r.fragment_lifecycle_id });
    out.set(Number(r.log_id), list);
  }
  return out;
}

/** G1: the emails that carried a fragment version (newest first), for the fragment's own send history. */
export async function getFragmentSendHistory(tdb: TenantDb, tenantId: number, fragmentLifecycleId: number): Promise<CrmEmailSendLog[]> {
  return tdb.all<CrmEmailSendLog>(
    `SELECT l.* FROM crm_email_send_log l
      WHERE l.tenant_id = ? AND l.id IN (SELECT log_id FROM crm_email_send_log_fragments WHERE fragment_lifecycle_id = ?)
      ORDER BY l.initiated_at DESC, l.id DESC LIMIT 100`,
    [tenantId, fragmentLifecycleId],
  );
}
