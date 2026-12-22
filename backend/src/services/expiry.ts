/**
 * Step 16 — Document Expiry (1 year / 252 working days from approval)
 *
 * Approved documents expire 252 working days after the approval timestamp.
 * Working days exclude weekends and any dates listed in the document's
 * country_calendars / country_holidays table for the document's first country.
 *
 * Key exports
 *   addWorkingDays              — advance a date by N working days
 *   computeWorkingDaysRemaining — signed count between two dates (negative = past)
 *   getHolidaysForCalendar      — load a Set<YYYY-MM-DD> from country_holidays
 *   calculateExpiry             — compute expires_at + calendar_id for a doc
 *   backfillExpiry              — boot-time fix-up for approved docs missing expires_at
 *   runExpiryNotifier           — daily check: fire 60/30/7/0-day warning emails
 */

import type { Db } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { logger } from "../lib/logger.js";
import { countryCodeVariants } from "../lib/countryCodes.js";
import {
  sendNotification,
  buildDocumentUrl,
  type NotificationContext,
} from "./notifications.js";
import { scopedRoleRecipients } from "./document.js";
import { getOutboundForUser } from "./delegation.js";
import { effectiveSlaDays } from "./taskPriority.js";
import { logActivity } from "./analytics/activity-logger.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const WORKING_DAYS_PER_YEAR = 252;

/** Working-day thresholds at which expiry warning notifications are fired.
 *  0 = on/after expiry day. Stored in expiry_notified_days once sent. */
const WARN_THRESHOLDS: number[] = [60, 30, 7, 0];

// ---------------------------------------------------------------------------
// Working-day math
// ---------------------------------------------------------------------------

function toDateKey(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * All date arithmetic uses UTC to match `toDateKey` (which returns UTC dates via
 * `.toISOString().slice(0,10)`).  Using local-time day accessors (getDay / setDate)
 * would disagree with the UTC-keyed holiday set near midnight UTC boundaries.
 */

function isWorkingDay(d: Date, holidays: Set<string>): boolean {
  const dow = d.getUTCDay();  // UTC to match toDateKey
  if (dow === 0 || dow === 6) return false;
  return !holidays.has(toDateKey(d));
}

/** Strip the time component from a Date by returning a new Date at UTC midnight
 *  for the same calendar day.  This ensures time-of-day differences in the caller
 *  (e.g. "now" at 09:00 vs expires_at stored at 00:00) never affect day counts. */
function toUTCMidnight(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/**
 * Advance `from` by exactly `count` working days (skipping weekends + holidays).
 * Returns a new Date; does not mutate `from`.
 */
export function addWorkingDays(from: Date, count: number, holidays: Set<string>): Date {
  const d = new Date(from);
  let remaining = count;
  while (remaining > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    if (isWorkingDay(d, holidays)) remaining--;
  }
  return d;
}

/**
 * Count working days between `from` (exclusive) and `to` (inclusive).
 * Returns a NEGATIVE number when `to` is before `from` (already expired).
 * Both dates are normalized to UTC midnight so time-of-day is ignored.
 */
export function computeWorkingDaysRemaining(
  from: Date,
  to: Date,
  holidays: Set<string>,
): number {
  // Normalize to calendar-day granularity: two different timestamps on the same
  // calendar date must yield the same result (e.g. "today" at 09:00 vs 18:00).
  const fromDay = toUTCMidnight(from);
  const toDay   = toUTCMidnight(to);

  const sign = toDay >= fromDay ? 1 : -1;
  const [start, end] = sign === 1 ? [fromDay, toDay] : [toDay, fromDay];
  let count = 0;
  const d = new Date(start);
  while (d < end) {
    d.setUTCDate(d.getUTCDate() + 1);
    if (isWorkingDay(d, holidays)) count++;
  }
  return sign * count;
}

// ---------------------------------------------------------------------------
// Calendar helpers
// ---------------------------------------------------------------------------

/**
 * Load the complete set of holiday dates for a given calendar (YYYY-MM-DD).
 * Returns an empty set if no holidays are configured.
 */
export async function getHolidaysForCalendar(tdb: TenantDb, calendarId: number): Promise<Set<string>> {
  const rows = await tdb.all<{ holiday_date: string }>(
    "SELECT holiday_date FROM country_holidays WHERE country_calendar_id = ?",
    [calendarId],
  );
  return new Set(rows.map((r) => r.holiday_date.slice(0, 10)));
}

/**
 * Resolve the country_calendars.id for the document's primary country.
 * Returns null if no calendar is configured for that country.
 */
export async function findCalendarIdForDocument(tdb: TenantDb, documentId: number): Promise<number | null> {
  const doc = await tdb.get<{ target_country: string | null; countries_json: string | null }>(
    "SELECT target_country, countries_json FROM documents WHERE id = ?",
    [documentId],
  );
  if (!doc) return null;

  let countryCode = doc.target_country ?? null;
  if (!countryCode) {
    try {
      const codes = JSON.parse(doc.countries_json ?? "[]") as string[];
      countryCode = codes[0] ?? null;
    } catch { /* ignore */ }
  }
  if (!countryCode) return null;

  // M13 — a calendar stored under either spelling of the country.
  const variants = countryCodeVariants(countryCode);
  if (variants.length === 0) return null;
  const cal = await tdb.get<{ id: number }>(
    `SELECT id FROM country_calendars WHERE country_code IN (${variants.map(() => "?").join(",")})
      ORDER BY (country_code = ?) DESC, id ASC LIMIT 1`,
    [...variants, countryCode],
  );
  return cal?.id ?? null;
}

// ---------------------------------------------------------------------------
// Core: calculateExpiry
// ---------------------------------------------------------------------------

/**
 * Compute the expiry date for a document given when it was approved.
 * Returns expiresAt (approved_at + 252 working days) and the calendar used.
 */
export async function calculateExpiry(
  tdb: TenantDb,
  documentId: number,
  approvedAt: Date,
): Promise<{ expiresAt: Date; calendarId: number | null }> {
  const calendarId = await findCalendarIdForDocument(tdb, documentId);
  const holidays = calendarId ? await getHolidaysForCalendar(tdb, calendarId) : new Set<string>();
  const expiresAt = addWorkingDays(approvedAt, WORKING_DAYS_PER_YEAR, holidays);
  return { expiresAt, calendarId };
}

// ---------------------------------------------------------------------------
// Boot-time backfill
// ---------------------------------------------------------------------------

/**
 * Best-effort backfill for approved documents missing expires_at.
 * Uses the raw DB for a cross-tenant scan; per-document errors are skipped.
 * Safe to call at startup.
 */
export async function backfillExpiry(db: Db): Promise<void> {
  type Row = { id: number; tenant_id: number };
  const rows = (await db.all(
    `SELECT d.id, d.tenant_id
       FROM documents d
       JOIN stages s ON s.id = d.current_stage_id
      WHERE s.issues_approval_code = 1
        AND (d.expires_at IS NULL OR d.expires_at = '')`,
  )) as Row[];

  if (rows.length === 0) {
    // Still attach missing approval-code expiry even when docs already have expires_at.
    await backfillApprovalCodeExpiry(db);
    // Flip is_expired for past-due docs.
    await markExpiredDocuments(db);
    return;
  }
  logger.info({ count: rows.length }, "expiry: backfilling approved docs missing expires_at");

  for (const row of rows) {
    try {
      const tdb = getTenantDb(db, row.tenant_id);

      // Use the latest transition into the approval stage as approved_at;
      // fall back to created_at when no transition record exists.
      const entry = await tdb.get<{ performed_at: string }>(
        `SELECT COALESCE(
            (SELECT MAX(t.performed_at)
               FROM document_transitions t
              WHERE t.document_id = d.id
                AND t.to_stage_id = d.current_stage_id
                AND t.parallel_assignment_id IS NULL),
            d.created_at
          ) AS performed_at
          FROM documents d WHERE d.id = ?`,
        [row.id],
      );
      const approvedAt = new Date(entry?.performed_at ?? new Date().toISOString());
      const { expiresAt, calendarId } = await calculateExpiry(tdb, row.id, approvedAt);

      await tdb.run(
        `UPDATE documents
            SET approved_at = ?, expires_at = ?, expiry_calendar_id = ?
          WHERE id = ?`,
        [approvedAt.toISOString(), expiresAt.toISOString(), calendarId, row.id],
      );
    } catch (e) {
      logger.error({ err: (e as Error).message, docId: row.id }, "expiry: backfill failed for doc");
    }
  }

  await backfillApprovalCodeExpiry(db);
  await markExpiredDocuments(db);
}

/** Copy documents.expires_at onto active approval_codes missing expiry_date. */
async function backfillApprovalCodeExpiry(db: Db): Promise<void> {
  try {
    // expiry_date is otherwise immutable; briefly open the audit guard.
    await db.run("UPDATE audit_guard SET enabled = 0 WHERE id = 1");
    const result = await db.run(
      `UPDATE approval_codes ac
          SET expiry_date = d.expires_at
         FROM documents d
        WHERE ac.document_id = d.id
          AND ac.status = 'active'
          AND (ac.expiry_date IS NULL OR ac.expiry_date = '')
          AND d.expires_at IS NOT NULL AND d.expires_at != ''`,
    );
    if ((result.changes ?? 0) > 0) {
      logger.info({ count: result.changes }, "expiry: backfilled approval_codes.expiry_date from documents.expires_at");
    }
  } catch (e) {
    logger.error({ err: (e as Error).message }, "expiry: approval_code expiry backfill failed");
  } finally {
    try {
      await db.run("UPDATE audit_guard SET enabled = 1 WHERE id = 1");
    } catch (e) {
      logger.error({ err: (e as Error).message }, "expiry: failed to re-enable audit_guard");
    }
  }
}

async function markExpiredDocuments(db: Db): Promise<void> {
  // Flip is_expired=1 for any doc (across all tenants) whose expires_at is now in the past.
  // datetime(expires_at) parses the stored ISO-8601 string ('T'/'Z') correctly for comparison.
  try {
    const result = await db.run(
      `UPDATE documents
          SET is_expired = 1
        WHERE expires_at IS NOT NULL
          AND expires_at != ''
          AND CAST(expires_at AS timestamp) <= (now() at time zone 'utc')
          AND is_expired = 0`,
    );
    if (result.changes > 0) {
      logger.info({ count: result.changes }, "expiry: backfill marked docs as expired");
    }
  } catch (e) {
    logger.error({ err: (e as Error).message }, "expiry: failed to mark expired in backfill");
  }
}

// ---------------------------------------------------------------------------
// Daily expiry notifier
// ---------------------------------------------------------------------------

/**
 * Scan all approved documents across all tenants.  For each document that has
 * crossed a warning threshold (60/30/7/0 working days) and has NOT already
 * been notified at that threshold, fire an email to the document creator.
 *
 * Best-effort: individual document failures are logged and skipped.
 */
export async function runExpiryNotifier(db: Db): Promise<void> {
  // Step 5 of expiry spec: explicitly mark documents as expired in persisted state.
  // This runs first so downstream reads (API, UI) see is_expired=1 immediately.
  // CAST(expires_at AS timestamp) parses the stored ISO-8601 string ('T'/'Z') correctly.
  try {
    const expired = await db.run(
      `UPDATE documents
          SET is_expired = 1
        WHERE expires_at IS NOT NULL
          AND expires_at != ''
          AND CAST(expires_at AS timestamp) <= (now() at time zone 'utc')
          AND is_expired = 0`,
    );
    if (expired.changes > 0) {
      logger.info({ count: expired.changes }, "expiry: marked docs as expired");
    }
  } catch (e) {
    logger.error({ err: (e as Error).message }, "expiry: failed to mark expired docs");
  }

  type Row = {
    id: number;
    tenant_id: number;
    document_number: string;
    title: string;
    created_by: number | null;
    expires_at: string;
    expiry_notified_days: string | null;
    expiry_calendar_id: number | null;
  };
  const rows = (await db.all(
    `SELECT d.id, d.tenant_id, d.document_number, d.title,
            d.created_by, d.expires_at, d.expiry_notified_days,
            d.expiry_calendar_id
       FROM documents d
       JOIN stages s ON s.id = d.current_stage_id
      WHERE s.issues_approval_code = 1
        AND d.expires_at IS NOT NULL AND d.expires_at != ''`,
  )) as Row[];

  const now = new Date();

  for (const row of rows) {
    try {
      const tdb = getTenantDb(db, row.tenant_id);

      const holidays = row.expiry_calendar_id
        ? await getHolidaysForCalendar(tdb, row.expiry_calendar_id)
        : new Set<string>();

      const expiryDate = new Date(row.expires_at);
      const daysRemaining = computeWorkingDaysRemaining(now, expiryDate, holidays);

      let notified: number[] = [];
      try { notified = JSON.parse(row.expiry_notified_days ?? "[]") as number[]; } catch { /* ignore */ }
      const originalLen = notified.length;

      for (const threshold of WARN_THRESHOLDS) {
        if (notified.includes(threshold)) continue;

        // threshold=0 fires when expired; threshold>0 fires when days remaining
        // has dropped to or below that level (but not yet expired).
        const fire =
          threshold === 0
            ? daysRemaining <= 0
            : daysRemaining > 0 && daysRemaining <= threshold;

        if (!fire) continue;

        const eventType =
          threshold === 0 ? "document_expired" : "document_expiry_warning";

        const ctx: NotificationContext = {
          document_number: row.document_number,
          document_title: row.title,
          document_url: buildDocumentUrl(row.id),
          expires_at: expiryDate.toLocaleDateString("en-US", {
            year: "numeric",
            month: "long",
            day: "numeric",
          }),
          days_remaining: Math.max(0, daysRemaining),
        };

        const recipientIds: number[] = [];
        if (row.created_by) recipientIds.push(row.created_by);

        if (recipientIds.length > 0) {
          void sendNotification({
            tenant_id: row.tenant_id,
            event_type: eventType,
            document_id: row.id,
            recipient_user_ids: recipientIds,
            context: ctx,
          }).catch((e) =>
            logger.error(
              { err: (e as Error).message, docId: row.id, threshold },
              "expiry: notification send failed",
            ),
          );
        }

        notified.push(threshold);
      }

      if (notified.length > originalLen) {
        await tdb.run(
          "UPDATE documents SET expiry_notified_days = ? WHERE id = ?",
          [JSON.stringify(notified), row.id],
        );
      }
    } catch (e) {
      logger.error({ err: (e as Error).message, docId: row.id }, "expiry: notifier failed for doc");
    }
  }
}

// ---------------------------------------------------------------------------
// SLA breach notifier
// ---------------------------------------------------------------------------

/**
 * Scan all non-approval-stage documents that have an SLA configured and have
 * Two-phase SLA breach notifier:
 *   Phase 1 — initial approver alert: fired when `last_sla_breach_notified_at IS NULL`
 *             and the stage is already overdue.  Stamps `last_sla_breach_notified_at`.
 *   Phase 2 — manager escalation: fired when `last_sla_manager_escalated_at IS NULL`
 *             and the stage is >= 2 working days overdue.  Stamps
 *             `last_sla_manager_escalated_at`.  Runs independently of phase 1 so a
 *             document first detected at 1 day over correctly escalates on a later run
 *             when it crosses the 2-day threshold.
 * Uses Mon–Fri working days only (no holidays).
 */
export async function runSlaBreachNotifier(db: Db): Promise<void> {
  type SlaRow = {
    id: number;
    tenant_id: number;
    document_number: string;
    title: string;
    created_by: number | null;
    current_stage_id: number;
    current_stage_name: string;
    current_stage_entered_at: string | null;
    stage_sla_days: number | null;
    priority: string | null;
    sla_urgent_multiplier: number | null;
    sla_high_multiplier: number | null;
    owner_role_id: number | null;
    assigned_user_id: number | null;
    brand_id: number | null;
    division_id: number | null;
    content_type: "promotional" | "non_promotional";
    last_sla_breach_notified_at: string | null;
    last_sla_manager_escalated_at: string | null;
  };

  // Fetch all non-approved docs with an SLA configured that still have at least
  // one notification phase pending.
  const rows = (await db.all(`
    SELECT d.id, d.tenant_id, d.document_number, d.title, d.created_by,
           d.current_stage_id,
           s.name      AS current_stage_name,
           s.sla_days  AS stage_sla_days,
           d.priority  AS priority,
           s.sla_urgent_multiplier,
           s.sla_high_multiplier,
           s.owner_role_id,
           d.assigned_user_id, d.brand_id, d.division_id, d.content_type,
           d.last_sla_breach_notified_at,
           d.last_sla_manager_escalated_at,
           (SELECT MAX(dt.performed_at)
            FROM document_transitions dt
            WHERE dt.document_id = d.id AND dt.to_stage_id = d.current_stage_id
              AND dt.parallel_assignment_id IS NULL
           ) AS current_stage_entered_at
    FROM   documents d
    JOIN   stages    s ON s.id  = d.current_stage_id
    WHERE  s.issues_approval_code = 0
      AND  s.sla_days IS NOT NULL
      AND  (d.last_sla_breach_notified_at IS NULL OR d.last_sla_manager_escalated_at IS NULL)
  `)) as SlaRow[];

  const now = new Date();
  const emptyHolidays = new Set<string>();

  for (const row of rows) {
    try {
      // Migration 051: breach is measured against the PRIORITY-ADJUSTED SLA,
      // so an urgent document escalates on the compressed deadline the rest of
      // the product shows for it — not the uncompressed stage default.
      const slaDays = effectiveSlaDays(
        {
          sla_days: row.stage_sla_days,
          sla_urgent_multiplier: row.sla_urgent_multiplier,
          sla_high_multiplier: row.sla_high_multiplier,
        },
        row.priority,
      );
      if (slaDays == null) continue;

      const enteredAt = row.current_stage_entered_at
        ? new Date(row.current_stage_entered_at)
        : null;
      if (!enteredAt) continue;

      const tdb = getTenantDb(db, row.tenant_id);

      // elapsed = working days spent in stage so far (positive number).
      // Uses the document's own country calendar (same resolution as expiry)
      // instead of an empty holiday set, so this is the actual source-of-truth
      // breach check the other SLA displays describe themselves as "consistent
      // with" — previously none of them honored configured public holidays.
      const stageCalId = await findCalendarIdForDocument(tdb, row.id);
      const stageHolidays = stageCalId ? await getHolidaysForCalendar(tdb, stageCalId) : emptyHolidays;
      const elapsed = computeWorkingDaysRemaining(enteredAt, now, stageHolidays);
      if (elapsed <= slaDays) continue; // not yet breached — nothing to do

      const overdueDays = elapsed - slaDays;

      const ctx: NotificationContext = {
        document_number: row.document_number,
        document_title: row.title,
        document_url: buildDocumentUrl(row.id),
        current_stage: row.current_stage_name,
        sla_days: slaDays,
        sla_overdue_days: overdueDays,
      };

      // Who is responsible for the overdue task: the assigned person (plus
      // their in-window delegate, who works their queue), or — only when no
      // one is assigned — the stage role's holders narrowed to the
      // document's brand / division / content-type scope. Never every role
      // holder in the tenant.
      const approverIds: number[] = [];
      if (row.assigned_user_id != null) {
        approverIds.push(row.assigned_user_id);
        const outbound = await getOutboundForUser(tdb, row.assigned_user_id);
        const today = now.toISOString().slice(0, 10);
        if (outbound && outbound.start_date <= today) approverIds.push(outbound.delegate_user_id);
      } else {
        approverIds.push(...(await scopedRoleRecipients(tdb, row, row.owner_role_id)));
      }

      // ── Phase 1: initial approver notification ────────────────────────────
      // Fires once, on the first run that detects a breach.
      if (row.last_sla_breach_notified_at == null) {
        if (approverIds.length > 0) {
          void sendNotification({
            tenant_id: row.tenant_id,
            event_type: "sla_breached",
            document_id: row.id,
            recipient_user_ids: [...new Set(approverIds)],
            context: ctx,
          }).catch((e) =>
            logger.error({ err: (e as Error).message, docId: row.id }, "sla-breach: phase-1 send failed"),
          );
        }
        await tdb.run(
          "UPDATE documents SET last_sla_breach_notified_at = ? WHERE id = ?",
          [now.toISOString(), row.id],
        );
        // Mission Control activity feed (Innovation Feature 6). Recorded on the
        // first detection only, alongside the phase-1 notification, so the
        // dashboard's 30-day breach chart counts each breach once rather than
        // once per nightly run.
        void logActivity(db, {
          tenantId: row.tenant_id,
          eventType: "sla_breach",
          actorUserId: null,
          documentId: row.id,
          documentTitle: `${row.document_number} — ${row.title}`,
          eventData: {
            stage: row.current_stage_name,
            sla_days: slaDays,
            overdue_days: overdueDays,
          },
        });
      }

      // ── Phase 2: manager escalation (>= 2 working days over) ─────────────
      // Fires once when overdue threshold is crossed, independently of phase 1.
      // This ensures a doc first notified at day-1 still escalates at day-2+.
      // Escalates to the managers of the same responsible people as phase 1.
      if (overdueDays >= 2 && row.last_sla_manager_escalated_at == null && row.owner_role_id) {
        type ManagerRow = { manager_user_id: number | null };
        const managerIds: number[] = [];
        for (const approverId of new Set(approverIds)) {
          const mgr = await tdb.get<ManagerRow>(
            "SELECT manager_user_id FROM users WHERE id = ?",
            [approverId],
          );
          if (mgr?.manager_user_id != null) managerIds.push(mgr.manager_user_id);
        }
        if (managerIds.length > 0) {
          void sendNotification({
            tenant_id: row.tenant_id,
            event_type: "sla_breached",
            document_id: row.id,
            recipient_user_ids: [...new Set(managerIds)],
            context: ctx,
          }).catch((e) =>
            logger.error({ err: (e as Error).message, docId: row.id }, "sla-breach: phase-2 send failed"),
          );
        }
        await tdb.run(
          "UPDATE documents SET last_sla_manager_escalated_at = ? WHERE id = ?",
          [now.toISOString(), row.id],
        );
      }
    } catch (e) {
      logger.error({ err: (e as Error).message, docId: row.id }, "sla-breach: notifier failed for doc");
    }
  }
}
