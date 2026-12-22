/**
 * Activity feed logger — Innovation Feature 6 (Mission Control).
 *
 * ONE non-blocking helper, `logActivity(...)`, called from the real event sites
 * across the app. It follows the `void writeAudit(...)` discipline this
 * codebase already uses: the call is fire-and-forget, it swallows its own
 * errors, and it can never fail or delay the operation it is attached to.
 *
 * The feed is a 30-day CACHE for a live dashboard, not an audit trail — see
 * migration 058's header for why that distinction matters and why this table,
 * unlike system_audit_log and document_transitions, carries no immutability
 * trigger.
 */

import type { Db } from "../../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../../db/pg/tenantDb.js";
import { logger } from "../../lib/logger.js";

export const ACTIVITY_EVENT_TYPES = [
  "document_created",
  "document_transitioned",
  "document_approved",
  "document_rejected",
  "document_withdrawn",
  "asset_uploaded",
  "claim_linked",
  "comment_added",
  "user_logged_in",
  "translation_created",
  "brief_submitted",
  "esignature_applied",
  "sla_breach",
] as const;

export type ActivityEventType = (typeof ACTIVITY_EVENT_TYPES)[number];

export interface LogActivityInput {
  tenantId: number;
  eventType: ActivityEventType;
  actorUserId?: number | null;
  /** Pre-resolved actor name; looked up from users when omitted. */
  actorName?: string | null;
  documentId?: number | null;
  /** Pre-resolved document title; looked up from documents when omitted. */
  documentTitle?: string | null;
  eventData?: Record<string, unknown>;
}

/**
 * Write one feed row. NEVER throws.
 *
 * Callers use `void logActivity(...)` — the row is decoration on a dashboard
 * and must not be able to break a login, an upload or a transition.
 */
export async function logActivity(db: Db, input: LogActivityInput): Promise<void> {
  try {
    const tdb = getTenantDb(db, input.tenantId);

    let actorName = input.actorName ?? null;
    if (actorName == null && input.actorUserId != null) {
      actorName = (await tdb.get<{ name: string | null }>(
        "SELECT COALESCE(name, email) AS name FROM users WHERE id = ?",
        [input.actorUserId],
      ))?.name ?? null;
    }

    let documentTitle = input.documentTitle ?? null;
    if (documentTitle == null && input.documentId != null) {
      const doc = await tdb.get<{ document_number: string; title: string }>(
        "SELECT document_number, title FROM documents WHERE id = ?",
        [input.documentId],
      );
      documentTitle = doc ? `${doc.document_number} — ${doc.title}` : null;
    }

    await tdb.run(
      `INSERT INTO activity_feed
         (event_type, event_data, actor_user_id, actor_name, document_id, document_title)
       VALUES (?, CAST(? AS jsonb), ?, ?, ?, ?)`,
      [
        input.eventType,
        JSON.stringify(input.eventData ?? {}),
        input.actorUserId ?? null,
        actorName,
        input.documentId ?? null,
        documentTitle,
      ],
    );
  } catch (e) {
    logger.warn(
      { err: (e as Error).message, eventType: input.eventType, tenantId: input.tenantId },
      "activity-feed: log failed (non-fatal)",
    );
  }
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export interface ActivityRow {
  id: number;
  event_type: ActivityEventType;
  event_data: unknown;
  actor_user_id: number | null;
  actor_name: string | null;
  document_id: number | null;
  document_title: string | null;
  created_at: string;
}

export interface ActivityPage {
  events: ActivityRow[];
  next_cursor: number | null;
  has_more: boolean;
}

/**
 * Paginated feed. Keyset pagination on `id` rather than OFFSET: the feed is
 * append-heavy, and an OFFSET page would shift under the reader every time a
 * new event lands.
 */
export async function listActivity(
  tdb: TenantDb,
  opts: { limit?: number; before?: number | null; eventTypes?: string[]; documentId?: number | null } = {},
): Promise<ActivityPage> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const where: string[] = [];
  const params: unknown[] = [];

  if (opts.before != null) { where.push("id < ?"); params.push(opts.before); }
  if (opts.documentId != null) { where.push("document_id = ?"); params.push(opts.documentId); }
  if (opts.eventTypes && opts.eventTypes.length > 0) {
    const valid = opts.eventTypes.filter((t) =>
      (ACTIVITY_EVENT_TYPES as readonly string[]).includes(t));
    if (valid.length === 0) return { events: [], next_cursor: null, has_more: false };
    where.push(`event_type IN (${valid.map(() => "?").join(",")})`);
    params.push(...valid);
  }

  // Fetch one extra row to learn whether another page exists without a
  // second COUNT query over an append-heavy table.
  const rows = await tdb.all<ActivityRow>(
    `SELECT id, event_type, event_data, actor_user_id, actor_name,
            document_id, document_title, created_at
       FROM activity_feed
      ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY id DESC
      LIMIT ${limit + 1}`,
    params,
  );
  const hasMore = rows.length > limit;
  const events = hasMore ? rows.slice(0, limit) : rows;
  return {
    events,
    next_cursor: hasMore && events.length > 0 ? events[events.length - 1]!.id : null,
    has_more: hasMore,
  };
}

// ---------------------------------------------------------------------------
// Purge
// ---------------------------------------------------------------------------

export const ACTIVITY_RETENTION_DAYS = 30;

/**
 * Drop feed rows older than the retention window, across every tenant.
 *
 * Cross-tenant by design and therefore uses the raw Db handle: this is a
 * maintenance sweep, not a tenant-scoped read. Wired into the existing daily
 * job batch in index.ts alongside the expiry notifier and export cleanup.
 */
export async function purgeOldActivity(db: Db, retentionDays = ACTIVITY_RETENTION_DAYS): Promise<number> {
  try {
    const result = await db.run(
      "DELETE FROM activity_feed WHERE created_at < now() - CAST(? AS interval)",
      [`${retentionDays} days`],
    );
    const removed = result.changes ?? 0;
    if (removed > 0) {
      logger.info({ removed, retentionDays }, "activity-feed: purged expired rows");
    }
    return removed;
  } catch (e) {
    logger.error({ err: (e as Error).message }, "activity-feed: purge failed");
    return 0;
  }
}
