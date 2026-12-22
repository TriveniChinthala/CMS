/**
 * Distributed content: the CRM hears when a document it holds is withdrawn or expires (sprint 6: N1).
 *
 * A document pushed to Salesforce through CRM Publishing (crm_distribution_log, success) is Approved_Content__c there,
 * which Approved Emails attach and link. When the CMS recalls it (withdrawn, superseded, disabled, expired, deleted),
 * Salesforce must stop offering and sending it: the status is queued in crm_content_status_outbox and posted to the
 * content receiver (`approvalStatus: Withdrawn | Expired`). Delivery retries with the same back-off and admin alert as
 * the template outbox (services/crmEmailStatusSync.ts). The sweep finds every recalled distributed document with no
 * row yet, so nothing depends on a single hook firing.
 */
import type { Db } from "../db/pg/index.js";
import { db as rawDb } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { logger } from "../lib/logger.js";
import { getCrmOAuthSettings, decryptCrmSecret, fetchSalesforceToken } from "./crmOAuth.js";
import { loadDistributionDocument, payloadProfileFromApiUrl, postSalesforceJson } from "./crmDistribution.js";
import { ALERT_AFTER_HOURS, GIVE_UP_AFTER_DAYS, RETRY_BASE_MINUTES, RETRY_MAX_MINUTES, parseTextTime } from "./crmEmailStatusSync.js";
import { createNotification } from "./notifications.js";

export type ContentStatus = "Withdrawn" | "Expired";

export interface ContentOutboxRow {
  id: number;
  tenant_id: number;
  document_id: number;
  document_number: string;
  crm_status: ContentStatus;
  reason: string | null;
  state: "pending" | "delivered" | "failed";
  attempts: number;
  next_attempt_at: string;
  last_error: string | null;
  alerted_at: string | null;
  created_at: string;
}

const textTime = (ms: number = Date.now()): string => new Date(ms).toISOString().replace("T", " ").slice(0, 19);

/** Was this document ever delivered to the CRM? Only then is there anything to withdraw there. */
async function wasDistributed(tdb: TenantDb, documentId: number): Promise<boolean> {
  const row = await tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM crm_distribution_log WHERE document_id = ? AND status = 'success'", [documentId]);
  return Number(row?.n ?? 0) > 0;
}

/** Why a document can no longer be in the CRM, or null while it is current. */
export async function contentRecall(tdb: TenantDb, documentId: number, nowMs: number = Date.now()): Promise<{ status: ContentStatus; why: string } | null> {
  const doc = await loadDistributionDocument(tdb, documentId);
  if (!doc) return { status: "Withdrawn", why: "deleted" };
  if (doc.document_state_slug === "withdrawn") return { status: "Withdrawn", why: "withdrawn" };
  if (doc.superseded_at != null) return { status: "Withdrawn", why: "superseded" };
  if (doc.is_disabled === 1) return { status: "Withdrawn", why: "disabled" };
  if (doc.expires_at != null && parseTextTime(String(doc.expires_at)) < nowMs) return { status: "Expired", why: "expired" };
  return null;
}

/** Queue a status for a distributed document (idempotent; a failed row is re-armed). Not distributed = nothing to do. */
export async function enqueueContentStatus(tdb: TenantDb, documentId: number, status: ContentStatus, reason: string | null): Promise<boolean> {
  if (!(await wasDistributed(tdb, documentId))) return false;
  const doc = await tdb.get<{ document_number: string }>("SELECT document_number FROM documents WHERE id = ?", [documentId]);
  if (!doc) return false;
  const now = textTime();
  await tdb.run(
    `INSERT INTO crm_content_status_outbox (document_id, document_number, crm_status, reason, next_attempt_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (document_id, crm_status) DO UPDATE SET state = 'pending', next_attempt_at = ?, alerted_at = NULL
       WHERE crm_content_status_outbox.state = 'failed'`,
    [documentId, doc.document_number, status, reason, now, now],
  );
  return true;
}

/** Every distributed document that has been recalled and has no row for that status yet. Run by the scheduler. */
export async function sweepDistributedContent(db: Db = rawDb, nowMs: number = Date.now()): Promise<number> {
  const rows = await db.all<{ tenant_id: number; document_id: number }>(
    `SELECT DISTINCT l.tenant_id, l.document_id FROM crm_distribution_log l
      WHERE l.status = 'success'
        AND NOT EXISTS (SELECT 1 FROM crm_content_status_outbox o WHERE o.document_id = l.document_id)
      ORDER BY l.document_id LIMIT 2000`,
  );
  let queued = 0;
  for (const r of rows) {
    const tdb = getTenantDb(db, r.tenant_id);
    const recall = await contentRecall(tdb, r.document_id, nowMs);
    if (recall && (await enqueueContentStatus(tdb, r.document_id, recall.status, recall.why))) queued++;
  }
  return queued;
}

async function alertAdmins(tdb: TenantDb, message: string): Promise<void> {
  const admins = await tdb.all<{ id: number }>(
    `SELECT u.id FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
      WHERE r.slug = 'tenant-admin' AND COALESCE(u.status, 'active') = 'active'`,
  );
  for (const a of admins) await createNotification(tdb, a.id, "crm_email_review", message, null, "/app/distribution");
}

/** Post one status to the CRM's content receiver. Throws when the CRM did not accept it. */
async function pushContentStatus(tdb: TenantDb, row: ContentOutboxRow): Promise<void> {
  const crm = await getCrmOAuthSettings(tdb);
  if (!crm || !crm.enabled || !crm.api_url || !crm.client_secret_enc) throw new Error("crm_not_configured");
  // Only the CMS content-push receiver knows withdrawals; the older CLM endpoint has no such status.
  if (payloadProfileFromApiUrl(crm.api_url) !== "cms_content_push_v1") throw new Error("crm_endpoint_has_no_withdrawal");
  const token = await fetchSalesforceToken({
    accessTokenUrl: crm.access_token_url,
    clientId: crm.client_id,
    clientSecret: decryptCrmSecret(crm.client_secret_enc),
    clientAuth: crm.client_auth,
    scope: crm.scope,
  });
  const posted = await postSalesforceJson(crm.api_url, token, {
    cmsDocumentId: row.document_number,
    approvalStatus: row.crm_status,
    slideNo: 1,
  });
  const body = (posted.parsedJson && typeof posted.parsedJson === "object" ? posted.parsedJson : {}) as Record<string, unknown>;
  if (posted.httpStatus < 200 || posted.httpStatus >= 300 || body.success === false) {
    throw new Error(String(body.message ?? body.error ?? `salesforce_http_${posted.httpStatus}`).slice(0, 300));
  }
}

/** Deliver every due content status, across tenants. */
export async function processContentStatusOutbox(db: Db = rawDb, nowMs: number = Date.now()): Promise<{ delivered: number; pending: number; failed: number }> {
  const rows = await db.all<ContentOutboxRow>(
    // A tenant with CRM Distribution switched off is left alone: its rows wait until the function is on again.
    `SELECT o.* FROM crm_content_status_outbox o
       JOIN tenant_crm_oauth_settings s ON s.tenant_id = o.tenant_id AND s.enabled = 1 AND s.distribution_enabled <> 0
      WHERE o.state = 'pending' AND o.next_attempt_at <= ? ORDER BY o.id LIMIT 200`,
    [textTime(nowMs)],
  );
  const out = { delivered: 0, pending: 0, failed: 0 };
  for (const row of rows) {
    const tdb = getTenantDb(db, row.tenant_id);
    const claimed = await tdb.get<{ id: number }>(
      "UPDATE crm_content_status_outbox SET last_attempt_at = ?, attempts = attempts + 1 WHERE id = ? AND state = 'pending' AND next_attempt_at = ? RETURNING id",
      [textTime(nowMs), row.id, row.next_attempt_at],
    );
    if (!claimed) continue;
    const attempts = row.attempts + 1;
    try {
      await pushContentStatus(tdb, row);
      await tdb.run("UPDATE crm_content_status_outbox SET state = 'delivered', delivered_at = ?, last_error = NULL WHERE id = ?", [textTime(nowMs), row.id]);
      out.delivered++;
    } catch (err) {
      const message = ((err as Error).message ?? String(err)).slice(0, 500);
      const ageMs = nowMs - parseTextTime(row.created_at);
      const giveUp = ageMs >= GIVE_UP_AFTER_DAYS * 86_400_000;
      const delay = Math.min(RETRY_BASE_MINUTES * 2 ** Math.max(attempts - 1, 0), RETRY_MAX_MINUTES);
      await tdb.run(
        "UPDATE crm_content_status_outbox SET state = ?, last_error = ?, next_attempt_at = ? WHERE id = ?",
        [giveUp ? "failed" : "pending", message, textTime(nowMs + delay * 60_000), row.id],
      );
      if ((ageMs >= ALERT_AFTER_HOURS * 3_600_000 && !row.alerted_at) || giveUp) {
        await alertAdmins(tdb, `Salesforce has not confirmed that ${row.document_number} is ${row.crm_status.toLowerCase()}. Reps may still be able to attach it: check the Salesforce connection.`);
        await tdb.run("UPDATE crm_content_status_outbox SET alerted_at = ? WHERE id = ?", [textTime(nowMs), row.id]);
        logger.error({ outboxId: row.id, documentId: row.document_id, giveUp }, "crm-content-outbox: overdue for the CRM");
      }
      out[giveUp ? "failed" : "pending"]++;
    }
  }
  return out;
}
