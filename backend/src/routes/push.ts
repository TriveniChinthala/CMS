/**
 * Web Push subscription endpoints — Roadmap #17 (Mobile PWA).
 *
 * Mounted at /api/push (routes/index.ts). Every route is scoped to the CALLING
 * user: a subscription is a device belonging to a person, and there is no
 * surface here that reads, registers or removes somebody else's — knowing
 * another user's endpoint must not be enough to silence their notifications.
 *
 * Not tenant-admin gated, unlike the webhook admin: allowing notifications on
 * your own phone is a personal preference, the same kind of thing as the email
 * toggle on the profile page.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth.js";
import {
  PushValidationError,
  deletePushSubscription,
  getVapidPublicKey,
  isPushConfigured,
  listPushSubscriptions,
  normaliseSubscription,
  savePushSubscription,
} from "../services/pushNotifications.js";

const router: IRouter = Router();
router.use(requireUser);

/**
 * GET /api/push/public-key — the VAPID PUBLIC key, for the browser's
 * `applicationServerKey`. The private half never leaves the server.
 *
 * `configured: false` is a normal answer, not an error: a deployment without
 * VAPID keys simply has push switched off, and the UI hides the control rather
 * than offering something that cannot work.
 */
router.get("/public-key", (_req: Request, res: Response) => {
  res.json({ configured: isPushConfigured(), publicKey: getVapidPublicKey() });
});

/** GET /api/push/subscriptions — this user's own registered devices. */
router.get("/subscriptions", async (req: Request, res: Response) => {
  try {
    const subs = await listPushSubscriptions(req.tenantDb!, req.session.userId!);
    // The keys are the browser's own public key and salt, but there is no
    // reason for the UI to have them — it only needs to show which devices are
    // registered and let the user remove one.
    res.json({
      subscriptions: subs.map((s) => ({
        id: s.id,
        endpoint: s.endpoint,
        user_agent: s.user_agent,
        created_at: s.created_at,
      })),
    });
  } catch (e) {
    req.log?.error({ err: (e as Error).message }, "listing push subscriptions failed");
    res.status(500).json({ error: "push_request_failed" });
  }
});

/**
 * POST /api/push/subscribe — register (or refresh) this browser.
 *
 * Idempotent on the endpoint, so the client may call it on every page load
 * without producing duplicate registrations that would double every push.
 */
router.post("/subscribe", async (req: Request, res: Response) => {
  try {
    const subscription = normaliseSubscription((req.body ?? {}).subscription ?? req.body);
    const row = await savePushSubscription(req.tenantDb!, {
      userId: req.session.userId!,
      subscription,
      userAgent: req.get("user-agent") ?? null,
    });
    res.status(201).json({ subscription: { id: row.id, endpoint: row.endpoint } });
  } catch (e) {
    if (e instanceof PushValidationError) {
      res.status(400).json({ error: e.code, message: e.message });
      return;
    }
    req.log?.error({ err: (e as Error).message }, "saving a push subscription failed");
    res.status(500).json({ error: "push_request_failed" });
  }
});

/**
 * POST /api/push/unsubscribe — remove this browser's registration.
 *
 * A POST rather than a DELETE because the endpoint is a long URL and belongs in
 * a body, not a path segment or a query string.
 */
router.post("/unsubscribe", async (req: Request, res: Response) => {
  const endpoint = typeof (req.body ?? {}).endpoint === "string" ? req.body.endpoint.trim() : "";
  if (!endpoint) {
    res.status(400).json({ error: "endpoint_required" });
    return;
  }
  try {
    const removed = await deletePushSubscription(req.tenantDb!, req.session.userId!, endpoint);
    if (removed === 0) {
      // Also the answer for an endpoint belonging to another user or tenant:
      // the delete matched nothing, and saying so reveals nothing about whose
      // device it might have been.
      res.status(404).json({ error: "not_found" });
      return;
    }
    res.status(204).end();
  } catch (e) {
    req.log?.error({ err: (e as Error).message }, "removing a push subscription failed");
    res.status(500).json({ error: "push_request_failed" });
  }
});

export default router;
