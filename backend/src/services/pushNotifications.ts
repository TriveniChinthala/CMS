/**
 * Web Push notifications — Roadmap #17 (Mobile PWA)
 * (schema: pg-migrations/067_push_subscriptions.sql)
 *
 * WHERE THIS HOOKS IN. The same place the webhook fan-out does: inside
 * services/notifications.ts's `sendNotification`. That function is the single
 * choke point every notification call site already goes through, so a push
 * lands for exactly the same set of events an email does, and a new trigger
 * gets push for free. This is a third CONSUMER of one dispatch point, not a
 * third dispatch path — see the comment at the hook site.
 *
 * VAPID. A keypair identifies this server to the browser push services. It
 * comes from the environment (VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY /
 * VAPID_SUBJECT — see config/env.ts for how to generate and set them) and is
 * configured once per deployment. With the keys unset the feature reports
 * itself unconfigured and every send is a no-op, matching how ANTHROPIC_API_KEY
 * and SENTRY_DSN degrade here: never a crash, never a changed code path for
 * anything else.
 *
 * WHAT IS IN THE PAYLOAD. Title, body, an in-app URL, and the document id. No
 * document content beyond the number and title the user could already see in
 * their task list — a push notification is rendered by the operating system,
 * lands on a lock screen, and is not a place to put regulated content.
 */

import webpush from "web-push";
import { db as rawDb } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { config } from "../config/env.js";
import { logger } from "../lib/logger.js";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

let vapidConfigured: boolean | null = null;

/**
 * True when a usable VAPID keypair is configured.
 *
 * Memoised because `setVapidDetails` validates the keys and throws on a
 * malformed pair, and doing that on every notification would be both wasteful
 * and a stream of identical error logs.
 */
export function isPushConfigured(): boolean {
  if (vapidConfigured !== null) return vapidConfigured;
  const { publicKey, privateKey, subject } = config.webPush;
  if (!publicKey || !privateKey) {
    vapidConfigured = false;
    return false;
  }
  try {
    webpush.setVapidDetails(subject, publicKey, privateKey);
    vapidConfigured = true;
  } catch (e) {
    logger.error(
      { err: (e as Error).message },
      "push: VAPID keys are set but invalid — push notifications are disabled",
    );
    vapidConfigured = false;
  }
  return vapidConfigured;
}

/** Test-only: forget the memoised result after changing config. */
export function resetPushConfigCache(): void {
  vapidConfigured = null;
}

/** The public half, for the browser's `applicationServerKey`. Never the private half. */
export function getVapidPublicKey(): string | null {
  return isPushConfigured() ? config.webPush.publicKey : null;
}

// ---------------------------------------------------------------------------
// Subscription CRUD
// ---------------------------------------------------------------------------

export interface PushSubscriptionRow {
  id: number;
  user_id: number;
  endpoint: string;
  keys_p256dh: string;
  keys_auth: string;
  user_agent: string | null;
  created_at: string;
}

export class PushValidationError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "PushValidationError";
  }
}

/** The shape the browser's PushSubscription.toJSON() produces. */
export interface BrowserSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export function normaliseSubscription(raw: unknown): BrowserSubscription {
  const src = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const endpoint = typeof src.endpoint === "string" ? src.endpoint.trim() : "";
  const keys = (src.keys && typeof src.keys === "object" ? src.keys : {}) as Record<string, unknown>;
  const p256dh = typeof keys.p256dh === "string" ? keys.p256dh.trim() : "";
  const auth = typeof keys.auth === "string" ? keys.auth.trim() : "";

  if (!endpoint || !p256dh || !auth) {
    throw new PushValidationError(
      "invalid_subscription",
      "A push subscription needs an endpoint and both keys.",
    );
  }
  // Endpoints are https URLs at the browser vendor's push service. Anything
  // else is either a broken client or an attempt to make this server POST
  // somewhere of the caller's choosing.
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new PushValidationError("invalid_subscription", "That endpoint is not a valid URL.");
  }
  if (url.protocol !== "https:") {
    throw new PushValidationError("invalid_subscription", "A push endpoint must be https.");
  }
  if (endpoint.length > 2000) {
    throw new PushValidationError("invalid_subscription", "That endpoint is too long.");
  }
  return { endpoint, keys: { p256dh, auth } };
}

/**
 * Register (or refresh) a subscription for a user.
 *
 * Keyed on the endpoint, which is stable per browser installation: a
 * re-subscribe updates the keys in place rather than adding a row that would
 * make every notification arrive twice. The user_id is overwritten too, which
 * is the right answer when two people share a device and the second one
 * subscribes — the browser hands out one subscription per installation, so the
 * most recent owner is the one it belongs to.
 */
export async function savePushSubscription(
  tdb: TenantDb,
  input: { userId: number; subscription: BrowserSubscription; userAgent?: string | null },
): Promise<PushSubscriptionRow> {
  const { endpoint, keys } = input.subscription;
  const existing = await tdb.get<{ id: number }>(
    "SELECT id FROM push_subscriptions WHERE endpoint = ?",
    [endpoint],
  );

  if (existing) {
    await tdb.run(
      `UPDATE push_subscriptions
          SET user_id = ?, keys_p256dh = ?, keys_auth = ?, user_agent = ?
        WHERE id = ?`,
      [input.userId, keys.p256dh, keys.auth, input.userAgent ?? null, existing.id],
    );
  } else {
    await tdb.run(
      `INSERT INTO push_subscriptions (user_id, endpoint, keys_p256dh, keys_auth, user_agent)
       VALUES (?, ?, ?, ?, ?)`,
      [input.userId, endpoint, keys.p256dh, keys.auth, input.userAgent ?? null],
    );
  }

  const row = await tdb.get<PushSubscriptionRow>(
    `SELECT id, user_id, endpoint, keys_p256dh, keys_auth, user_agent, created_at
       FROM push_subscriptions WHERE endpoint = ?`,
    [endpoint],
  );
  if (!row) throw new Error("push subscription could not be read back");
  return row;
}

/**
 * Remove a subscription.
 *
 * Scoped to the calling user as well as the tenant: knowing another user's
 * endpoint must not be enough to silence their notifications. Returns the rows
 * removed (0 or 1), so the route can answer 404 rather than a misleading 204.
 */
export async function deletePushSubscription(
  tdb: TenantDb,
  userId: number,
  endpoint: string,
): Promise<number> {
  const res = await tdb.run(
    "DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?",
    [userId, endpoint],
  );
  return res.changes;
}

/** This user's own registered devices. Never anyone else's. */
export async function listPushSubscriptions(
  tdb: TenantDb,
  userId: number,
): Promise<PushSubscriptionRow[]> {
  return tdb.all<PushSubscriptionRow>(
    `SELECT id, user_id, endpoint, keys_p256dh, keys_auth, user_agent, created_at
       FROM push_subscriptions WHERE user_id = ? ORDER BY created_at DESC`,
    [userId],
  );
}

async function subscriptionsForUsers(
  tdb: TenantDb,
  userIds: number[],
): Promise<PushSubscriptionRow[]> {
  if (userIds.length === 0) return [];
  const placeholders = userIds.map(() => "?").join(",");
  return tdb.all<PushSubscriptionRow>(
    `SELECT id, user_id, endpoint, keys_p256dh, keys_auth, user_agent, created_at
       FROM push_subscriptions WHERE user_id IN (${placeholders})`,
    userIds,
  );
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

export interface PushPayload {
  title: string;
  body: string;
  /** In-app path the service worker opens on click. */
  url: string;
  event: string;
  documentId: number | null;
}

/**
 * EventTypes that must never become a push notification.
 *
 * `mfa_otp` carries a live one-time sign-in code. A push is rendered by the
 * operating system and can appear on a LOCKED screen, which would hand the
 * second factor to whoever is holding the phone — defeating the point of
 * having one. It cannot reach this function today (the MFA path calls
 * sendRawEmail directly, not sendNotification), so this is a guard against a
 * future refactor routing it through the common pipeline, exactly like
 * NEVER_WEBHOOKABLE in routes/admin/webhooks.ts.
 */
const NEVER_PUSHABLE: ReadonlySet<string> = new Set(["mfa_otp"]);

export interface PushSendResult {
  attempted: number;
  sent: number;
  /** Endpoints the push service reported as gone, and which were removed. */
  pruned: number;
  failed: number;
}

/**
 * A short, OS-renderable summary of a notification event.
 *
 * Deliberately built from the event type and the document NUMBER/title only.
 * A push notification is rendered by the operating system and can appear on a
 * locked screen; the reviewer comment, the withdrawn-claim text and the AI
 * findings that the email carries have no business there. The body says what
 * happened and the click takes you into the app, where the real authorisation
 * checks apply.
 */
export function buildPushPayload(input: {
  eventType: string;
  documentId: number | null;
  context: Record<string, unknown>;
}): PushPayload {
  const ctx = input.context;
  const docNumber = typeof ctx.document_number === "string" ? ctx.document_number : null;
  const docTitle = typeof ctx.document_title === "string" ? ctx.document_title : null;
  const subject = docNumber ?? docTitle ?? "A document";

  const TITLES: Record<string, string> = {
    stage_transition_forward: "Review needed",
    stage_transition_sendback: "Revisions requested",
    approval_issued: "Approval issued",
    rereview_due: "Re-review due",
    claim_withdrawn_cascade: "Linked claim withdrawn",
    pi_updated_rereview: "Prescribing Information updated",
    delegation_assigned: "Delegation assigned",
    delegation_cancelled: "Delegation cancelled",
    download_request_received: "Download request",
    download_request_approved: "Download approved",
    download_request_denied: "Download denied",
    document_expiry_warning: "Document expiring",
    document_expired: "Document expired",
    workflow_restarted: "Workflow restarted",
    sla_breached: "SLA breached",
    comment_mention: "You were mentioned",
    ai_precheck_findings: "AI pre-review findings",
    document_published: "Published",
    content_recalled: "URGENT: content recalled",
    publication_expiring: "Publication expiring",
    publication_unpublished: "Automatically unpublished",
    scheduled_publish_failed: "Scheduled publish blocked",
    bulk_job_completed: "Bulk action finished",
    binder_document_filed: "Document filed into binder",
    binder_document_removed: "Document removed from binder",
    binder_document_moved: "Document moved between binders",
    bulk_documents_digest: String(ctx.bulk_action ?? "Bulk action"),
    password_changed: "Password changed",
    // `mfa_otp` is deliberately ABSENT. A one-time sign-in code must never be
    // pushed to a device, least of all one that renders it on a lock screen —
    // that would hand the second factor to whoever is holding the phone. It
    // falls through to the generic copy below, which says nothing.
  };

  const BODIES: Record<string, string> = {
    stage_transition_forward: `${subject} is waiting on your review.`,
    stage_transition_sendback: `${subject} was sent back for revision.`,
    approval_issued: `${subject} has been approved.`,
    rereview_due: `${subject} has reached its re-review date.`,
    claim_withdrawn_cascade: `${subject} needs re-review — a linked claim was withdrawn.`,
    pi_updated_rereview: `${subject} needs re-review — its Prescribing Information changed.`,
    delegation_assigned: "You have been named as a workflow delegate.",
    delegation_cancelled: "A workflow delegation to you was cancelled.",
    download_request_received: `Someone requested the source files for ${subject}.`,
    download_request_approved: `Your download request for ${subject} was approved.`,
    download_request_denied: `Your download request for ${subject} was denied.`,
    document_expiry_warning: `${subject} is approaching its expiry date.`,
    document_expired: `${subject} has expired — distribution must cease.`,
    workflow_restarted: `The approval workflow for ${subject} was restarted.`,
    sla_breached: `${subject} has exceeded its stage SLA.`,
    comment_mention: `You were mentioned in a comment on ${subject}.`,
    ai_precheck_findings: `AI pre-review flagged items on ${subject}.`,
    document_published: `${subject} has been published to a distribution channel.`,
    content_recalled: `${subject} has been RECALLED — stop distribution immediately.`,
    publication_expiring: `Published material for ${subject} is approaching its expiry.`,
    publication_unpublished: `${subject} expired and was unpublished from its channels.`,
    scheduled_publish_failed: `The scheduled publication of ${subject} was blocked and did not go out.`,
    bulk_job_completed: `${String(ctx.bulk_action ?? "Your bulk action")} finished: ${String(ctx.bulk_succeeded ?? 0)} succeeded, ${String(ctx.bulk_failed ?? 0)} failed.`,
    binder_document_filed: `${subject} was filed into ${String(ctx.binder_name ?? "a binder")}.`,
    binder_document_removed: `${subject} was removed from ${String(ctx.binder_name ?? "a binder")}.`,
    binder_document_moved: `${subject} was moved to ${String(ctx.binder_name ?? "another binder")}.`,
    bulk_documents_digest: `${String(ctx.digest_summary ?? "Several of your documents changed")}.`,
    password_changed: "Your password was changed. If this wasn't you, contact your admin now.",
  };

  return {
    title: TITLES[input.eventType] ?? "Sciagen CMS",
    body: BODIES[input.eventType] ?? `${subject} — there is an update.`,
    url: input.documentId ? `/app/documents/${input.documentId}` : "/app/tasks",
    event: input.eventType,
    documentId: input.documentId,
  };
}

/**
 * Push to every device registered by the given users.
 *
 * Never throws — it runs on the same fire-and-forget path as the webhook
 * fan-out, detached from the operation that triggered it.
 *
 * A 404 or 410 from the push service means the subscription is permanently
 * gone (the browser was uninstalled, the user revoked permission, the push
 * service expired it). Those rows are deleted rather than retried: a dead
 * subscription that is kept forever becomes a guaranteed failure on every
 * future notification and quietly fills the logs.
 */
export async function sendPushToUsers(input: {
  tenantId: number;
  userIds: number[];
  payload: PushPayload;
  tdb?: TenantDb;
}): Promise<PushSendResult> {
  const empty: PushSendResult = { attempted: 0, sent: 0, pruned: 0, failed: 0 };
  if (!isPushConfigured()) return empty;
  if (input.userIds.length === 0) return empty;

  const tdb = input.tdb ?? getTenantDb(rawDb, input.tenantId);
  let subs: PushSubscriptionRow[];
  try {
    subs = await subscriptionsForUsers(tdb, input.userIds);
  } catch (e) {
    logger.error({ err: (e as Error).message, tenantId: input.tenantId }, "push: subscription lookup failed");
    return empty;
  }
  if (subs.length === 0) return empty;

  const body = JSON.stringify(input.payload);
  const result: PushSendResult = { attempted: subs.length, sent: 0, pruned: 0, failed: 0 };

  for (const sub of subs) {
    try {
      await webpush.sendNotification(
        {
          endpoint: sub.endpoint,
          keys: { p256dh: sub.keys_p256dh, auth: sub.keys_auth },
        },
        body,
        { TTL: 60 * 60 },
      );
      result.sent++;
    } catch (e) {
      const status = (e as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) {
        result.pruned++;
        try {
          await tdb.run("DELETE FROM push_subscriptions WHERE id = ?", [sub.id]);
        } catch (delErr) {
          logger.error(
            { err: (delErr as Error).message, id: sub.id },
            "push: could not prune an expired subscription",
          );
        }
      } else {
        result.failed++;
        logger.warn(
          { err: (e as Error).message, status, userId: sub.user_id },
          "push: delivery failed",
        );
      }
    }
  }
  return result;
}

/**
 * THE FAN-OUT, called (as `void`) from sendNotification alongside the webhook
 * one. Swallows everything, for the same reason: nothing on the far side of a
 * push service may reach back into a reviewer's stage transition.
 */
export async function dispatchPushForEvent(input: {
  tenantId: number;
  eventType: string;
  documentId: number | null;
  recipientUserIds: number[];
  context: Record<string, unknown>;
  tdb?: TenantDb;
}): Promise<void> {
  try {
    if (NEVER_PUSHABLE.has(input.eventType)) return;
    if (!isPushConfigured()) return;
    await sendPushToUsers({
      tenantId: input.tenantId,
      userIds: input.recipientUserIds,
      payload: buildPushPayload({
        eventType: input.eventType,
        documentId: input.documentId,
        context: input.context,
      }),
      tdb: input.tdb,
    });
  } catch (e) {
    logger.error(
      { err: (e as Error).message, tenantId: input.tenantId, event: input.eventType },
      "push: fan-out failed",
    );
  }
}
