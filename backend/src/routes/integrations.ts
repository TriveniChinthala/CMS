// ---------------------------------------------------------------------------
// CRM Integration Routes
//
// POST /api/integrations/crm/email-templates/:id/publish — publish approved template to CRM
//   Called by admin UI after approval; also usable by automation.
//   Uses existing session auth (tenant admin user action).
//
// POST /api/integrations/crm/email-log — Salesforce / the iPad report an email they sent
//   The CMS does NOT send these emails: it publishes the approved template to
//   Salesforce, and Salesforce / the iPad send the email with their own mail
//   settings. Each reports back which template was used and the outcome
//   (queued | sent | failed), so the CMS can show template usage.
//   Authenticated via Bearer API key (scope 'crm:send-email', issued by the
//   platform administrator). Idempotent per requestId; one entry or a batch.
//
// GET  /api/integrations/crm/ping — connection test / heartbeat (same key).
//
// POST /api/integrations/crm/send-email — RETIRED (410): the CMS no longer sends.
//
// Hardening:
//   - Scope check: the API key must carry scope 'crm:send-email'.
//   - Rate limiter: abstract RateLimitStore interface, in-memory by default.
//     A Postgres-backed implementation can be swapped in without changing callers.
//
// Mounted at /integrations in routes/index.ts.
// ---------------------------------------------------------------------------

import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth.js";
import { requireTenantAdmin } from "../middleware/requireTenantAdmin.js";
import { db as rawDb } from "../db/pg/index.js";
import { getTenantDb } from "../db/pg/tenantDb.js";
import { resolveApiKey } from "../services/mcpKeys.js";
import {
  publishApprovedTemplateToCrm,
  crmErrorHttpStatus,
  CrmEmailTemplateServiceError,
} from "../services/crmEmailTemplates.js";
import { isCrmEmailFeatureEnabled } from "../services/crmOAuth.js";
import { isPrivateHost, resolvePublicBaseUrl } from "../services/crmConnectionInfo.js";
import { mintViewLinks, revokeViewLinks, VIEW_LINK_MAX_DOCUMENTS } from "../services/crmEmailViewLinks.js";
import {
  EMAIL_LOG_MAX_BATCH,
  maskEmail,
  normalizeEmailLog,
  recordEmailLog,
  type EmailLogResult,
} from "../services/crmEmailLog.js";
import {
  isCrmEmailConnectionEnabled,
  recordCrmConnectionEvent,
  type CrmConnectionOutcome,
} from "../services/crmEmailConnection.js";
import { logger } from "../lib/logger.js";

const router: IRouter = Router();

// ---------------------------------------------------------------------------
// Rate-limiter store interface
// Callers depend only on this interface; the in-memory store is the default.
// A Postgres-backed implementation can be provided via setRateLimitStore().
// ---------------------------------------------------------------------------

export interface RateLimitStore {
  /** Returns true if the key is within the allowed window, false if rate-limited. */
  check(key: string, maxRequests: number, windowMs: number): boolean | Promise<boolean>;
  /** Explicitly record a hit (called only after check() returns true). */
  record(key: string): void | Promise<void>;
}

interface Bucket { hits: number; windowStart: number }

/**
 * In-memory rate-limit store (default).
 * Buckets expire lazily on check(); for multi-process deployments swap in a
 * DB-backed store via setRateLimitStore().
 */
class InMemoryRateLimitStore implements RateLimitStore {
  private readonly buckets = new Map<string, Bucket>();

  check(key: string, maxRequests: number, windowMs: number): boolean {
    const now = Date.now();
    let b = this.buckets.get(key);
    if (!b || now - b.windowStart >= windowMs) {
      b = { hits: 0, windowStart: now };
      this.buckets.set(key, b);
    }
    return b.hits < maxRequests;
  }

  record(key: string): void {
    const b = this.buckets.get(key);
    if (b) b.hits += 1;
  }

  /** Sweep expired buckets — call from a scheduler wrapped in an advisory lock. */
  sweep(windowMs: number): number {
    const now = Date.now();
    let removed = 0;
    for (const [k, b] of this.buckets) {
      if (now - b.windowStart >= windowMs) {
        this.buckets.delete(k);
        removed++;
      }
    }
    return removed;
  }
}

/** Exported so the scheduler can call sweep() under an advisory lock. */
export const inMemoryRateLimitStore = new InMemoryRateLimitStore();
let _rateLimitStore: RateLimitStore = inMemoryRateLimitStore;

export function setRateLimitStore(store: RateLimitStore): void {
  _rateLimitStore = store;
}

// Rate limit: default 60/min, configurable via CRM_SEND_RATE_LIMIT_PER_MINUTE.
export function getCrmSendRateLimitMax(): number {
  const envVal = process.env.CRM_SEND_RATE_LIMIT_PER_MINUTE;
  if (envVal) {
    const parsed = parseInt(envVal, 10);
    if (!isNaN(parsed) && parsed > 0) return parsed;
  }
  return 60;
}
const RATE_LIMIT_WINDOW_MS = 60_000;

// ---------------------------------------------------------------------------
// Helper: authenticate iPad/CRM requests using Bearer API key.
// Scope check: send-email / ping need a key with the 'crm:send-email' scope,
// which only the platform (super) administrator can issue.
// ---------------------------------------------------------------------------
async function resolveBearerKey(
  req: Request,
  requireScope?: string,
): Promise<{ tenantId: number; keyId: number } | null> {
  const header = req.header("authorization") ?? "";
  const rawKey = header.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : "";
  if (!rawKey) return null;
  const resolved = await resolveApiKey(rawDb, rawKey);
  if (!resolved) return null;

  if (requireScope) {
    const scopes: string[] = Array.isArray(resolved.scopes) ? resolved.scopes : [];
    // Send/ping keys are issued by the platform administrator with exactly the
    // 'crm:send-email' scope; a '*' (tenant-created, all-purpose) key is not enough.
    const hasScope =
      requireScope === "crm:send-email"
        ? scopes.includes(requireScope)
        : scopes.includes("*") || scopes.includes(requireScope);
    if (!hasScope) return null;
  }

  return { tenantId: resolved.tenantId, keyId: resolved.keyId };
}

// ---------------------------------------------------------------------------
// POST /crm/email-templates/:id/publish
// Admin-triggered: session-auth, tenant-admin only.
// ---------------------------------------------------------------------------
router.post(
  "/crm/email-templates/:id/publish",
  requireUser,
  requireTenantAdmin,
  async (req: Request, res: Response): Promise<void> => {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const id = parseInt(rawId ?? "", 10);
    if (!id || id <= 0) {
      res.status(400).json({ error: "invalid_id" });
      return;
    }

    try {
      const updated = await publishApprovedTemplateToCrm(rawDb, {
        lifecycleId: id,
        tenantId: req.tenantId!,
        actorId: req.session.userId ?? null,
        actorIp: req.ip,
        baseUrl: resolvePublicBaseUrl(req),
      });
      res.json(updated);
    } catch (err) {
      if (err instanceof CrmEmailTemplateServiceError) {
        res.status(crmErrorHttpStatus(err.code)).json({ error: err.code, message: err.message });
        return;
      }
      throw err;
    }
  },
);

// ---------------------------------------------------------------------------
// Shared preamble of the Salesforce -> CMS calls (email-log, view-links, revoke):
// Bearer key + scope, rate limit, the Approved Email switch (platform admin),
// the connection switch (per tenant), and connection-history recording.
// ---------------------------------------------------------------------------
type CrmCallRecord = (
  outcome: CrmConnectionOutcome,
  extra?: { code?: string | null; message?: string | null; requestId?: string | null; reported?: "queued" | "sent" | "failed" },
) => Promise<void>;

async function crmCall(req: Request, res: Response, limiterPrefix: string) {
  const auth = await resolveBearerKey(req, "crm:send-email");
  if (!auth) {
    res.status(401).json({
      error: "missing_or_invalid_api_key",
      detail: "Authorization: Bearer <api-key> required. Key must have scope 'crm:send-email'.",
    });
    return null;
  }
  const maxReqs = getCrmSendRateLimitMax();
  const rlKey = `${limiterPrefix}:${auth.tenantId}:${auth.keyId}`;
  if (!(await _rateLimitStore.check(rlKey, maxReqs, RATE_LIMIT_WINDOW_MS))) {
    logger.warn({ tenantId: auth.tenantId, keyId: auth.keyId, limiterPrefix }, "CRM call rate limited");
    res.setHeader("Retry-After", "60");
    res.status(429).json({
      error: "rate_limit_exceeded",
      detail: `Maximum ${maxReqs} requests per ${RATE_LIMIT_WINDOW_MS / 1000}s exceeded. Batch entries (up to ${EMAIL_LOG_MAX_BATCH} per request) instead of calling once per email.`,
    });
    return null;
  }
  await _rateLimitStore.record(rlKey);
  const tdb = getTenantDb(rawDb, auth.tenantId);
  const rec: CrmCallRecord = (outcome, extra = {}) =>
    recordCrmConnectionEvent(tdb, auth.tenantId, { kind: "log", outcome, keyId: auth.keyId, ip: req.ip ?? null, ...extra });
  if (!(await isCrmEmailFeatureEnabled(tdb))) {
    await rec("refused", { code: "crm_email_disabled", message: "Approved Email is switched off for this tenant." });
    res.status(403).json({ error: "crm_email_disabled", detail: "The Approved Email function is switched off for this tenant." });
    return null;
  }
  if (!(await isCrmEmailConnectionEnabled(tdb, auth.tenantId))) {
    await rec("refused", { code: "crm_connection_disabled", message: "Disabled for this tenant." });
    res.status(403).json({
      error: "crm_connection_disabled",
      detail: "The Salesforce email connection is disabled for this tenant. Contact your administrator.",
    });
    return null;
  }
  return { auth, tdb, rec };
}

// ---------------------------------------------------------------------------
// POST /crm/email-log
// Salesforce / iPad report emails THEY sent. Bearer API key auth, no session.
// Body: one entry { requestId, cmsDocumentId, status, ... } or a batch
// { entries: [ ... up to 50 ] }. See services/crmEmailLog.ts for the fields.
// ---------------------------------------------------------------------------
router.post("/crm/email-log", async (req: Request, res: Response): Promise<void> => {
  const ctx = await crmCall(req, res, "crm-log");
  if (!ctx) return;
  const { auth, tdb, rec } = ctx;

  const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
  const isBatch = Array.isArray(body.entries);
  const rawEntries: unknown[] = isBatch ? (body.entries as unknown[]) : [body];
  if (rawEntries.length === 0 || rawEntries.length > EMAIL_LOG_MAX_BATCH) {
    await rec("client_error", { code: "invalid_batch_size" });
    res.status(400).json({
      error: "invalid_batch_size",
      detail: `Send between 1 and ${EMAIL_LOG_MAX_BATCH} entries per request.`,
    });
    return;
  }

  type EntryOutcome =
    | ({ ok: true } & EmailLogResult)
    | { ok: false; requestId: string | null; error: string; message: string; fields?: unknown };
  const results: EntryOutcome[] = [];
  for (const raw of rawEntries) {
    const requestId =
      raw && typeof raw === "object" && typeof (raw as Record<string, unknown>).requestId === "string"
        ? ((raw as Record<string, unknown>).requestId as string).slice(0, 100)
        : null;
    try {
      const entry = normalizeEmailLog(raw);
      const r = await recordEmailLog(tdb, auth.tenantId, entry, req.ip ?? null);
      results.push({ ok: true, ...r });
      await rec("success", {
        requestId: entry.requestId,
        reported: entry.status,
        code: r.matched ? (r.warnings?.[0] ?? null) : "template_unmatched",
        message: r.matched
          ? r.warnings?.includes("no_cms_document_links")
            ? `${entry.cmsDocumentId} ${entry.status}; the email has no CMS document links (call /crm/view-links before sending)`
            : `${entry.cmsDocumentId} ${entry.status}`
          : `Template ${entry.cmsDocumentId} is not known to the CMS`,
      });
    } catch (err) {
      if (err instanceof CrmEmailTemplateServiceError) {
        results.push({
          ok: false,
          requestId,
          error: err.code,
          message: err.message,
          fields: (err.details as { fields?: unknown } | undefined)?.fields,
        });
        await rec("client_error", { requestId, code: err.code, message: err.message });
      } else {
        await rec("server_error", { requestId, code: "internal_error", message: err instanceof Error ? err.message : String(err) });
        throw err;
      }
    }
  }

  if (!isBatch) {
    const only = results[0];
    if (only.ok) {
      res.json(only);
      return;
    }
    res.status(crmErrorHttpStatus(only.error)).json(only);
    return;
  }
  const accepted = results.filter((r) => r.ok).length;
  res.status(accepted === results.length ? 200 : 207).json({ accepted, rejected: results.length - accepted, results });
});

// ---------------------------------------------------------------------------
// POST /crm/view-links
// Salesforce asks for the view-only CMS links of the documents a rep attached to
// ONE email, before it builds the email. The doctor opens them inside the CMS
// (see routes/publicView.ts); no storage URL is ever sent.
// Body: { requestId, templateCmsDocumentId, documents?: ["Allergo_P-2026-0085", ...], expiresInDays?, recipientEmail? }
// The template's main document is always linked (first, marked "main": true); `documents` lists the extra
// ones the rep attached, and leaving it out links every document the template allows.
// The link opens the document straight away. recipientEmail is optional; only a masked
// form is kept, to show next to the email in the log.
// ---------------------------------------------------------------------------
router.post("/crm/view-links", async (req: Request, res: Response): Promise<void> => {
  const ctx = await crmCall(req, res, "crm-links");
  if (!ctx) return;
  const { auth, tdb, rec } = ctx;
  const b = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
  const requestId = typeof b.requestId === "string" ? b.requestId.trim().slice(0, 100) : "";
  const templateId = typeof b.templateCmsDocumentId === "string" ? b.templateCmsDocumentId.trim() : "";
  const documents = Array.isArray(b.documents) ? b.documents.filter((d): d is string => typeof d === "string" && d.trim() !== "").map((d) => d.trim()) : [];
  const recipientEmail = typeof b.recipientEmail === "string" && b.recipientEmail.trim() ? b.recipientEmail.trim() : null;
  if (!requestId || !templateId || documents.length > VIEW_LINK_MAX_DOCUMENTS) {
    await rec("client_error", { code: "invalid_view_links_request", requestId: requestId || null });
    res.status(400).json({
      error: "invalid_view_links_request",
      detail: `requestId and templateCmsDocumentId are required, with at most ${VIEW_LINK_MAX_DOCUMENTS} documents.`,
    });
    return;
  }
  if (recipientEmail && !maskEmail(recipientEmail)) {
    await rec("client_error", { code: "invalid_recipient_email", requestId });
    res.status(400).json({ error: "invalid_recipient_email", detail: "recipientEmail must be a valid email address." });
    return;
  }
  const baseUrl = resolvePublicBaseUrl(req);
  const links = await mintViewLinks(tdb, auth.tenantId, {
    requestId,
    templateCmsDocumentId: templateId,
    documents,
    recipientEmail,
    expiresInDays: typeof b.expiresInDays === "number" ? b.expiresInDays : null,
    keyId: auth.keyId,
    baseUrl,
  });
  await rec("success", { requestId, code: "view_links_minted", message: `${links.filter((l) => l.ok).length}/${links.length} link(s) for ${templateId}` });
  // Every link is built on this server's public address, so a doctor's click comes back to the CMS that made it.
  // A local, private or non-HTTPS address cannot be relied on from a doctor's mail client (set PUBLIC_BASE_URL): say so.
  res.json({ requestId, baseUrl, ...(isPrivateHost(new URL(baseUrl).host) || !baseUrl.startsWith("https://") ? { warning: "base_url_not_public" } : {}), links });
});

// ---------------------------------------------------------------------------
// POST /crm/view-links/revoke  { requestId, reason? } — recall an email: its links stop working.
// ---------------------------------------------------------------------------
router.post("/crm/view-links/revoke", async (req: Request, res: Response): Promise<void> => {
  const ctx = await crmCall(req, res, "crm-links");
  if (!ctx) return;
  const { auth, tdb, rec } = ctx;
  const requestId = typeof req.body?.requestId === "string" ? req.body.requestId.trim().slice(0, 100) : "";
  if (!requestId) {
    await rec("client_error", { code: "requestId_required" });
    res.status(400).json({ error: "requestId_required" });
    return;
  }
  const revoked = await revokeViewLinks(tdb, auth.tenantId, requestId, typeof req.body?.reason === "string" ? req.body.reason : null);
  await rec("success", { requestId, code: "view_links_revoked", message: `${revoked} link(s) revoked` });
  res.json({ requestId, revoked });
});

// ---------------------------------------------------------------------------
// POST /crm/send-email — RETIRED. The CMS no longer sends the approved emails.
// ---------------------------------------------------------------------------
router.post("/crm/send-email", async (req: Request, res: Response): Promise<void> => {
  const auth = await resolveBearerKey(req, "crm:send-email");
  if (!auth) {
    res.status(401).json({ error: "missing_or_invalid_api_key" });
    return;
  }
  res.status(410).json({
    error: "send_email_retired",
    detail:
      "The CMS no longer sends approved emails: Salesforce / the iPad send them. " +
      "Report each sent email to POST /api/integrations/crm/email-log instead.",
  });
});

// ---------------------------------------------------------------------------
// GET /crm/ping
// Lets Salesforce (or an admin with curl) verify URL + key + scope without
// sending an email, and records the connection as seen. A scheduled Apex job
// calling this keeps the state fresh between sends.
// ---------------------------------------------------------------------------
router.get("/crm/ping", async (req: Request, res: Response): Promise<void> => {
  const auth = await resolveBearerKey(req, "crm:send-email");
  if (!auth) {
    res.status(401).json({
      error: "missing_or_invalid_api_key",
      detail: "Authorization: Bearer <api-key> required. Key must have scope 'crm:send-email'.",
    });
    return;
  }
  const tdb = getTenantDb(rawDb, auth.tenantId);
  if (!(await isCrmEmailFeatureEnabled(tdb))) {
    res.status(403).json({ error: "crm_email_disabled", detail: "The Approved Email function is switched off for this tenant." });
    return;
  }
  const enabled = await isCrmEmailConnectionEnabled(tdb, auth.tenantId);
  await recordCrmConnectionEvent(tdb, auth.tenantId, {
    kind: "ping",
    outcome: enabled ? "success" : "refused",
    keyId: auth.keyId,
    ip: req.ip ?? null,
    code: enabled ? null : "crm_connection_disabled",
  });
  if (!enabled) {
    res.status(403).json({ error: "crm_connection_disabled", ok: false });
    return;
  }
  res.json({ ok: true, enabled: true, serverTime: new Date().toISOString() });
});

export default router;
