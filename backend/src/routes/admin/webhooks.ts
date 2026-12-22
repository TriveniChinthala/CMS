/**
 * Tenant-admin webhook management — Roadmap #16.
 *
 * Mounted at /api/admin/webhooks behind requireTenantAdmin (routes/admin/index.ts),
 * the same shape mcp-keys.ts has, and for the same reason: a webhook secret is a
 * credential that lets an external system trust traffic claiming to come from
 * this tenant, so issuing one is an administrative act.
 *
 * The secret is returned exactly once, from POST /, and never again — the MCP
 * API key contract, applied to the one other credential this app mints. Unlike
 * an MCP key it is stored reversibly encrypted rather than hashed, because the
 * server has to USE it on every delivery to sign the payload (see the header of
 * services/webhooks.ts).
 *
 * This router imports BOTH services/notifications.ts (for the event catalogue)
 * and services/webhooks.ts (for the CRUD). That is why event-type validation
 * lives here: webhooks.ts cannot import notifications.ts at runtime without
 * closing an ESM cycle, since notifications.ts imports webhooks.ts for the
 * fan-out.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index.js";
import { writeAudit } from "../../services/audit.js";
import { TEMPLATE_REGISTRY } from "../../services/notifications.js";
import {
  WebhookValidationError,
  assertDeliverableUrl,
  createWebhook,
  deleteWebhook,
  listDeliveries,
  listWebhooks,
  normaliseEventTypes,
  normaliseWebhookName,
  sendTestEvent,
  updateWebhook,
} from "../../services/webhooks.js";

const router: IRouter = Router();

/**
 * EventTypes that may NEVER be sent to an external endpoint, whatever a tenant
 * admin asks for.
 *
 * `mfa_otp` carries `verification_code` in its context — a live second factor.
 * Today it cannot reach the fan-out at all, because the MFA path calls
 * renderAuthEventEmail / sendRawEmail directly rather than sendNotification
 * (verified: no call site passes event_type "mfa_otp"). This list is the guard
 * for TOMORROW: the day somebody routes MFA mail through the common pipeline —
 * a perfectly reasonable refactor — a webhook subscribed to it would start
 * posting one-time codes to a third-party URL, and nothing else in the system
 * would object. Excluding it here means that refactor cannot silently become a
 * credential leak, and it also stops the admin UI offering a subscription that
 * would never deliver anything.
 */
const NEVER_WEBHOOKABLE: ReadonlySet<string> = new Set(["mfa_otp"]);

/** The catalogue the UI offers and this router validates against. */
const EVENT_CATALOGUE = TEMPLATE_REGISTRY
  .filter((t) => !NEVER_WEBHOOKABLE.has(t.key))
  .map((t) => ({
    key: t.key as string,
    label: t.label,
    trigger: t.triggerSummary,
  }));
const ALLOWED_EVENT_KEYS: readonly string[] = EVENT_CATALOGUE.map((e) => e.key);

function auditCtx(req: Request) {
  return {
    actorId: req.session.userId ?? null,
    actorType: "user" as const,
    tenantId: req.tenantId ?? null,
    module: "integrations",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    source: "api" as const,
  };
}

function parseId(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function sendWebhookError(res: Response, e: WebhookValidationError): void {
  const status = e.code === "webhook_not_found" ? 404 : e.code === "too_many_webhooks" ? 409 : 400;
  res.status(status).json({ error: e.code, message: e.message });
}

async function guard(
  req: Request,
  res: Response,
  label: string,
  fn: () => Promise<void>,
): Promise<void> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof WebhookValidationError) {
      sendWebhookError(res, e);
      return;
    }
    req.log?.error({ err: (e as Error).message }, label);
    res.status(500).json({ error: "webhook_request_failed" });
  }
}

// ---------------------------------------------------------------------------
// GET /event-types — what a webhook may subscribe to.
//
// Served from TEMPLATE_REGISTRY rather than a hand-kept list in the frontend,
// so adding an EventType to notifications.ts makes it subscribable with no
// further change here or in the UI. Declared before /:id.
// ---------------------------------------------------------------------------
router.get("/event-types", (_req: Request, res: Response) => {
  res.json({ eventTypes: EVENT_CATALOGUE });
});

router.get("/", async (req: Request, res: Response) => {
  await guard(req, res, "listing webhooks failed", async () => {
    res.json({ webhooks: await listWebhooks(req.tenantDb!) });
  });
});

router.post("/", async (req: Request, res: Response) => {
  await guard(req, res, "creating a webhook failed", async () => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = normaliseWebhookName(body.name);
    const url = await assertDeliverableUrl(body.url);
    const eventTypes = normaliseEventTypes(body.event_types, ALLOWED_EVENT_KEYS);

    const { webhook, secret } = await createWebhook(req.tenantDb!, {
      name,
      url,
      eventTypes,
      createdBy: req.session.userId!,
      isActive: body.is_active === undefined ? true : Boolean(body.is_active),
    });

    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "webhook.created",
      targetType: "webhooks",
      targetId: webhook.id,
      // The URL and subscribed events are configuration worth auditing; the
      // secret is not, and writeAudit's redactor would mask it anyway.
      after: { name, url, event_types: eventTypes, is_active: webhook.is_active },
    });

    // `secret` is shown exactly once. The client must persist it now — no
    // other response in this app ever returns it again.
    res.status(201).json({ webhook, secret });
  });
});

router.patch("/:id", async (req: Request, res: Response) => {
  await guard(req, res, "updating a webhook failed", async () => {
    const id = parseId(req.params.id);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const patch: Parameters<typeof updateWebhook>[2] = {};
    if (body.name !== undefined) patch.name = normaliseWebhookName(body.name);
    if (body.url !== undefined) patch.url = await assertDeliverableUrl(body.url);
    if (body.event_types !== undefined) {
      patch.eventTypes = normaliseEventTypes(body.event_types, ALLOWED_EVENT_KEYS);
    }
    if (body.is_active !== undefined) patch.isActive = Boolean(body.is_active);

    const webhook = await updateWebhook(req.tenantDb!, id, patch);
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "webhook.updated",
      targetType: "webhooks",
      targetId: id,
      after: {
        name: webhook.name,
        url: webhook.url,
        event_types: webhook.event_types,
        is_active: webhook.is_active,
      },
    });
    res.json({ webhook });
  });
});

router.delete("/:id", async (req: Request, res: Response) => {
  await guard(req, res, "deleting a webhook failed", async () => {
    const id = parseId(req.params.id);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }

    const removed = await deleteWebhook(req.tenantDb!, id);
    if (removed === 0) { res.status(404).json({ error: "not_found" }); return; }

    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "webhook.deleted",
      targetType: "webhooks",
      targetId: id,
    });
    res.status(204).end();
  });
});

// ---------------------------------------------------------------------------
// GET /:id/deliveries — the attempt log, newest first.
// ---------------------------------------------------------------------------
router.get("/:id/deliveries", async (req: Request, res: Response) => {
  await guard(req, res, "listing webhook deliveries failed", async () => {
    const id = parseId(req.params.id);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }

    const limitRaw = Number(req.query.limit);
    const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : 50;
    res.json({ deliveries: await listDeliveries(req.tenantDb!, id, limit) });
  });
});

// ---------------------------------------------------------------------------
// POST /:id/test — send a test event NOW and report the outcome.
//
// The one place delivery is awaited rather than fire-and-forget: the admin is
// standing in front of the screen asking "does this endpoint work", and the
// answer is the entire point of the request.
// ---------------------------------------------------------------------------
router.post("/:id/test", async (req: Request, res: Response) => {
  await guard(req, res, "sending a test webhook failed", async () => {
    const id = parseId(req.params.id);
    if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }

    const outcome = await sendTestEvent(req.tenantDb!, id);
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "webhook.test_sent",
      targetType: "webhooks",
      targetId: id,
      after: { delivered: outcome.delivered, status: outcome.lastStatus, attempts: outcome.attempts },
    });
    res.json({ outcome });
  });
});

export default router;
