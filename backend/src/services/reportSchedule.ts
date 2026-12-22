/**
 * Scheduled report delivery — Roadmap #101.
 *
 * "Email reports on schedule (daily/weekly/monthly)."
 *
 * Two halves: CRUD over report_schedules (migration 083), and the tick that
 * services/scheduler.ts calls once a night to deliver whatever is due.
 *
 * -------------------------------------------------------------------------
 * NOTHING HERE IS A SECOND IMPLEMENTATION OF ANYTHING
 * -------------------------------------------------------------------------
 * The whole feature is wiring, on purpose:
 *
 *   running the report   → services/reportBuilder.ts's runReport, unchanged.
 *                          A scheduled run applies the same visibility
 *                          predicate an on-screen run does; there is no
 *                          "background" access path.
 *   rendering it         → services/reportExport.ts's renderReportCsv /
 *                          renderReportPdf, the same functions the download
 *                          endpoint uses, so an emailed CSV and a downloaded
 *                          one are byte-identical for the same rows.
 *   sending it           → services/notifications.ts's sendRawEmail, which
 *                          already resolves the TENANT's configured mail
 *                          transport and already accepts attachments.
 *   scheduling it        → one more cron job in services/scheduler.ts, beside
 *                          the five that are already there.
 *
 * Each of those was the only correct choice, and each of them is a place where
 * a second implementation would have been a real defect: a second runner would
 * be a second visibility policy, a second renderer would let the emailed report
 * disagree with the downloaded one, a second mailer would bypass per-tenant
 * mail configuration, and a second cron would double-fire every job the day
 * someone ran two processes.
 *
 * -------------------------------------------------------------------------
 * WHOSE VIEW GETS EMAILED
 * -------------------------------------------------------------------------
 * A tick has no session, so the report has to run AS somebody: it runs as the
 * schedule's `created_by`, with that user's OWN roles. Delegation is
 * deliberately not resolved here — an inbound delegation is a temporary
 * arrangement about today's work, and letting it widen a standing nightly
 * export would mean the schedule quietly delivered more data for a fortnight
 * and then quietly delivered less.
 *
 * A schedule whose owner is no longer an active user is SKIPPED rather than
 * run. Deleting the user cascades the schedule away; deactivating them does
 * not, and a departed employee's standing export continuing to mail out their
 * view of a regulated content library is exactly the thing an auditor asks
 * about.
 *
 * -------------------------------------------------------------------------
 * ONE FAILURE MUST NOT TAKE THE TICK DOWN
 * -------------------------------------------------------------------------
 * Every schedule is processed inside its own try/catch, and its outcome is
 * recorded before the next one starts. A tenant with no SMTP configured, a
 * report whose definition no longer validates, a PDF conversion that times out
 * — none of them may stop the other tenants' reports going out. The tick
 * returns a per-schedule summary so the log says what happened rather than
 * just "the job ran".
 */

import type { Db } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { logger } from "../lib/logger.js";
import { getUserRoleIds } from "./document.js";
import { sendRawEmail } from "./notifications.js";
import {
  runReport,
  MAX_REPORT_ROWS,
  normaliseDefinition,
  type ReportDefinition,
} from "./reportBuilder.js";
import {
  renderReportCsv,
  renderReportHtml,
  renderReportPdf,
  reportFileStem,
} from "./reportExport.js";

export const SCHEDULE_FREQUENCIES = ["daily", "weekly", "monthly"] as const;
export type ScheduleFrequency = (typeof SCHEDULE_FREQUENCIES)[number];

export const SCHEDULE_FORMATS = ["csv", "pdf"] as const;
export type ScheduleFormat = (typeof SCHEDULE_FORMATS)[number];

export const MAX_RECIPIENTS = 50;

export class ReportScheduleError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "ReportScheduleError";
  }
}

export interface ReportScheduleRow {
  id: number;
  saved_report_id: number;
  report_name: string | null;
  frequency: ScheduleFrequency;
  recipient_emails: string[];
  format: ScheduleFormat;
  created_by: number;
  created_by_name: string | null;
  last_run_at: string | null;
  next_run_at: string;
  is_active: boolean;
  created_at: string;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * Deliberately a shape check, not an attempt at RFC 5322.
 *
 * The address is never interpolated into anything — it is handed to nodemailer
 * as data — so the only job here is to catch a typo before it becomes a nightly
 * bounce. A stricter regex would reject valid addresses (plus-tags, long TLDs,
 * internal hostnames) and buy nothing.
 */
const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;

export function normaliseRecipients(raw: unknown): string[] {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === "string" ? raw.split(/[,;]/) : [];
  const out: string[] = [];
  for (const entry of list) {
    const email = String(entry).trim().toLowerCase();
    if (!email) continue;
    if (!EMAIL_RE.test(email)) {
      throw new ReportScheduleError("invalid_email", `"${email}" is not a valid email address.`);
    }
    if (!out.includes(email)) out.push(email);
  }
  if (out.length === 0) {
    throw new ReportScheduleError("no_recipients", "Add at least one recipient.");
  }
  if (out.length > MAX_RECIPIENTS) {
    throw new ReportScheduleError(
      "too_many_recipients", `A schedule may have at most ${MAX_RECIPIENTS} recipients.`,
    );
  }
  return out;
}

export function normaliseFrequency(raw: unknown): ScheduleFrequency {
  if (typeof raw === "string" && (SCHEDULE_FREQUENCIES as readonly string[]).includes(raw)) {
    return raw as ScheduleFrequency;
  }
  throw new ReportScheduleError(
    "invalid_frequency", `frequency must be one of: ${SCHEDULE_FREQUENCIES.join(", ")}.`,
  );
}

export function normaliseFormat(raw: unknown): ScheduleFormat {
  if (raw === undefined || raw === null || raw === "") return "csv";
  if (typeof raw === "string" && (SCHEDULE_FORMATS as readonly string[]).includes(raw)) {
    return raw as ScheduleFormat;
  }
  throw new ReportScheduleError(
    "invalid_format", `format must be one of: ${SCHEDULE_FORMATS.join(", ")}.`,
  );
}

/**
 * When a schedule that just ran at `from` should next run.
 *
 * Advanced from the RUN time, not from the previous due time — see migration
 * 083's header on why there is no catch-up. Month arithmetic uses the UTC
 * calendar, so the 31st rolls into the following month the way `Date` does; for
 * a report delivery that is a day either side, and pinning it would need a
 * day-of-month column this feature does not otherwise want.
 */
export function computeNextRun(frequency: ScheduleFrequency, from: Date): Date {
  const d = new Date(from.getTime());
  switch (frequency) {
    case "daily": d.setUTCDate(d.getUTCDate() + 1); break;
    case "weekly": d.setUTCDate(d.getUTCDate() + 7); break;
    case "monthly": d.setUTCMonth(d.getUTCMonth() + 1); break;
  }
  return d;
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

interface DbScheduleRow {
  id: number;
  saved_report_id: number;
  report_name: string | null;
  frequency: string;
  recipient_emails: unknown;
  format: string;
  created_by: number;
  created_by_name: string | null;
  last_run_at: string | null;
  next_run_at: string;
  is_active: boolean;
  created_at: string;
}

const SELECT_COLS = `s.id, s.saved_report_id, s.frequency, s.recipient_emails, s.format,
                     s.created_by, s.last_run_at, s.next_run_at, s.is_active, s.created_at,
                     (SELECT r.name FROM saved_reports r WHERE r.id = s.saved_report_id) AS report_name,
                     (SELECT u.name FROM users u WHERE u.id = s.created_by) AS created_by_name`;

function toRow(r: DbScheduleRow): ReportScheduleRow {
  const emails = typeof r.recipient_emails === "string"
    ? safeParseArray(r.recipient_emails)
    : r.recipient_emails;
  return {
    id: r.id,
    saved_report_id: r.saved_report_id,
    report_name: r.report_name,
    frequency: r.frequency as ScheduleFrequency,
    recipient_emails: Array.isArray(emails) ? emails.map(String) : [],
    format: r.format as ScheduleFormat,
    created_by: r.created_by,
    created_by_name: r.created_by_name,
    last_run_at: r.last_run_at,
    next_run_at: r.next_run_at,
    is_active: r.is_active === true,
    created_at: r.created_at,
  };
}

function safeParseArray(s: string): unknown {
  try { return JSON.parse(s); } catch { return []; }
}

/**
 * Schedules a user may see.
 *
 * Owning a schedule is not the gate — being able to see the REPORT is, because
 * a schedule is a fact about a report. So the list is "schedules on reports I
 * can see", which is my own reports plus the tenant's shared ones, exactly as
 * services/savedReport.ts defines it. The OR is parenthesised for the reason
 * that file's header gives.
 */
export async function listReportSchedules(
  tdb: TenantDb,
  userId: number,
  savedReportId?: number,
): Promise<ReportScheduleRow[]> {
  const params: unknown[] = [userId];
  let extra = "";
  if (savedReportId !== undefined) {
    extra = " AND s.saved_report_id = ?";
    params.push(savedReportId);
  }
  const rows = await tdb.all<DbScheduleRow>(
    `SELECT ${SELECT_COLS}
       FROM report_schedules s
       JOIN saved_reports r ON r.id = s.saved_report_id AND r.tenant_id = s.tenant_id
      WHERE (r.created_by = ? OR r.is_shared = true)${extra}
      ORDER BY s.next_run_at`,
    params,
  );
  return rows.map(toRow);
}

export async function getReportSchedule(
  tdb: TenantDb,
  id: number,
): Promise<ReportScheduleRow | undefined> {
  const row = await tdb.get<DbScheduleRow>(
    `SELECT ${SELECT_COLS} FROM report_schedules s WHERE s.id = ?`, [id],
  );
  return row ? toRow(row) : undefined;
}

export async function createReportSchedule(
  tdb: TenantDb,
  userId: number,
  input: {
    savedReportId: number;
    frequency: unknown;
    recipients: unknown;
    format?: unknown;
  },
): Promise<ReportScheduleRow> {
  const frequency = normaliseFrequency(input.frequency);
  const recipients = normaliseRecipients(input.recipients);
  const format = normaliseFormat(input.format);

  // The report must exist in this tenant AND be one this user can see. The
  // tenantDb wrapper supplies the first half; the OR supplies the second.
  const report = await tdb.get<{ id: number }>(
    "SELECT id FROM saved_reports WHERE id = ? AND (created_by = ? OR is_shared = true)",
    [input.savedReportId, userId],
  );
  if (!report) {
    throw new ReportScheduleError("report_not_found", "No such report.");
  }

  const res = await tdb.run(
    `INSERT INTO report_schedules
       (saved_report_id, frequency, recipient_emails, format, created_by)
     VALUES (?, ?, ?, ?, ?)`,
    [input.savedReportId, frequency, JSON.stringify(recipients), format, userId],
  );
  const created = await getReportSchedule(tdb, Number(res.lastInsertRowid));
  if (!created) throw new Error("report schedule could not be read back");
  return created;
}

/**
 * A schedule for a write, if its REPORT is one this user can see (same rule as
 * listReportSchedules). A schedule on someone else's private report is a
 * not_found like a missing id (CMS-303): otherwise an admin could re-point its
 * recipients and have the owner's private report mailed to them.
 */
async function getVisibleSchedule(
  tdb: TenantDb,
  userId: number,
  id: number,
): Promise<{ id: number; created_by: number; frequency: string }> {
  const row = await tdb.get<{ id: number; created_by: number; frequency: string }>(
    `SELECT s.id, s.created_by, s.frequency
       FROM report_schedules s
       JOIN saved_reports r ON r.id = s.saved_report_id AND r.tenant_id = s.tenant_id
      WHERE s.id = ? AND (r.created_by = ? OR r.is_shared = true)`,
    [id, userId],
  );
  if (!row) throw new ReportScheduleError("not_found", "No such schedule.");
  return row;
}

/**
 * Update a schedule the caller owns (or, for a tenant admin, any on a report
 * the admin can see).
 *
 * Ownership of the SCHEDULE, not of the report: someone who subscribes
 * themselves to a colleague's shared report owns that subscription, and the
 * report's author has no business editing its recipient list.
 */
export async function updateReportSchedule(
  tdb: TenantDb,
  userId: number,
  isTenantAdmin: boolean,
  id: number,
  patch: { frequency?: unknown; recipients?: unknown; format?: unknown; isActive?: unknown },
): Promise<ReportScheduleRow> {
  const existing = await getVisibleSchedule(tdb, userId, id);
  if (existing.created_by !== userId && !isTenantAdmin) {
    throw new ReportScheduleError("forbidden", "Only the schedule's owner can change it.");
  }

  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.frequency !== undefined) {
    const frequency = normaliseFrequency(patch.frequency);
    sets.push("frequency = ?");
    params.push(frequency);
    if (frequency !== existing.frequency) {
      // Re-anchor: a schedule changed from monthly to daily should not wait out
      // the month it had already been given.
      sets.push("next_run_at = NOW()");
    }
  }
  if (patch.recipients !== undefined) {
    sets.push("recipient_emails = ?");
    params.push(JSON.stringify(normaliseRecipients(patch.recipients)));
  }
  if (patch.format !== undefined) {
    sets.push("format = ?");
    params.push(normaliseFormat(patch.format));
  }
  if (patch.isActive !== undefined) {
    const active = patch.isActive === true || patch.isActive === "true";
    sets.push("is_active = ?");
    params.push(active);
    // Re-activating after a pause: due now, not overdue by however long the
    // pause lasted (which would be indistinguishable from a backlog).
    if (active) sets.push("next_run_at = NOW()");
  }
  if (sets.length === 0) {
    throw new ReportScheduleError("nothing_to_update", "No changes supplied.");
  }

  await tdb.run(`UPDATE report_schedules SET ${sets.join(", ")} WHERE id = ?`, [...params, id]);
  const updated = await getReportSchedule(tdb, id);
  if (!updated) throw new Error("report schedule could not be read back");
  return updated;
}

export async function deleteReportSchedule(
  tdb: TenantDb,
  userId: number,
  isTenantAdmin: boolean,
  id: number,
): Promise<void> {
  const existing = await getVisibleSchedule(tdb, userId, id);
  if (existing.created_by !== userId && !isTenantAdmin) {
    throw new ReportScheduleError("forbidden", "Only the schedule's owner can delete it.");
  }
  await tdb.run("DELETE FROM report_schedules WHERE id = ?", [id]);
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

/**
 * The mail seam.
 *
 * Defaults to services/notifications.ts's sendRawEmail and is overridden only
 * by tests — this suite has no module mocking (see tests/cloudwatchMetrics.test
 * for why), so an injectable parameter is the house pattern for asserting that
 * a real, correctly-shaped attachment was handed to the mailer.
 */
export type ReportEmailSender = (opts: {
  to: string;
  subject: string;
  html: string;
  attachments?: Array<{ filename: string; content: Buffer; contentType?: string }>;
  tenantId?: number;
  eventKey?: string;
}) => Promise<{ sent: boolean; error?: string }>;

export interface ScheduleRunOutcome {
  scheduleId: number;
  tenantId: number;
  status: "delivered" | "skipped" | "failed";
  /** Recipients the transport accepted. */
  sent: number;
  /** Recipients it did not. */
  failed: number;
  rows?: number;
  reason?: string;
}

export interface ProcessDueOptions {
  /** Overridable so a test can pin "now" rather than wait for the clock. */
  now?: Date;
  sendEmail?: ReportEmailSender;
  /** Bounds one tick; a backlog is worked through over successive ticks. */
  maxSchedules?: number;
}

interface DueRow {
  id: number;
  tenant_id: number;
  saved_report_id: number;
  frequency: ScheduleFrequency;
  recipient_emails: unknown;
  format: ScheduleFormat;
  created_by: number;
}

/**
 * Find every due schedule across every tenant and deliver it.
 *
 * Runs on the raw Db because it deliberately crosses tenants — it is the one
 * caller that must — and each schedule's own work is then done through a
 * TenantDb scoped to that schedule's tenant, so nothing downstream can wander.
 */
export async function processDueReportSchedules(
  db: Db,
  opts: ProcessDueOptions = {},
): Promise<ScheduleRunOutcome[]> {
  const now = opts.now ?? new Date();
  const send = opts.sendEmail ?? defaultSender;
  const max = Math.max(1, Math.trunc(opts.maxSchedules ?? 500));

  const due = await db.all<DueRow>(
    `SELECT id, tenant_id, saved_report_id, frequency, recipient_emails, format, created_by
       FROM report_schedules
      WHERE is_active = true AND next_run_at <= ?
      ORDER BY next_run_at, id
      LIMIT ${max}`,
    [now.toISOString()],
  );

  const outcomes: ScheduleRunOutcome[] = [];
  for (const row of due) {
    let outcome: ScheduleRunOutcome;
    try {
      outcome = await deliverOne(db, row, now, send);
    } catch (err) {
      // The point of this catch: one tenant's misconfiguration, one report
      // whose definition no longer validates, one soffice timeout — none of
      // them may stop the rest of the tick.
      outcome = {
        scheduleId: row.id, tenantId: row.tenant_id, status: "failed",
        sent: 0, failed: 0, reason: (err as Error).message,
      };
      logger.error(
        { err: (err as Error).message, scheduleId: row.id, tenantId: row.tenant_id },
        "report-schedule: delivery failed",
      );
    }

    // Advanced whether the run succeeded or failed. A schedule that is failing
    // must not be retried on every tick forever — it would turn one broken
    // report into an unbounded stream of failed sends — and `last_run_at`
    // moving while nothing arrives is exactly the signal the owner needs.
    try {
      await db.run(
        "UPDATE report_schedules SET last_run_at = ?, next_run_at = ? WHERE id = ?",
        [now.toISOString(), computeNextRun(row.frequency, now).toISOString(), row.id],
      );
    } catch (err) {
      logger.error(
        { err: (err as Error).message, scheduleId: row.id },
        "report-schedule: could not advance next_run_at",
      );
    }
    outcomes.push(outcome);
  }
  return outcomes;
}

const defaultSender: ReportEmailSender = (o) => sendRawEmail(o);

async function deliverOne(
  db: Db,
  row: DueRow,
  now: Date,
  send: ReportEmailSender,
): Promise<ScheduleRunOutcome> {
  const base = { scheduleId: row.id, tenantId: row.tenant_id };
  const tdb = getTenantDb(db, row.tenant_id) as unknown as TenantDb;

  const owner = await tdb.get<{ id: number; name: string | null; status: string }>(
    "SELECT id, name, status FROM users WHERE id = ?", [row.created_by],
  );
  if (!owner || owner.status !== "active") {
    // See the module header: a deactivated owner's standing export stops.
    return { ...base, status: "skipped", sent: 0, failed: 0, reason: "owner_inactive" };
  }

  const report = await tdb.get<{
    id: number; name: string; entity: string; fields: unknown; filters: unknown;
    group_by: string | null; sort: unknown; created_by: number; is_shared: boolean;
  }>(
    `SELECT id, name, entity, fields, filters, group_by, sort, created_by, is_shared
       FROM saved_reports WHERE id = ?`,
    [row.saved_report_id],
  );
  if (!report) {
    // ON DELETE CASCADE makes this all but unreachable; it is here because
    // "all but" is not "never", and a missing report must not throw.
    return { ...base, status: "skipped", sent: 0, failed: 0, reason: "report_missing" };
  }
  // CMS-303 (D-303-3): re-checked at every delivery, not only at create. A
  // report unshared after a colleague subscribed to it stops going out to them.
  if (report.created_by !== row.created_by && report.is_shared !== true) {
    return { ...base, status: "skipped", sent: 0, failed: 0, reason: "report_not_visible" };
  }

  const definition: ReportDefinition = normaliseDefinition({
    entity: report.entity,
    fields: parseMaybe(report.fields),
    filters: parseMaybe(report.filters),
    groupBy: report.group_by,
    sort: parseMaybe(report.sort),
  });

  // The owner's OWN roles — delegation is not resolved here (module header).
  const roleIds = await getUserRoleIds(tdb, row.created_by);
  const result = await runReport(
    db, tdb, row.tenant_id, row.created_by, roleIds, definition,
    { limit: MAX_REPORT_ROWS },
  );

  const recipients = parseRecipients(row.recipient_emails);
  if (recipients.length === 0) {
    return { ...base, status: "skipped", sent: 0, failed: 0, reason: "no_recipients" };
  }

  const stem = reportFileStem(report.name);
  const stamp = now.toISOString().slice(0, 10);
  const attachment = row.format === "pdf"
    ? {
        filename: `${stem}-${stamp}.pdf`,
        content: await renderReportPdf({
          reportName: report.name, result, generatedAt: now, runByName: owner.name ?? null,
        }),
        contentType: "application/pdf",
      }
    : {
        filename: `${stem}-${stamp}.csv`,
        content: Buffer.from(renderReportCsv(result), "utf8"),
        contentType: "text/csv; charset=utf-8",
      };

  // The body is the SAME HTML the PDF is typeset from, so the recipient can
  // read the report without opening the attachment and can never be shown a
  // summary that disagrees with the file beside it.
  const html = renderReportHtml({
    reportName: report.name, result, generatedAt: now, runByName: owner.name ?? null,
  });
  const subject = `${report.name} — ${row.frequency} report (${stamp})`;

  let sent = 0;
  let failed = 0;
  for (const to of recipients) {
    // Per recipient, so one bad address does not cost the others their copy.
    try {
      const res = await send({
        to, subject, html,
        attachments: [attachment],
        tenantId: row.tenant_id,
        eventKey: "report_schedule",
      });
      if (res.sent) sent += 1;
      else {
        failed += 1;
        logger.warn(
          { scheduleId: row.id, to, err: res.error }, "report-schedule: recipient send failed",
        );
      }
    } catch (err) {
      failed += 1;
      logger.warn(
        { scheduleId: row.id, to, err: (err as Error).message },
        "report-schedule: recipient send threw",
      );
    }
  }

  return {
    ...base,
    status: sent > 0 ? "delivered" : "failed",
    sent,
    failed,
    rows: result.rows.length,
  };
}

function parseMaybe(v: unknown): unknown {
  return typeof v === "string" ? safeParseArray(v) : v;
}

function parseRecipients(v: unknown): string[] {
  const list = typeof v === "string" ? safeParseArray(v) : v;
  return Array.isArray(list)
    ? list.map((x) => String(x).trim()).filter((s) => s !== "")
    : [];
}
