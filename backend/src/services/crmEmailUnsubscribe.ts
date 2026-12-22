// ---------------------------------------------------------------------------
// Unsubscribe from Approved Email (migration 183).
//
// Every Approved Email carries <cms>/api/public/unsubscribe/<token>. Salesforce (UnsubscribeLink.cls) signs the token
// with this tenant's key; the token is
//     base64url(JSON payload) "." base64url(HMAC-SHA256(key, base64url(JSON payload)))
// with payload { v: 1, k: <key id>, s: <Sent_Email__c id>, p: <Product__c id | null>, pn: <product name | null>,
// x: <expiry, epoch seconds> }. No address or name is in the link.
//
// The doctor's choice (this product, or all promotional email) is recorded here — once per sent email and scope —
// and posted to Salesforce (CMSConsentReceiver: POST /services/apexrest/cms/v1/consent-optout), which writes a new
// consent capture and stops sending. A failed post stays pending and is retried every 15 minutes; after
// ALERT_AFTER_HOURS without success the tenant admins are told (the opt-out must reach the CRM promptly: Gmail/Yahoo
// expect 48 hours at most).
// ---------------------------------------------------------------------------

import crypto from "node:crypto";
import { db as rawDb, type Db } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { logger } from "../lib/logger.js";
import { writeAudit } from "./audit.js";
import {
  decryptCrmSecret,
  encryptCrmSecret,
  fetchSalesforceToken,
  fetchWithRetry,
  getCrmOAuthSettings,
  getCrmEndpoint,
  isHttpsUrl,
  parseEndpointsJson,
  type CrmOAuthRow,
} from "./crmOAuth.js";
import { createNotification } from "./notifications.js";

export const ALERT_AFTER_HOURS = 24;
export const GIVE_UP_AFTER_HOURS = 24 * 7;

export interface UnsubscribeTokenPayload {
  v: number;
  k: string;
  s: string;
  p: string | null;
  pn: string | null;
  x: number;
}

export interface VerifiedToken {
  tenantId: number;
  keyId: string;
  payload: UnsubscribeTokenPayload;
}

const b64url = (buf: Buffer): string => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s: string): Buffer => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");

// ---------------------------------------------------------------------------
// The per-tenant signing key (platform admin)
// ---------------------------------------------------------------------------

/**
 * Creates (or rotates) the tenant's unsubscribe signing key. The secret is returned ONCE, for the platform admin to
 * paste into the Salesforce org's Approved Email Setting with the key id; only its encrypted form is kept. Rotating
 * invalidates links in emails already sent with the old key — do it only when the key is compromised.
 */
export async function createUnsubscribeKey(tdb: TenantDb): Promise<{ keyId: string; secret: string }> {
  const keyId = `uk_${crypto.randomBytes(9).toString("base64url")}`;
  const secret = crypto.randomBytes(32).toString("base64");
  const now = new Date().toISOString().replace("T", " ").slice(0, 19);
  const updated = await tdb.run(
    `UPDATE tenant_crm_oauth_settings
        SET unsubscribe_key_id = ?, unsubscribe_key_enc = ?, unsubscribe_key_created_at = ?`,
    [keyId, encryptCrmSecret(secret), now],
  );
  if (updated.changes === 0) {
    throw new Error("crm_not_configured: set up the tenant's Salesforce connection before creating an unsubscribe key");
  }
  return { keyId, secret };
}

// ---------------------------------------------------------------------------
// Token verification (public)
// ---------------------------------------------------------------------------

/** Verifies a token from a link. Null for anything not genuine, unknown or expired — the page says so the same way. */
export async function verifyUnsubscribeToken(token: string, nowMs = Date.now()): Promise<VerifiedToken | null> {
  if (typeof token !== "string" || token.length > 1200 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) return null;
  const [body, sig] = token.split(".");
  let payload: UnsubscribeTokenPayload;
  try {
    payload = JSON.parse(fromB64url(body).toString("utf8")) as UnsubscribeTokenPayload;
  } catch {
    return null;
  }
  if (!payload || payload.v !== 1 || typeof payload.k !== "string" || typeof payload.s !== "string" || typeof payload.x !== "number") return null;
  if (!/^[a-zA-Z0-9]{15,18}$/.test(payload.s)) return null;
  if (payload.p != null && !/^[a-zA-Z0-9]{15,18}$/.test(payload.p)) return null;
  if (payload.x * 1000 < nowMs) return null;
  // Cross-tenant on purpose: the key id is the only way to find whose link this is.
  const row = await rawDb.get<{ tenant_id: number; unsubscribe_key_enc: string | null }>(
    "SELECT tenant_id, unsubscribe_key_enc FROM tenant_crm_oauth_settings WHERE unsubscribe_key_id = ?",
    [payload.k],
  );
  if (!row?.unsubscribe_key_enc) return null;
  let key: Buffer;
  try {
    key = Buffer.from(decryptCrmSecret(row.unsubscribe_key_enc), "base64");
  } catch {
    return null;
  }
  const expected = crypto.createHmac("sha256", key).update(body).digest();
  const given = fromB64url(sig);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  return { tenantId: row.tenant_id, keyId: payload.k, payload: { ...payload, pn: typeof payload.pn === "string" ? payload.pn.slice(0, 80) : null } };
}

/** For tests and tools: a token as Salesforce makes it. */
export function signUnsubscribeToken(payload: UnsubscribeTokenPayload, secretBase64: string): string {
  const body = b64url(Buffer.from(JSON.stringify(payload), "utf8"));
  const sig = crypto.createHmac("sha256", Buffer.from(secretBase64, "base64")).update(body).digest();
  return `${body}.${b64url(sig)}`;
}

// ---------------------------------------------------------------------------
// Recording the doctor's choice
// ---------------------------------------------------------------------------

export interface UnsubscribeRow {
  id: number;
  tenant_id: number;
  request_id: string;
  crm_sent_email_id: string;
  scope: "product" | "all";
  crm_product_id: string | null;
  product_name: string | null;
  channel: "link" | "one_click";
  unsubscribed_at: string;
  crm_status: "pending" | "pushed" | "failed";
  attempts: number;
  last_error: string | null;
  last_attempt_at: string | null;
  pushed_at: string | null;
  crm_consent_id: string | null;
  alerted_at: string | null;
}

/**
 * Records the opt-out (idempotent per sent email and scope; "product" without a product in the token becomes "all")
 * and tries to deliver it to Salesforce at once. The doctor's confirmation never waits on Salesforce: an undelivered
 * opt-out stays pending and the retry job finishes it.
 */
export async function recordUnsubscribe(
  verified: VerifiedToken,
  opts: { scope: "product" | "all"; channel: "link" | "one_click"; ip?: string | null; userAgent?: string | null },
): Promise<UnsubscribeRow> {
  const tdb = getTenantDb(rawDb, verified.tenantId);
  const scope = opts.scope === "product" && verified.payload.p ? "product" : "all";
  const ipHash = opts.ip ? crypto.createHash("sha256").update(`${verified.keyId}|${opts.ip}`).digest("hex") : null;
  const requestId = crypto.randomBytes(16).toString("hex");
  await tdb.run(
    `INSERT INTO crm_email_unsubscribes (request_id, crm_sent_email_id, scope, crm_product_id, product_name, channel, ip_hash, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (tenant_id, crm_sent_email_id, scope) DO NOTHING`,
    [requestId, verified.payload.s, scope, scope === "product" ? verified.payload.p : null, verified.payload.pn, opts.channel, ipHash,
      (opts.userAgent ?? "").slice(0, 300) || null],
  );
  const row = (await tdb.get<UnsubscribeRow>(
    "SELECT * FROM crm_email_unsubscribes WHERE crm_sent_email_id = ? AND scope = ?",
    [verified.payload.s, scope],
  ))!;
  if (row.request_id === requestId) {
    await writeAudit(rawDb, {
      actorId: null,
      actorType: "system",
      action: "crm_email.unsubscribed",
      targetType: "crm_email_unsubscribes",
      targetId: row.id,
      after: { scope, channel: opts.channel, crmSentEmailId: row.crm_sent_email_id, productId: row.crm_product_id },
      module: "crm_email_templates",
      tenantId: verified.tenantId,
    });
  }
  if (row.crm_status === "pending") {
    await pushUnsubscribe(tdb, row).catch((err) =>
      logger.warn({ err: (err as Error).message, unsubscribeId: row.id }, "crm-unsubscribe: first delivery failed; will retry"),
    );
  }
  return (await tdb.get<UnsubscribeRow>("SELECT * FROM crm_email_unsubscribes WHERE id = ?", [row.id]))!;
}

// ---------------------------------------------------------------------------
// Delivery to Salesforce
// ---------------------------------------------------------------------------

/**
 * The CRM endpoint: endpoints_json.consent_optout, else the email-template endpoint's Apex REST base with
 * /cms/v1/consent-optout (the receiver lives next to CMSEmailTemplateReceiver). "" when it cannot be worked out.
 */
export function consentOptOutEndpoint(settings: CrmOAuthRow | null): string {
  if (!settings) return "";
  try {
    const map = parseEndpointsJson(settings.endpoints_json);
    if (map.consent_optout) return map.consent_optout;
  } catch {
    /* fall through */
  }
  const template = getCrmEndpoint(settings, "email_template");
  const m = /^(https:\/\/[^/]+\/services\/apexrest)\//i.exec(template);
  return m ? `${m[1]}/cms/v1/consent-optout` : "";
}

const nowText = () => new Date().toISOString().replace("T", " ").slice(0, 19);

/** One delivery attempt. Updates the row either way; throws only on bookkeeping failure. */
export async function pushUnsubscribe(tdb: TenantDb, row: UnsubscribeRow): Promise<"pushed" | "pending"> {
  const settings = await getCrmOAuthSettings(tdb);
  const url = consentOptOutEndpoint(settings);
  let error: string | null = null;
  let consentId: string | null = null;
  if (!settings || !url || !isHttpsUrl(url)) {
    error = "The CRM consent endpoint is not configured (Salesforce connection, endpoint consent_optout).";
  } else {
    try {
      const token = await fetchSalesforceToken({
        accessTokenUrl: settings.access_token_url,
        clientId: settings.client_id,
        clientSecret: settings.client_secret_enc ? decryptCrmSecret(settings.client_secret_enc) : "",
        scope: settings.scope || undefined,
        clientAuth: settings.client_auth as "basic" | "body",
      });
      const res = await fetchWithRetry(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "X-Idempotency-Key": `unsubscribe-${row.request_id}` },
        body: JSON.stringify({
          requestId: row.request_id,
          sentEmailId: row.crm_sent_email_id,
          scope: row.scope,
          productId: row.crm_product_id,
          unsubscribedAt: `${row.unsubscribed_at.replace(" ", "T")}Z`,
        }),
        signal: AbortSignal.timeout(20_000),
      });
      const text = await res.text();
      let json: { success?: boolean; consentId?: string; error?: string } | null = null;
      try { json = JSON.parse(text); } catch { /* not JSON */ }
      if (res.ok && json?.success === true) {
        consentId = json.consentId ?? null;
      } else {
        error = `Salesforce HTTP ${res.status}: ${(json?.error ?? text).slice(0, 300)}`;
      }
    } catch (err) {
      error = (err as Error).message.slice(0, 300);
    }
  }
  if (!error) {
    await tdb.run(
      `UPDATE crm_email_unsubscribes
          SET crm_status = 'pushed', attempts = attempts + 1, last_attempt_at = ?, pushed_at = ?, crm_consent_id = ?, last_error = NULL
        WHERE id = ?`,
      [nowText(), nowText(), consentId, row.id],
    );
    return "pushed";
  }
  const ageHours = (Date.now() - Date.parse(`${row.unsubscribed_at.replace(" ", "T")}Z`)) / 3_600_000;
  await tdb.run(
    `UPDATE crm_email_unsubscribes
        SET crm_status = ?, attempts = attempts + 1, last_attempt_at = ?, last_error = ?
      WHERE id = ?`,
    [ageHours >= GIVE_UP_AFTER_HOURS ? "failed" : "pending", nowText(), error, row.id],
  );
  return "pending";
}

/** The retry job: every pending opt-out of every tenant; alerts tenant admins once when one is overdue. */
export async function retryPendingUnsubscribes(db: Db = rawDb): Promise<{ pushed: number; pending: number; alerted: number }> {
  const rows = await db.all<UnsubscribeRow>(
    "SELECT * FROM crm_email_unsubscribes WHERE crm_status = 'pending' ORDER BY id LIMIT 500",
  );
  let pushed = 0;
  let pending = 0;
  let alerted = 0;
  for (const row of rows) {
    const tdb = getTenantDb(db, row.tenant_id);
    const outcome = await pushUnsubscribe(tdb, row).catch(() => "pending" as const);
    if (outcome === "pushed") { pushed++; continue; }
    pending++;
    const ageHours = (Date.now() - Date.parse(`${row.unsubscribed_at.replace(" ", "T")}Z`)) / 3_600_000;
    if (ageHours >= ALERT_AFTER_HOURS && !row.alerted_at) {
      const admins = await tdb.all<{ id: number }>(
        `SELECT u.id FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
          WHERE r.slug = 'tenant-admin' AND COALESCE(u.status, 'active') = 'active'`,
      );
      for (const a of admins) {
        await createNotification(
          tdb, a.id, "crm_email_review",
          `An Approved Email unsubscribe has not reached Salesforce for ${Math.floor(ageHours)} hours. Check the Salesforce connection: the doctor must not receive further emails.`,
          null, "/app/admin/crm-email-templates",
        );
      }
      await tdb.run("UPDATE crm_email_unsubscribes SET alerted_at = ? WHERE id = ?", [nowText(), row.id]);
      logger.error({ unsubscribeId: row.id, tenantId: row.tenant_id, ageHours }, "crm-unsubscribe: opt-out overdue for Salesforce");
      alerted++;
    }
  }
  return { pushed, pending, alerted };
}
