/**
 * Outbound webhooks — Roadmap #16
 * (schema: pg-migrations/066_webhooks.sql)
 *
 * Event-driven notification to external systems. The fan-out is hooked into
 * services/notifications.ts's `sendNotification`, which every one of the ~23
 * existing notification call sites already goes through. That is the whole
 * design: ONE choke point, so every trigger the app already has — stage
 * transitions, approvals, SLA breaches, expiry, delegations, AI pre-review —
 * gets webhook delivery without being instrumented individually, and a trigger
 * added tomorrow gets it for free. There is deliberately no second event bus.
 *
 * SECRETS. AES-256-GCM at rest, key derived from SESSION_SECRET with the salt
 * `sciagen-webhook-secret-v1`, which is DISTINCT from the SSO / SES / SMTP /
 * MS Graph / CRM / S3 / Canva salts, per the rule stated in
 * services/emailConfig.ts. The full set in use today:
 *   sciagen-s3-secret-v1        services/storageConfig.ts
 *   sciagen-sso-secret-v1       services/sso.ts
 *   sciagen-ses-secret-v1       services/emailConfig.ts
 *   sciagen-smtp-secret-v1      services/emailConfig.ts
 *   sciagen-ms-graph-secret-v1  services/emailConfig.ts
 *   sciagen-crm-secret-v1       services/crmOAuth.ts
 *   sciagen-webhook-secret-v1   (this file)
 *   sciagen-canva-secret-v1     services/canva.ts
 *
 * Encrypted and NOT hashed — the opposite of services/mcpKeys.ts, and
 * deliberately so. An MCP API key is hashed because only the caller ever needs
 * the raw value and the server merely has to recognise it. A webhook secret has
 * to be USED by the server on every single delivery, to compute the
 * HMAC-SHA256 of the outbound body. A one-way hash could not do that. The
 * plaintext is still never returned by any API: it is shown once at creation
 * and masked forever after, the same contract the MCP key UI has.
 *
 * DELIVERY is fire-and-forget from the caller's perspective, matching the
 * `void writeAudit(...)` / `void logActivity(...)` convention used throughout
 * this codebase. A dead or slow external endpoint must never block or fail the
 * real operation that triggered it — a stage transition does not get to fail
 * because somebody's Zapier hook is down.
 */

import crypto from "node:crypto";
import { db as rawDb } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { config } from "../config/env.js";
import { logger } from "../lib/logger.js";
import { assertPublicIssuer } from "./sso.js";

// ---------------------------------------------------------------------------
// Secret encryption — distinct salt, see the module header
// ---------------------------------------------------------------------------

const WEBHOOK_ENC_KEY = crypto.scryptSync(
  config.sessionSecret,
  "sciagen-webhook-secret-v1",
  32,
);

export function encryptWebhookSecret(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", WEBHOOK_ENC_KEY, iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${enc.toString("base64")}`;
}

export function decryptWebhookSecret(stored: string): string {
  const [ver, ivB64, tagB64, dataB64] = stored.split(":");
  if (ver !== "v1" || !ivB64 || !tagB64 || !dataB64) {
    throw new Error("bad_secret_format");
  }
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    WEBHOOK_ENC_KEY,
    Buffer.from(ivB64, "base64"),
  );
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(dataB64, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

/** 32 random bytes, hex. Shown to the admin once, then never again. */
export function generateWebhookSecret(): string {
  return `whsec_${crypto.randomBytes(32).toString("hex")}`;
}

/**
 * The signature the receiving endpoint verifies: HMAC-SHA256 of the EXACT
 * bytes of the request body, keyed by the shared secret, sent as
 * `X-Webhook-Signature: sha256=<hex>`.
 *
 * Exported so the test suite can recompute it independently rather than
 * asserting against a value this file produced — a self-consistency check
 * would pass even if the scheme were wrong.
 */
export function signPayload(secret: string, body: string): string {
  return `sha256=${crypto.createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface WebhookRow {
  id: number;
  name: string;
  url: string;
  secret_enc: string;
  event_types: string[];
  is_active: boolean;
  created_by: number;
  created_at: string;
  updated_at: string | null;
}

/** What an API is allowed to return: identical, minus the secret. */
export type PublicWebhook = Omit<WebhookRow, "secret_enc">;

export interface WebhookDeliveryRow {
  id: number;
  webhook_id: number;
  event_type: string;
  payload: unknown;
  response_status: number | null;
  attempt_count: number;
  delivered_at: string | null;
  last_error: string | null;
  created_at: string;
}

export class WebhookValidationError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "WebhookValidationError";
  }
}

export const MAX_WEBHOOK_NAME_LENGTH = 120;
/** Enough for real fan-out, low enough to bound the work one event can start. */
export const MAX_WEBHOOKS_PER_TENANT = 25;

// ---------------------------------------------------------------------------
// Delivery tuning
// ---------------------------------------------------------------------------

export const DEFAULT_WEBHOOK_TIMEOUT_MS = 5_000;
/** One initial attempt plus two retries. */
export const DEFAULT_WEBHOOK_MAX_ATTEMPTS = 3;
export const DEFAULT_WEBHOOK_BACKOFF_MS = 400;

export interface DeliveryOptions {
  maxAttempts?: number;
  timeoutMs?: number;
  /** Linear backoff base: attempt N waits backoffMs * N before retrying. */
  backoffMs?: number;
}

export interface DeliveryOutcome {
  attempts: number;
  delivered: boolean;
  lastStatus: number | null;
  lastError: string | null;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export function normaliseWebhookName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name) throw new WebhookValidationError("name_required", "A name is required.");
  if (name.length > MAX_WEBHOOK_NAME_LENGTH) {
    throw new WebhookValidationError(
      "name_too_long",
      `A name may be at most ${MAX_WEBHOOK_NAME_LENGTH} characters.`,
    );
  }
  return name;
}

/**
 * Validate a destination URL.
 *
 * The SSRF check reuses `assertPublicIssuer` from services/sso.ts rather than
 * reimplementing it. That function is the codebase's one piece of "resolve this
 * admin-supplied hostname and refuse loopback / private / link-local / cloud
 * metadata addresses" logic, and a webhook URL is exactly the same sink as an
 * OIDC issuer URL: a tenant admin names a host, and the server makes an
 * outbound request to it. A second copy would be a second place for the
 * blocklist to fall behind. Only the ERROR CODES are re-labelled, so a webhook
 * admin is not told their "issuer" was rejected.
 *
 * Like the SSO path, plain http to localhost is permitted outside production —
 * which is what lets the test suite point a webhook at a real local server and
 * exercise the whole delivery path, signature included.
 */
export async function assertDeliverableUrl(raw: unknown): Promise<string> {
  const url = typeof raw === "string" ? raw.trim() : "";
  if (!url) throw new WebhookValidationError("url_required", "A destination URL is required.");
  if (url.length > 2000) {
    throw new WebhookValidationError("url_too_long", "That URL is too long.");
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new WebhookValidationError("invalid_url", "That is not a valid URL.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new WebhookValidationError("invalid_url", "A webhook URL must be http or https.");
  }

  try {
    await assertPublicIssuer(url);
  } catch (e) {
    const reason = (e as Error).message;
    if (reason === "issuer_must_be_https") {
      throw new WebhookValidationError("url_must_be_https", "A webhook URL must use https.");
    }
    if (reason === "issuer_blocked_address") {
      throw new WebhookValidationError(
        "url_blocked_address",
        "That host resolves to a private or loopback address and cannot be used.",
      );
    }
    if (reason === "issuer_unresolvable") {
      throw new WebhookValidationError("url_unresolvable", "That host could not be resolved.");
    }
    throw new WebhookValidationError("invalid_url", "That URL cannot be used.");
  }
  return url;
}

/**
 * Keep only event types the app can actually fire.
 *
 * `allowed` is passed in rather than imported. services/notifications.ts owns
 * the catalogue (TEMPLATE_REGISTRY) and imports THIS module for the fan-out, so
 * importing it back here at runtime would close an ESM cycle. The caller —
 * routes/admin/webhooks.ts — can import both, and does.
 */
export function normaliseEventTypes(raw: unknown, allowed: readonly string[]): string[] {
  if (!Array.isArray(raw)) {
    throw new WebhookValidationError("event_types_required", "Choose at least one event.");
  }
  const allowedSet = new Set(allowed);
  const picked = Array.from(new Set(raw.map((v) => String(v)))).filter((v) => allowedSet.has(v));
  if (picked.length === 0) {
    throw new WebhookValidationError("event_types_required", "Choose at least one event.");
  }
  return picked;
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

/** pg returns jsonb already parsed; tolerate a text round-trip anyway. */
function asEventTypes(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === "string") {
    try {
      const parsed = JSON.parse(v);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function hydrate(row: Record<string, unknown>): WebhookRow {
  return {
    id: Number(row.id),
    name: String(row.name),
    url: String(row.url),
    secret_enc: String(row.secret_enc),
    event_types: asEventTypes(row.event_types),
    is_active: row.is_active === true || row.is_active === 1,
    created_by: Number(row.created_by),
    created_at: String(row.created_at),
    updated_at: row.updated_at == null ? null : String(row.updated_at),
  };
}

export function toPublicWebhook(row: WebhookRow): PublicWebhook {
  const { secret_enc: _omit, ...rest } = row;
  void _omit;
  return rest;
}

export async function createWebhook(
  tdb: TenantDb,
  input: { name: string; url: string; eventTypes: string[]; createdBy: number; isActive?: boolean },
): Promise<{ webhook: PublicWebhook; secret: string }> {
  const count = await tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM webhooks");
  if (Number(count?.n ?? 0) >= MAX_WEBHOOKS_PER_TENANT) {
    throw new WebhookValidationError(
      "too_many_webhooks",
      `At most ${MAX_WEBHOOKS_PER_TENANT} webhooks can be configured. Delete one first.`,
    );
  }

  const secret = generateWebhookSecret();
  const res = await tdb.run(
    `INSERT INTO webhooks (name, url, secret_enc, event_types, is_active, created_by)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      input.name,
      input.url,
      encryptWebhookSecret(secret),
      JSON.stringify(input.eventTypes),
      input.isActive ?? true,
      input.createdBy,
    ],
  );
  const row = await getWebhook(tdb, Number(res.lastInsertRowid));
  if (!row) throw new Error("webhook could not be read back");
  // The plaintext secret is returned exactly once, here. Nothing else ever
  // hands it back — see toPublicWebhook.
  return { webhook: toPublicWebhook(row), secret };
}

export async function getWebhook(tdb: TenantDb, id: number): Promise<WebhookRow | null> {
  const row = await tdb.get<Record<string, unknown>>(
    `SELECT id, name, url, secret_enc, event_types, is_active, created_by, created_at, updated_at
       FROM webhooks WHERE id = ?`,
    [id],
  );
  return row ? hydrate(row) : null;
}

export async function listWebhooks(tdb: TenantDb): Promise<PublicWebhook[]> {
  const rows = await tdb.all<Record<string, unknown>>(
    `SELECT id, name, url, secret_enc, event_types, is_active, created_by, created_at, updated_at
       FROM webhooks ORDER BY created_at DESC`,
  );
  return rows.map((r) => toPublicWebhook(hydrate(r)));
}

export async function updateWebhook(
  tdb: TenantDb,
  id: number,
  patch: { name?: string; url?: string; eventTypes?: string[]; isActive?: boolean },
): Promise<PublicWebhook> {
  const existing = await getWebhook(tdb, id);
  if (!existing) {
    throw new WebhookValidationError("webhook_not_found", "That webhook does not exist.");
  }

  // Built column-by-column rather than as one statement with COALESCE, because
  // `is_active` is a genuine boolean: COALESCE(?, is_active) cannot tell "leave
  // it alone" from "set it to false" once the parameter is bound.
  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.name !== undefined) { sets.push("name = ?"); params.push(patch.name); }
  if (patch.url !== undefined) { sets.push("url = ?"); params.push(patch.url); }
  if (patch.eventTypes !== undefined) {
    sets.push("event_types = ?");
    params.push(JSON.stringify(patch.eventTypes));
  }
  if (patch.isActive !== undefined) { sets.push("is_active = ?"); params.push(patch.isActive); }
  if (sets.length === 0) return toPublicWebhook(existing);

  sets.push("updated_at = NOW()");
  await tdb.run(`UPDATE webhooks SET ${sets.join(", ")} WHERE id = ?`, [...params, id]);
  const row = await getWebhook(tdb, id);
  return toPublicWebhook(row!);
}

/**
 * Delete a webhook and, with it, its delivery log (the FK cascades).
 *
 * Unlike a binder, a webhook's history is operational telemetry rather than
 * filing information about regulated content, so there is nothing here worth
 * refusing a delete to protect. An admin who wants to stop delivery WITHOUT
 * losing the log has `is_active = false`, which is the reason that column
 * exists as well as the delete.
 */
export async function deleteWebhook(tdb: TenantDb, id: number): Promise<number> {
  const res = await tdb.run("DELETE FROM webhooks WHERE id = ?", [id]);
  return res.changes;
}

export async function listDeliveries(
  tdb: TenantDb,
  webhookId: number,
  limit = 50,
): Promise<WebhookDeliveryRow[]> {
  // LIMIT is inlined as a validated integer: the tenantDb SQL parser rejects a
  // parameterised LIMIT (same constraint the documents list works around).
  const safeLimit = Number.isInteger(limit) && limit > 0 && limit <= 200 ? limit : 50;
  return tdb.all<WebhookDeliveryRow>(
    `SELECT id, webhook_id, event_type, payload, response_status,
            attempt_count, delivered_at, last_error, created_at
       FROM webhook_deliveries
      WHERE webhook_id = ?
      ORDER BY id DESC
      LIMIT ${safeLimit}`,
    [webhookId],
  );
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

export interface WebhookEventPayload {
  event: string;
  tenant_id: number;
  document_id: number | null;
  occurred_at: string;
  data: Record<string, unknown>;
}

/**
 * Build the JSON body sent to the endpoint.
 *
 * The NotificationContext is passed through as `data`, but the recipient user
 * ids and email addresses are NOT. Those are internal routing details and
 * personal data; an external system is being told that an approval was issued
 * on a document, not who in the tenant got an email about it. Nothing in this
 * feature is a reason to start shipping staff PII to third-party endpoints.
 */
export function buildEventPayload(input: {
  tenantId: number;
  eventType: string;
  documentId: number | null;
  context: Record<string, unknown>;
  occurredAt?: Date;
}): WebhookEventPayload {
  return {
    event: input.eventType,
    tenant_id: input.tenantId,
    document_id: input.documentId,
    occurred_at: (input.occurredAt ?? new Date()).toISOString(),
    data: input.context,
  };
}

async function logAttempt(
  tdb: TenantDb,
  entry: {
    webhookId: number;
    eventType: string;
    payload: unknown;
    attempt: number;
    status: number | null;
    delivered: boolean;
    error: string | null;
  },
): Promise<void> {
  try {
    await tdb.run(
      `INSERT INTO webhook_deliveries
         (webhook_id, event_type, payload, response_status, attempt_count, delivered_at, last_error)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        entry.webhookId,
        entry.eventType,
        JSON.stringify(entry.payload),
        entry.status,
        entry.attempt,
        entry.delivered ? new Date().toISOString() : null,
        entry.error,
      ],
    );
  } catch (e) {
    // The log is the diagnostic, never the delivery. Losing a log row must not
    // turn into a thrown error on a fire-and-forget path.
    logger.error(
      { err: (e as Error).message, webhookId: entry.webhookId },
      "webhooks: delivery log insert failed",
    );
  }
}

/** Unwrap undici's opaque "fetch failed" into something an admin can act on. */
function describeNetworkError(e: unknown): string {
  const parts: string[] = [];
  let cur: unknown = e;
  for (let i = 0; i < 5 && cur; i++) {
    if (cur instanceof Error) {
      const code = (cur as NodeJS.ErrnoException).code;
      parts.push(code ? `${cur.message} (${code})` : cur.message);
      cur = (cur as Error & { cause?: unknown }).cause;
    } else {
      parts.push(String(cur));
      break;
    }
  }
  return [...new Set(parts.filter(Boolean))].join(" — ") || "fetch failed";
}

/**
 * Deliver one event to one webhook, with retries, logging EVERY attempt.
 *
 * Never throws. The whole point of this function is that its caller — which is
 * a user-facing operation like a stage transition — cannot be affected by what
 * happens here. A rejected promise escaping onto a `void`-ed call would become
 * an unhandled rejection and, depending on the Node flags, take the process
 * with it.
 *
 * Retries cover both "no HTTP response at all" (DNS, refused, timeout) and a
 * non-2xx response. A 4xx is retried too: this codebase has no way to know
 * whether a given endpoint's 429 or 409 is permanent, and three attempts over
 * about a second is cheap. What is NOT retried is a success.
 */
export async function deliverWebhook(
  tdb: TenantDb,
  webhook: WebhookRow,
  payload: WebhookEventPayload,
  opts: DeliveryOptions = {},
): Promise<DeliveryOutcome> {
  const maxAttempts = opts.maxAttempts ?? DEFAULT_WEBHOOK_MAX_ATTEMPTS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS;
  const backoffMs = opts.backoffMs ?? DEFAULT_WEBHOOK_BACKOFF_MS;

  let secret: string;
  try {
    secret = decryptWebhookSecret(webhook.secret_enc);
  } catch (e) {
    // A secret that will not decrypt (SESSION_SECRET rotated without re-keying)
    // is a configuration fault, not a transient one — retrying cannot fix it.
    // Log it as a single failed attempt so the admin sees WHY nothing arrives.
    await logAttempt(tdb, {
      webhookId: webhook.id,
      eventType: payload.event,
      payload,
      attempt: 1,
      status: null,
      delivered: false,
      error: `secret_decrypt_failed: ${(e as Error).message}`,
    });
    return { attempts: 1, delivered: false, lastStatus: null, lastError: "secret_decrypt_failed" };
  }

  // Signed over the EXACT bytes that are sent — serialise once and reuse, so
  // the signature can never drift from the body through a re-stringify.
  const body = JSON.stringify(payload);
  const signature = signPayload(secret, body);

  let lastStatus: number | null = null;
  let lastError: string | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let status: number | null = null;
    let error: string | null = null;
    let delivered = false;

    // A fresh AbortController per attempt: an aborted one stays aborted, so
    // reusing it would make every retry fail instantly.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(webhook.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "Sciagen-CMS-Webhook/1",
          "X-Webhook-Event": payload.event,
          "X-Webhook-Delivery-Attempt": String(attempt),
          "X-Webhook-Timestamp": payload.occurred_at,
          "X-Webhook-Signature": signature,
        },
        body,
        signal: controller.signal,
      });
      status = res.status;
      delivered = res.ok;
      if (!delivered) error = `http_${res.status}`;
      // The response body is deliberately not read or stored: it can be
      // arbitrarily large, and nothing in this feature consumes it.
    } catch (e) {
      error =
        controller.signal.aborted
          ? `timeout after ${timeoutMs}ms`
          : describeNetworkError(e);
    } finally {
      clearTimeout(timer);
    }

    lastStatus = status;
    lastError = error;

    await logAttempt(tdb, {
      webhookId: webhook.id,
      eventType: payload.event,
      payload,
      attempt,
      status,
      delivered,
      error,
    });

    if (delivered) return { attempts: attempt, delivered: true, lastStatus: status, lastError: null };
    if (attempt < maxAttempts) {
      await new Promise((r) => setTimeout(r, backoffMs * attempt));
    }
  }

  logger.warn(
    { webhookId: webhook.id, event: payload.event, lastStatus, lastError },
    "webhooks: delivery failed after all attempts",
  );
  return { attempts: maxAttempts, delivered: false, lastStatus, lastError };
}

/**
 * Active webhooks in this tenant that subscribe to `eventType`.
 *
 * The event-type membership test is done here rather than in SQL: the arrays
 * are tiny, and a `?| array[...]` jsonb operator is not something the tenantDb
 * SQL rewriter can parse — that would force this query onto the raw `Db` and a
 * hand-written tenant predicate, trading automatic isolation for nothing.
 */
export async function webhooksForEvent(
  tdb: TenantDb,
  eventType: string,
): Promise<WebhookRow[]> {
  const rows = await tdb.all<Record<string, unknown>>(
    `SELECT id, name, url, secret_enc, event_types, is_active, created_by, created_at, updated_at
       FROM webhooks WHERE is_active = true`,
  );
  return rows.map(hydrate).filter((w) => w.event_types.includes(eventType));
}

/**
 * THE FAN-OUT. Called (as `void dispatchWebhookEvent(...)`) from
 * services/notifications.ts's `sendNotification`.
 *
 * Swallows everything. This is the boundary between "an external system might
 * be interested" and "a reviewer is trying to approve a document", and nothing
 * on the far side of it may reach back across.
 */
export async function dispatchWebhookEvent(input: {
  tenantId: number;
  eventType: string;
  documentId: number | null;
  context: Record<string, unknown>;
  /**
   * The tenant handle to read webhooks and write the delivery log through.
   * Defaults to one built over the shared pool. Callers already holding a
   * TenantDb pass it so the fan-out runs on the same connection — which is
   * what lets the test suite exercise this inside its rollback transaction.
   */
  tdb?: TenantDb;
  options?: DeliveryOptions;
}): Promise<void> {
  try {
    const tdb = input.tdb ?? getTenantDb(rawDb, input.tenantId);
    const targets = await webhooksForEvent(tdb, input.eventType);
    if (targets.length === 0) return;

    const payload = buildEventPayload({
      tenantId: input.tenantId,
      eventType: input.eventType,
      documentId: input.documentId,
      context: input.context,
    });

    // Sequential rather than Promise.all: this already runs detached from the
    // request, so there is nothing to speed up, and a tenant with 25 webhooks
    // opening 25 simultaneous sockets on every stage transition is a worse
    // neighbour than one that takes a few hundred milliseconds longer.
    for (const webhook of targets) {
      await deliverWebhook(tdb, webhook, payload, input.options);
    }
  } catch (e) {
    logger.error(
      { err: (e as Error).message, tenantId: input.tenantId, event: input.eventType },
      "webhooks: fan-out failed",
    );
  }
}

/**
 * "Send test event" for the admin UI. Same delivery path, same signature, same
 * delivery log — the only difference is that the payload is a fixture and the
 * caller AWAITS the outcome so the screen can report it.
 */
export async function sendTestEvent(
  tdb: TenantDb,
  webhookId: number,
  opts: DeliveryOptions = {},
): Promise<DeliveryOutcome> {
  const webhook = await getWebhook(tdb, webhookId);
  if (!webhook) {
    throw new WebhookValidationError("webhook_not_found", "That webhook does not exist.");
  }
  const payload = buildEventPayload({
    tenantId: 0, // filled below — the tenant id is not exposed on TenantDb
    eventType: "webhook_test",
    documentId: null,
    context: { message: "This is a test delivery from Sciagen CMS." },
  });
  // The row itself is tenant-scoped by the wrapper, so re-deriving the tenant
  // id for the payload from the webhook's own row keeps them consistent.
  const owner = await tdb.get<{ tenant_id: number }>(
    "SELECT tenant_id FROM webhooks WHERE id = ?",
    [webhookId],
  );
  payload.tenant_id = Number(owner?.tenant_id ?? 0);
  return deliverWebhook(tdb, webhook, payload, opts);
}
