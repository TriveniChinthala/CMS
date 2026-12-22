/**
 * Distribution tracking — /api/tracking/*.
 *
 * ---------------------------------------------------------------------------
 * THIS ROUTER IS PUBLIC AND MUST BE MOUNTED EARLY
 * ---------------------------------------------------------------------------
 * The pixel and the click redirect are fetched by a MAIL CLIENT and by a
 * recipient's BROWSER. Neither has a session, neither ever will, and neither can
 * be given one. So this router applies NO requireUser at the router level, and
 * routes/index.ts mounts it before the routers that do — the same hazard
 * tenant-logo and user-avatar already document: a router-wide requireUser
 * mounted earlier would swallow every tracking request with a 401 that the mail
 * client renders as a broken image.
 *
 * WHAT MAKES THAT SAFE is that no public handler here takes a tenant id, a
 * table name, a filter or anything else from the caller. It takes two integers,
 * resolves the tenant from the publication row itself, checks that the
 * recipient really belongs to that publication, and records one event. There is
 * no read path — nothing here returns tenant data — so the worst a forged
 * request can achieve is an event on a publication whose id it already knew.
 *
 * POST /tracking/event is DIFFERENT and carries requireUser. It is the
 * server-to-server ingestion endpoint for CLM apps and website tags, and it
 * accepts an arbitrary action with arbitrary metadata. An unauthenticated
 * version of that would let anyone fabricate a distribution record — which, in
 * a regulated system, is forging evidence about what a prescriber was shown.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../db/pg/index.js";
import { requireUser } from "../middleware/auth.js";
import {
  TRACKING_ACTIONS,
  TRACKING_PIXEL,
  allowedRedirectHosts,
  isSafeRedirect,
  isTrackingAction,
  recipientBelongsToPublication,
  tenantForPublication,
  trackDistributionEvent,
} from "../services/publishing/tracking-service.js";

const router: IRouter = Router();

function parseId(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Serve the pixel and never cache it.
 *
 * `no-store` matters: a cached pixel is an open that is only ever recorded
 * once, and several webmail clients proxy and cache images aggressively. The
 * headers do not make tracking reliable — nothing does — but they stop the
 * client silently swallowing every open after the first.
 */
function sendPixel(res: Response): void {
  res.setHeader("Content-Type", "image/gif");
  res.setHeader("Content-Length", String(TRACKING_PIXEL.length));
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.status(200).end(TRACKING_PIXEL);
}

/**
 * GET /api/tracking/pixel/:publicationId/:recipientId — PUBLIC.
 *
 * ALWAYS RETURNS THE IMAGE, whatever happens. A 404 on an unknown id tells
 * whoever is probing which publication ids exist; a 500 on a stale link from a
 * two-year-old email fills the error log with other people's mail clients. The
 * recipient sees a 1x1 transparent GIF either way, which is the only correct
 * outcome for the person reading their email.
 */
router.get("/tracking/pixel/:publicationId/:recipientId", async (req: Request, res: Response) => {
  const publicationId = parseId(req.params.publicationId);
  const recipientId = parseId(req.params.recipientId);
  if (publicationId === null || recipientId === null) { sendPixel(res); return; }

  // A mismatched pair means the URL was edited. Recording it would attribute an
  // open to a prescriber who never received the message — fabricated
  // distribution evidence in a regulated record.
  if (await recipientBelongsToPublication(rawDb, publicationId, recipientId)) {
    await trackDistributionEvent(rawDb, publicationId, {
      action: "opened",
      recipientType: "publication_recipient",
      recipientId: String(recipientId),
      deviceType: deviceFromUserAgent(req.get("user-agent")),
      metadata: { user_agent: req.get("user-agent") ?? null },
    });
  }
  sendPixel(res);
});

/**
 * GET /api/tracking/click/:publicationId/:recipientId?redirect=… — PUBLIC.
 *
 * The redirect target is validated against the tenant's own allowlist BEFORE
 * anyone is sent anywhere. An open redirect on a pharmaceutical company's
 * domain is worth more to a phisher than most, because a link that genuinely
 * starts at the manufacturer's hostname is what makes a fake HCP portal
 * convincing. An unsafe or missing target falls back to the publication's own
 * page rather than refusing — the person clicked a legitimate link in a
 * legitimate email and should end up somewhere sensible.
 */
router.get("/tracking/click/:publicationId/:recipientId", async (req: Request, res: Response) => {
  const publicationId = parseId(req.params.publicationId);
  const recipientId = parseId(req.params.recipientId);
  const fallback = publicationId !== null ? `/app/publications/${publicationId}` : "/app";

  if (publicationId === null || recipientId === null) {
    res.redirect(302, "/app");
    return;
  }

  const target = typeof req.query.redirect === "string" ? req.query.redirect : "";
  const tenantId = await tenantForPublication(rawDb, publicationId);
  const allowed = tenantId !== null ? await allowedRedirectHosts(rawDb, tenantId) : [];
  const safe = target.length > 0 && isSafeRedirect(target, allowed);

  if (await recipientBelongsToPublication(rawDb, publicationId, recipientId)) {
    await trackDistributionEvent(rawDb, publicationId, {
      action: "clicked",
      recipientType: "publication_recipient",
      recipientId: String(recipientId),
      deviceType: deviceFromUserAgent(req.get("user-agent")),
      metadata: {
        // The REQUESTED target is recorded whether or not it was honoured, so
        // a rejected redirect is visible rather than silently dropped.
        requested_redirect: target || null,
        redirect_allowed: safe,
      },
    });
  }

  res.redirect(302, safe ? target : fallback);
});

/**
 * POST /api/tracking/event — authenticated ingestion.
 *
 * For CLM apps, website tags and anything else reporting engagement. Requires a
 * session: an unauthenticated version would let anyone fabricate a record of
 * what a prescriber was shown.
 */
router.post("/tracking/event", requireUser, async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const publicationId = parseId(body.publication_id);
  if (publicationId === null) {
    res.status(400).json({ error: "invalid_request", message: "publication_id is required." });
    return;
  }
  if (!isTrackingAction(body.action)) {
    res.status(400).json({
      error: "invalid_action",
      message: `action must be one of: ${TRACKING_ACTIONS.join(", ")}.`,
    });
    return;
  }

  // Scoped to the CALLER'S tenant before anything is written: the tracking
  // service resolves the tenant from the publication, so without this a signed-in
  // user of tenant A could post events onto tenant B's publications by id.
  const owner = await req.tenantDb!.get<{ id: number }>(
    "SELECT id FROM publication_records WHERE id = ?", [publicationId],
  );
  if (!owner) { res.status(404).json({ error: "publication_not_found" }); return; }

  const duration = Number(body.duration_seconds);
  const result = await trackDistributionEvent(rawDb, publicationId, {
    action: body.action,
    recipientType: typeof body.recipient_type === "string" ? body.recipient_type : null,
    recipientId: body.recipient_id == null ? null : String(body.recipient_id),
    recipientName: typeof body.recipient_name === "string" ? body.recipient_name : null,
    countryCode: typeof body.country_code === "string" ? body.country_code.toUpperCase() : null,
    durationSeconds: Number.isInteger(duration) && duration >= 0 ? duration : null,
    deviceType: typeof body.device_type === "string" ? body.device_type : null,
    metadata: body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata)
      ? body.metadata as Record<string, unknown>
      : {},
  });

  res.status(result.recorded ? 201 : 202).json(result);
});

/**
 * A coarse device class from the User-Agent.
 *
 * Deliberately three buckets and nothing else. A full UA parse would be a
 * dependency and a fingerprinting surface, and the only question this data is
 * ever asked is "did reps present this on a tablet" — which three buckets
 * answer.
 */
function deviceFromUserAgent(ua: string | undefined): string | null {
  if (!ua) return null;
  const s = ua.toLowerCase();
  if (/ipad|tablet|playbook|silk|(android(?!.*mobile))/.test(s)) return "tablet";
  if (/mobi|iphone|ipod|android|blackberry|windows phone/.test(s)) return "mobile";
  return "desktop";
}

export default router;
