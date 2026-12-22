/**
 * G1 part 1 (sprint 7, migration 193): Approved Email fragments, Veeva Vault's "Email Fragments".
 *
 * A fragment is an approved block about ONE product that a rep may drop into a template's fragment slot. It is an
 * email template of kind 'fragment' and goes through the template pipeline unchanged (editor, submit, review document
 * on the MLR engine, approval binding, publish, status outbox, recall cascade, expiry reminders). What differs:
 *
 *   - It is published to Salesforce's /cms/v1/email-fragment receiver, never to /cms/v1/email-template, so a fragment
 *     can never be sent on its own as an email.
 *   - It must have exactly one product, no rep fields and no slot of its own.
 *   - Required content (ISI, fair balance, PI link, company address) never sits in a fragment (decision D-7): it stays
 *     in the template, so "every email carries the ISI" stays provable from the template alone. The product's
 *     required-content check therefore does not apply to fragments.
 *
 * A template offers fragments with a {{insertEmailFragments}} slot. The slot settings (how many per email, restricted
 * to the template's product, an optional allow-list) are snapshotted at submit, bound into the approval hash and sent
 * with the template. Fragments are approved and versioned on their own, as in Vault.
 *
 * Sending with fragments (rendering into the slot, each fragment's hash check, the Sent Email record) is sprint 8.
 * Until then Salesforce refuses to send a template with a slot, so nothing goes out with the slot unfilled.
 */
import type { Db } from "../db/pg/index.js";
import { db as rawDb } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { CrmEmailTemplateServiceError } from "./crmEmailTemplateError.js";
import { createNotification } from "./notifications.js";
import { logger } from "../lib/logger.js";

/** The slot placeholder a template body carries where the rep's fragments go. */
export const FRAGMENT_SLOT_TOKEN = "insertEmailFragments";
const SLOT_RE = /\{\{\s*insertEmailFragments\s*\}\}/i;

/** Hard ceiling on fragments per email (D-6: per template, default 0–3, the author may change it). */
export const MAX_FRAGMENTS_PER_EMAIL = 5;
export const MAX_ALLOWED_FRAGMENTS = 50;
const CMS_ID_RE = /^[A-Za-z0-9_.-]{1,80}$/;

export type CrmKind = "template" | "fragment";

export interface FragmentSlot {
  min: number;
  max: number;
  /** Only fragments of the template's own product (default on). */
  restrictToProduct: boolean;
  /** Explicit allow-list of fragment CMS ids; empty = any approved fragment that passes the product rule. */
  allowedFragmentCmsDocumentIds: string[];
}

export const DEFAULT_FRAGMENT_SLOT: FragmentSlot = { min: 0, max: 3, restrictToProduct: true, allowedFragmentCmsDocumentIds: [] };

export function kindOf(raw: string | null | undefined): CrmKind {
  return raw === "fragment" ? "fragment" : "template";
}

/** True when any of the texts carries the {{insertEmailFragments}} slot. */
export function hasFragmentSlot(texts: Array<string | null | undefined>): boolean {
  return texts.some((t) => !!t && SLOT_RE.test(t));
}

/** How many times the slot appears (a template has at most one). */
function slotCount(texts: Array<string | null | undefined>): number {
  return texts.reduce((n, t) => n + (t ? (t.match(new RegExp(SLOT_RE.source, "gi"))?.length ?? 0) : 0), 0);
}

/**
 * Validate slot settings from the client. Undefined/null → the default slot. Throws invalid_crm_metadata with a
 * field error, like validateCrmMetadata, so the submit dialog shows it under the slot settings.
 */
export function validateFragmentSlot(input: unknown): FragmentSlot {
  if (input === undefined || input === null) return { ...DEFAULT_FRAGMENT_SLOT, allowedFragmentCmsDocumentIds: [] };
  const src = (typeof input === "object" && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  const fail = (message: string): never => {
    throw new CrmEmailTemplateServiceError("invalid_crm_metadata", "CRM metadata is invalid.", { fields: { fragmentSlot: message } });
  };
  const num = (v: unknown, dflt: number): number => (v === undefined || v === null || v === "" ? dflt : Number(v));
  const min = num(src.min, DEFAULT_FRAGMENT_SLOT.min);
  const max = num(src.max, DEFAULT_FRAGMENT_SLOT.max);
  if (!Number.isInteger(min) || min < 0 || min > MAX_FRAGMENTS_PER_EMAIL) fail(`The minimum number of fragments must be 0–${MAX_FRAGMENTS_PER_EMAIL}.`);
  if (!Number.isInteger(max) || max < 1 || max > MAX_FRAGMENTS_PER_EMAIL) fail(`The maximum number of fragments must be 1–${MAX_FRAGMENTS_PER_EMAIL}.`);
  if (min > max) fail("The minimum number of fragments cannot be more than the maximum.");
  const restrictToProduct = src.restrictToProduct === undefined ? true : src.restrictToProduct === true;
  const rawIds = src.allowedFragmentCmsDocumentIds === undefined ? [] : src.allowedFragmentCmsDocumentIds;
  if (!Array.isArray(rawIds)) fail("The allowed fragments must be a list.");
  const ids = [...new Set((rawIds as unknown[]).map((v) => String(v ?? "").trim()).filter(Boolean))];
  if (ids.length > MAX_ALLOWED_FRAGMENTS) fail(`At most ${MAX_ALLOWED_FRAGMENTS} fragments may be listed.`);
  const bad = ids.filter((id) => !CMS_ID_RE.test(id));
  if (bad.length > 0) fail(`Invalid fragment id(s): ${bad.join(", ")}.`);
  return { min, max, restrictToProduct, allowedFragmentCmsDocumentIds: ids.sort() };
}

export function parseFragmentSlot(raw: string | null | undefined): FragmentSlot | null {
  if (!raw) return null;
  try {
    return validateFragmentSlot(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** The canonical JSON stored on the lifecycle and hashed into the approval (key order fixed). */
export function fragmentSlotJson(slot: FragmentSlot): string {
  return JSON.stringify({
    min: slot.min,
    max: slot.max,
    restrictToProduct: slot.restrictToProduct,
    allowedFragmentCmsDocumentIds: [...slot.allowedFragmentCmsDocumentIds].sort(),
  });
}

/** A fragment row other templates may list: its latest live version (approved or published). */
interface FragmentRef {
  cms_document_id: string;
  product_id: number | null;
  crm_status: string;
}

async function liveFragmentsByCmsId(tdb: TenantDb, ids: string[]): Promise<Map<string, FragmentRef>> {
  const out = new Map<string, FragmentRef>();
  if (ids.length === 0) return out;
  const rows = await tdb.all<FragmentRef>(
    `SELECT cms_document_id, product_id, crm_status FROM crm_email_template_lifecycle
      WHERE crm_kind = 'fragment' AND crm_status IN ('approved', 'published', 'publish_failed')
        AND cms_document_id IN (${ids.map(() => "?").join(", ")})`,
    ids,
  );
  for (const r of rows) out.set(r.cms_document_id, r);
  return out;
}

/**
 * Submit-time rules for the kind. Returns the slot to snapshot (templates with a slot) or null.
 *
 *   fragment: exactly one product; no slot; no rep fields (a fragment is fixed approved wording).
 *   template: at most one slot; slot settings only with a slot; listed fragments must be approved or published
 *             fragments, and of the template's product when the slot is restricted to it.
 */
export async function assertKindRules(
  tdb: TenantDb,
  kind: CrmKind,
  meta: { productId: number | null; fields: unknown[]; fragmentSlot?: unknown } | null,
  texts: Array<string | null | undefined>,
): Promise<FragmentSlot | null> {
  if (kind === "fragment") {
    if (!meta?.productId) {
      throw new CrmEmailTemplateServiceError("invalid_crm_metadata", "A fragment is about exactly one product: pick the document it is about.", {
        fields: { productId: "A fragment needs a product." },
      });
    }
    if (hasFragmentSlot(texts)) {
      throw new CrmEmailTemplateServiceError("unsupported_tokens", "A fragment cannot hold a fragment slot ({{insertEmailFragments}}). Remove it.", {
        tokens: [FRAGMENT_SLOT_TOKEN],
      });
    }
    if ((meta.fields?.length ?? 0) > 0) {
      throw new CrmEmailTemplateServiceError("invalid_crm_metadata", "A fragment has no rep fields: its wording is fixed when it is approved.", {
        fields: { fields: "Remove the rep fields from this fragment." },
      });
    }
    return null;
  }
  const slots = slotCount(texts);
  if (slots > 1) {
    throw new CrmEmailTemplateServiceError("unsupported_tokens", "An email can have only one fragment slot ({{insertEmailFragments}}).", {
      tokens: [FRAGMENT_SLOT_TOKEN],
    });
  }
  if (slots === 0) return null;
  const slot = validateFragmentSlot(meta?.fragmentSlot);
  if (slot.allowedFragmentCmsDocumentIds.length > 0) {
    const live = await liveFragmentsByCmsId(tdb, slot.allowedFragmentCmsDocumentIds);
    const unknown = slot.allowedFragmentCmsDocumentIds.filter((id) => !live.has(id));
    if (unknown.length > 0) {
      throw new CrmEmailTemplateServiceError("invalid_crm_metadata", `Not an approved fragment: ${unknown.join(", ")}.`, {
        fields: { fragmentSlot: `Only approved or published fragments can be listed (${unknown.join(", ")}).` },
      });
    }
    if (slot.restrictToProduct) {
      const other = slot.allowedFragmentCmsDocumentIds.filter((id) => live.get(id)!.product_id !== (meta?.productId ?? null));
      if (other.length > 0) {
        throw new CrmEmailTemplateServiceError("invalid_crm_metadata", `These fragments are about another product: ${other.join(", ")}.`, {
          fields: { fragmentSlot: `The slot is restricted to the email's product; ${other.join(", ")} are about another product.` },
        });
      }
    }
  }
  return slot;
}

/** The `fragmentSlot` the template push carries (absent without a slot). */
export function fragmentSlotForWire(raw: string | null | undefined): Record<string, unknown> {
  const slot = parseFragmentSlot(raw);
  return slot
    ? { fragmentSlot: { min: slot.min, max: slot.max, restrictToProduct: slot.restrictToProduct, allowedFragmentCmsDocumentIds: slot.allowedFragmentCmsDocumentIds } }
    : {};
}

/**
 * Salesforce's fragment receiver. An explicit endpoints_json.email_fragment wins; otherwise it sits next to the
 * template receiver (/cms/v1/email-template → /cms/v1/email-fragment). Never falls back to the template URL: an org
 * without the fragment receiver must refuse the push, not store a fragment as a sendable template.
 */
export function fragmentEndpointFrom(endpoints: Record<string, string>, templateUrl: string): string {
  if (endpoints.email_fragment) return endpoints.email_fragment;
  const url = (templateUrl ?? "").trim();
  const m = url.match(/^(.*\/cms\/v1\/)email-?template\/?$/i);
  return m ? `${m[1]}email-fragment` : "";
}

/**
 * The fragment push (contract: review-sprint7/G1_contract.md §1). Built from the template payload the CMS would send,
 * so every rule that payload follows (approved links only, hashes, product matching) holds for fragments too; the
 * subject, rep fields, market and sender do not apply to a block and are dropped.
 */
export function toFragmentPayload(templatePayload: Record<string, unknown>, lc: { template_name: string | null; content_type: string | null }): Record<string, unknown> {
  const {
    subject: _subject, templateName: _name, fields: _fields, allowedCountries: _c, languageCode: _l, sender: _s,
    consentCheck: _cc, fragmentSlot: _fs, ...rest
  } = templatePayload;
  return {
    ...rest,
    fragmentName: lc.template_name ?? "",
    contentType: lc.content_type === "non_promotional" ? "non_promotional" : "promotional",
  };
}

/**
 * Sprint 7: tell a template's owner (and the tenant admins) when its slot needs fragments (min ≥ 1) but none is
 * usable any more: every listed fragment was withdrawn or expired, or none of its product is published. Reps would
 * not be able to send it. Told once; cleared when a fragment is usable again. Run by the 15-minute status sync.
 */
export async function sweepFragmentSlots(tdb: TenantDb, nowIso: string = new Date().toISOString().replace("T", " ").slice(0, 19)): Promise<number> {
  const templates = await tdb.all<{ id: number; template_name: string | null; email_template_key: string; submitted_by: number | null; product_id: number | null; fragment_slot_json: string; fragment_slot_alerted_at: string | null }>(
    `SELECT id, template_name, email_template_key, submitted_by, product_id, fragment_slot_json, fragment_slot_alerted_at
       FROM crm_email_template_lifecycle
      WHERE crm_kind = 'template' AND crm_status = 'published' AND fragment_slot_json IS NOT NULL`,
    [],
  );
  let alerted = 0;
  for (const t of templates) {
    const slot = parseFragmentSlot(t.fragment_slot_json);
    if (!slot || slot.min < 1) continue;
    const params: unknown[] = [nowIso];
    let where = "crm_kind = 'fragment' AND crm_status = 'published' AND (valid_until IS NULL OR valid_until > ?)";
    if (slot.allowedFragmentCmsDocumentIds.length > 0) {
      where += ` AND cms_document_id IN (${slot.allowedFragmentCmsDocumentIds.map(() => "?").join(", ")})`;
      params.push(...slot.allowedFragmentCmsDocumentIds);
    }
    if (slot.restrictToProduct) {
      where += " AND product_id = ?";
      params.push(t.product_id ?? -1);
    }
    const usable = await tdb.get<{ n: number }>(`SELECT COUNT(*) AS n FROM crm_email_template_lifecycle WHERE ${where}`, params);
    const none = Number(usable?.n ?? 0) === 0;
    if (none && !t.fragment_slot_alerted_at) {
      const name = t.template_name || t.email_template_key;
      const message = `"${name}" needs at least ${slot.min} email fragment${slot.min === 1 ? "" : "s"}, but none it may use is published any more. Reps cannot send it until a fragment is approved and published again.`;
      const admins = await tdb.all<{ id: number }>(
        `SELECT u.id FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
          WHERE r.slug = 'tenant-admin' AND COALESCE(u.status, 'active') = 'active'`,
        [],
      );
      const notify = new Set<number>(admins.map((a) => a.id));
      if (t.submitted_by) notify.add(t.submitted_by);
      for (const u of notify) await createNotification(tdb, u, "crm_email_review", message, null, "/app/admin/crm-email-templates");
      await tdb.run("UPDATE crm_email_template_lifecycle SET fragment_slot_alerted_at = ? WHERE id = ?", [nowIso, t.id]);
      logger.warn({ lifecycleId: t.id }, "crm-fragments: template slot has no usable fragment");
      alerted++;
    } else if (!none && t.fragment_slot_alerted_at) {
      await tdb.run("UPDATE crm_email_template_lifecycle SET fragment_slot_alerted_at = NULL WHERE id = ?", [t.id]);
    }
  }
  return alerted;
}

/** sweepFragmentSlots for every tenant with a published template that has a slot. Run by the status sync. */
export async function sweepAllFragmentSlots(db: Db = rawDb): Promise<number> {
  const tenants = await db.all<{ tenant_id: number }>(
    `SELECT DISTINCT tenant_id FROM crm_email_template_lifecycle
      WHERE crm_kind = 'template' AND crm_status = 'published' AND fragment_slot_json IS NOT NULL`,
    [],
  );
  let n = 0;
  for (const t of tenants) {
    try {
      n += await sweepFragmentSlots(getTenantDb(db, t.tenant_id));
    } catch (err) {
      logger.error({ err, tenantId: t.tenant_id }, "crm-fragments: slot sweep failed");
    }
  }
  return n;
}
