/**
 * Re-certification reminders for Approved Email (sprint 3: P1-12).
 *
 * Every approved or published template has an expiry (valid_until, capped at approval by the review document and by
 * every document it links or carries). REMINDER_DAYS before it, the author and the tenant admins are told, once per
 * threshold and version, so the template is re-submitted for MLR review in time. When it expires the hourly
 * crm-expiry sweep stops it and tells the CRM (services/scheduler.ts, outbox).
 */
import type { Db } from "../db/pg/index.js";
import { db as rawDb } from "../db/pg/index.js";
import { getTenantDb } from "../db/pg/tenantDb.js";
import { logger } from "../lib/logger.js";
import { createNotification } from "./notifications.js";

export const REMINDER_DAYS = [30, 7, 1] as const;

const DAY_MS = 86_400_000;
const parseText = (t: string): number => Date.parse(`${String(t).replace(" ", "T").slice(0, 19)}Z`);

function parseSent(raw: string | null): number[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v.map(Number).filter((n) => Number.isFinite(n)) : [];
  } catch {
    return [];
  }
}

/** Send the reminders that are due. Returns how many templates were reminded. Run daily by the scheduler. */
export async function runCrmEmailExpiryReminders(db: Db = rawDb, nowMs: number = Date.now()): Promise<number> {
  const horizon = new Date(nowMs + (REMINDER_DAYS[0] + 1) * DAY_MS).toISOString().replace("T", " ").slice(0, 19);
  const now = new Date(nowMs).toISOString().replace("T", " ").slice(0, 19);
  const rows = await db.all<{
    id: number; tenant_id: number; template_name: string | null; email_template_key: string; crm_status: string;
    valid_until: string; submitted_by: number | null; expiry_reminders_sent: string | null;
  }>(
    `SELECT id, tenant_id, template_name, email_template_key, crm_status, valid_until, submitted_by, expiry_reminders_sent
       FROM crm_email_template_lifecycle
      WHERE crm_status IN ('approved', 'published') AND valid_until IS NOT NULL AND valid_until > ? AND valid_until <= ?
      ORDER BY id LIMIT 2000`,
    [now, horizon],
  );
  let reminded = 0;
  for (const r of rows) {
    const daysLeft = Math.ceil((parseText(r.valid_until) - nowMs) / DAY_MS);
    const sent = parseSent(r.expiry_reminders_sent);
    // The tightest threshold reached and not yet sent; the wider ones it passed are marked sent with it.
    const due = REMINDER_DAYS.filter((d) => daysLeft <= d && !sent.includes(d));
    if (due.length === 0) continue;
    const tdb = getTenantDb(db, r.tenant_id);
    const name = r.template_name || r.email_template_key;
    const when = r.valid_until.slice(0, 10);
    const live = r.crm_status === "published" ? "Reps can send it until then; after that it is withdrawn from the CRM automatically." : "It has not been published yet.";
    const message = `"${name}" expires on ${when} (${daysLeft} day${daysLeft === 1 ? "" : "s"} left). ${live} To keep it, submit it again for MLR review before then.`;
    const recipients = new Set<number>();
    if (r.submitted_by) recipients.add(Number(r.submitted_by));
    const admins = await tdb.all<{ id: number }>(
      `SELECT u.id FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles ro ON ro.id = ur.role_id
        WHERE ro.slug = 'tenant-admin' AND COALESCE(u.status, 'active') = 'active'`,
    );
    for (const a of admins) recipients.add(Number(a.id));
    for (const u of recipients) await createNotification(tdb, u, "crm_email_review", message, null, "/app/admin/crm-email-templates");
    await tdb.run("UPDATE crm_email_template_lifecycle SET expiry_reminders_sent = ? WHERE id = ?", [JSON.stringify([...sent, ...due].sort((a, b) => b - a)), r.id]);
    reminded++;
  }
  if (reminded > 0) logger.info({ reminded }, "crm-email-expiry: re-certification reminders sent");
  return reminded;
}
