/**
 * Approved Email: the CRM always ends up knowing what the CMS decided (sprint 2: P0-3, P0-4).
 *
 * OUTBOX (P0-4). Whenever a template the CRM may have stops being sendable (withdrawn, expired, expired because a
 * linked document was recalled) the status the CRM must hear is written to crm_email_status_outbox, in the same
 * transaction as the status change where there is one. processCrmStatusOutbox delivers it with back-off
 * (RETRY_BASE_MINUTES doubling, capped at RETRY_MAX_MINUTES), alerts the tenant admins once it is ALERT_AFTER_HOURS
 * overdue and gives up after GIVE_UP_AFTER_DAYS (still alerted, still visible). Nothing is "logged and forgotten".
 *
 * RECONCILIATION (P0-4). reconcileCrmStatus finds templates the CMS no longer offers that reached the CRM but have
 * no outbox row for that status (a crash between the change and the enqueue, a "CMS only" withdraw, rows from
 * before this migration) and enqueues them.
 *
 * LINKED DOCUMENTS (P0-3). A template may only be sent while every document it links is still the approved,
 * current version it was approved with. cascadeLinkedDocumentRecall expires the templates using a document that was
 * withdrawn, superseded (a newer version, or superseded_at), disabled, expired or deleted, closes their permanent
 * links, tells the CRM through the outbox and notifies the submitter and the tenant admins. It runs inside a
 * document transition to Withdrawn and, for every other way a document stops being current (expiry, supersede,
 * disable have no hook), in sweepLinkedDocuments on the same schedule as the outbox.
 */
import type { Db } from "../db/pg/index.js";
import { db as rawDb } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { logger } from "../lib/logger.js";
import { writeAudit } from "./audit.js";
import { createNotification } from "./notifications.js";
import { loadDistributionDocument } from "./crmDistribution.js";
import {
  pushLifecycleStatusToCrm,
  templateDocumentNumbers,
  type CrmEmailTemplateLifecycle,
} from "./crmEmailTemplates.js";
import { revokeViewLinks } from "./crmEmailViewLinks.js";
import { isCrmEmailFeatureEnabled } from "./crmOAuth.js";

/** "Unstaged" (G2, migration 192): withdraw the template's staged test copy (<CRM id>~TEST), not the live one. */
export type CrmLifecycleStatus = "Withdrawn" | "Expired" | "Unstaged";

export const RETRY_BASE_MINUTES = 15;
export const RETRY_MAX_MINUTES = 6 * 60;
export const ALERT_AFTER_HOURS = 24;
export const GIVE_UP_AFTER_DAYS = 7;

/** Template statuses that still mean "sendable, or about to be": the ones a recalled document must stop. */
const USABLE_STATUSES = ["approved", "published", "publish_failed"] as const;

export interface OutboxRow {
  id: number;
  tenant_id: number;
  lifecycle_id: number;
  crm_status: CrmLifecycleStatus;
  reason: string | null;
  state: "pending" | "delivered" | "failed";
  attempts: number;
  next_attempt_at: string;
  last_attempt_at: string | null;
  last_error: string | null;
  delivered_at: string | null;
  alerted_at: string | null;
  created_at: string;
}

const textTime = (ms: number = Date.now()): string => new Date(ms).toISOString().replace("T", " ").slice(0, 19);
/** A stored time as UTC ms: "YYYY-MM-DD HH:MM:SS" (UTC by convention) or an ISO string with its own zone. */
export const parseTextTime = (t: string): number => {
  const v = String(t).trim().replace(" ", "T");
  return /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(v) ? Date.parse(v) : Date.parse(`${v}Z`);
};

/**
 * Queue a status for the CRM. Idempotent per (template version, status): a pending row stays as it is, a failed one
 * is re-armed, a delivered one is left alone unless `redeliver` (the CRM may have lost it: reconciliation).
 */
export async function enqueueCrmStatus(
  tdb: TenantDb,
  lifecycleId: number,
  status: CrmLifecycleStatus,
  reason: string | null,
  opts: { delivered?: boolean } = {},
): Promise<void> {
  const now = textTime();
  if (opts.delivered) {
    // The caller already told the CRM (a synchronous withdraw): record it, so reconciliation does not repeat it.
    await tdb.run(
      `INSERT INTO crm_email_status_outbox (lifecycle_id, crm_status, reason, state, attempts, last_attempt_at, delivered_at, next_attempt_at)
       VALUES (?, ?, ?, 'delivered', 1, ?, ?, ?)
       ON CONFLICT (lifecycle_id, crm_status) DO UPDATE SET state = 'delivered', delivered_at = ?, last_error = NULL`,
      [lifecycleId, status, reason, now, now, now, now],
    );
    return;
  }
  await tdb.run(
    `INSERT INTO crm_email_status_outbox (lifecycle_id, crm_status, reason, next_attempt_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (lifecycle_id, crm_status) DO UPDATE
       SET state = 'pending', next_attempt_at = ?, alerted_at = NULL
       WHERE crm_email_status_outbox.state = 'failed'`,
    [lifecycleId, status, reason, now, now],
  );
}

function backoffMinutes(attempts: number): number {
  return Math.min(RETRY_BASE_MINUTES * 2 ** Math.max(attempts - 1, 0), RETRY_MAX_MINUTES);
}

async function alertAdmins(tdb: TenantDb, message: string): Promise<void> {
  const admins = await tdb.all<{ id: number }>(
    `SELECT u.id FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
      WHERE r.slug = 'tenant-admin' AND COALESCE(u.status, 'active') = 'active'`,
  );
  for (const a of admins) await createNotification(tdb, a.id, "crm_email_review", message, null, "/app/admin/crm-email-templates");
}

/**
 * Deliver one row now. Returns its new state. Never throws for a CRM failure: that is what the row records.
 * While Approved Email is switched off the row just waits: nothing is attempted, alerted or given up on.
 */
export async function deliverOutboxRow(tdb: TenantDb, row: OutboxRow, nowMs: number = Date.now()): Promise<OutboxRow["state"]> {
  if (!(await isCrmEmailFeatureEnabled(tdb))) return row.state;
  // Claim it: two workers must not both push and both count the attempt.
  const claimed = await tdb.get<{ id: number }>(
    `UPDATE crm_email_status_outbox SET last_attempt_at = ?, attempts = attempts + 1
      WHERE id = ? AND state = 'pending' AND next_attempt_at = ? RETURNING id`,
    [textTime(nowMs), row.id, row.next_attempt_at],
  );
  if (!claimed) return row.state;
  const attempts = row.attempts + 1;
  const lc = await tdb.get<CrmEmailTemplateLifecycle>("SELECT * FROM crm_email_template_lifecycle WHERE id = ?", [row.lifecycle_id]);
  if (!lc) {
    await tdb.run("UPDATE crm_email_status_outbox SET state = 'failed', last_error = 'template not found' WHERE id = ?", [row.id]);
    return "failed";
  }
  try {
    if (row.crm_status === "Unstaged") {
      const { unstagePayload } = await import("./crmEmailStaging.js");
      const { pushTemplateToCrm } = await import("./crmEmailTemplates.js");
      await pushTemplateToCrm(tdb, unstagePayload(lc), `crm-etl-${lc.tenant_id}-${lc.id}-v${lc.version}-unstaged-${row.id}`);
    } else {
      await pushLifecycleStatusToCrm(tdb, lc, row.crm_status);
    }
    const now = textTime(nowMs);
    await tdb.run("UPDATE crm_email_status_outbox SET state = 'delivered', delivered_at = ?, last_error = NULL WHERE id = ?", [now, row.id]);
    await tdb.run("UPDATE crm_email_template_lifecycle SET crm_last_sync_at = ? WHERE id = ?", [now, lc.id]);
    return "delivered";
  } catch (err) {
    const message = ((err as Error).message ?? String(err)).slice(0, 500);
    const ageMs = nowMs - parseTextTime(row.created_at);
    const giveUp = ageMs >= GIVE_UP_AFTER_DAYS * 86_400_000;
    await tdb.run(
      "UPDATE crm_email_status_outbox SET state = ?, last_error = ?, next_attempt_at = ? WHERE id = ?",
      [giveUp ? "failed" : "pending", message, textTime(nowMs + backoffMinutes(attempts) * 60_000), row.id],
    );
    const overdue = ageMs >= ALERT_AFTER_HOURS * 3_600_000;
    if ((overdue && !row.alerted_at) || giveUp) {
      const name = lc.template_name || lc.email_template_key;
      await alertAdmins(
        tdb,
        giveUp
          ? `Salesforce never confirmed that "${name}" is ${row.crm_status.toLowerCase()}. The CMS stopped retrying after ${GIVE_UP_AFTER_DAYS} days: check the Salesforce connection and withdraw it there by hand.`
          : `"${name}" is ${row.crm_status.toLowerCase()} in the CMS but Salesforce has not confirmed it for ${Math.floor(ageMs / 3_600_000)} hours. Reps may still be able to send it: check the Salesforce connection.`,
      );
      await tdb.run("UPDATE crm_email_status_outbox SET alerted_at = ? WHERE id = ?", [textTime(nowMs), row.id]);
      logger.error({ outboxId: row.id, lifecycleId: lc.id, giveUp }, "crm-status-outbox: overdue for the CRM");
    }
    return giveUp ? "failed" : "pending";
  }
}

/** Deliver every due row, across tenants. Run by the scheduler. */
export async function processCrmStatusOutbox(db: Db = rawDb, nowMs: number = Date.now()): Promise<{ delivered: number; pending: number; failed: number }> {
  const rows = await db.all<OutboxRow>(
    // Waiting rows of tenants with Approved Email off are left out, so they never fill the batch.
    `SELECT o.* FROM crm_email_status_outbox o
       JOIN tenant_crm_oauth_settings s ON s.tenant_id = o.tenant_id AND s.enabled = 1 AND s.email_template_enabled <> 0
      WHERE o.state = 'pending' AND o.next_attempt_at <= ? ORDER BY o.id LIMIT 200`,
    [textTime(nowMs)],
  );
  const out = { delivered: 0, pending: 0, failed: 0 };
  for (const row of rows) {
    const state = await deliverOutboxRow(getTenantDb(db, row.tenant_id), row, nowMs).catch((err) => {
      logger.error({ err, outboxId: row.id }, "crm-status-outbox: delivery crashed");
      return "pending" as const;
    });
    out[state]++;
  }
  return out;
}

/**
 * Templates the CMS no longer offers, that the CRM did receive, with nothing queued or delivered for that status:
 * enqueue them. Withdrawn and expired only (superseded is replaced in place by the newer version's publish).
 */
export async function reconcileCrmStatus(db: Db = rawDb): Promise<number> {
  const rows = await db.all<{ id: number; tenant_id: number; crm_status: string; withdrawal_reason: string | null }>(
    `SELECT l.id, l.tenant_id, l.crm_status, l.withdrawal_reason
       FROM crm_email_template_lifecycle l
      WHERE l.crm_status IN ('withdrawn', 'expired')
        AND (l.crm_template_id IS NOT NULL OR l.crm_published_at IS NOT NULL OR l.crm_publish_attempts > 0)
        AND NOT EXISTS (
          SELECT 1 FROM crm_email_status_outbox o
           WHERE o.lifecycle_id = l.id
             AND o.crm_status = CASE WHEN l.crm_status = 'withdrawn' THEN 'Withdrawn' ELSE 'Expired' END)
      ORDER BY l.id LIMIT 500`,
  );
  for (const r of rows) {
    await enqueueCrmStatus(getTenantDb(db, r.tenant_id), r.id, r.crm_status === "withdrawn" ? "Withdrawn" : "Expired", r.withdrawal_reason ?? "reconciliation");
  }
  if (rows.length > 0) logger.warn({ count: rows.length }, "crm-status-outbox: reconciliation queued statuses the CRM had not been sent");
  return rows.length;
}

// ---------------------------------------------------------------------------
// Linked documents (P0-3)
// ---------------------------------------------------------------------------

export interface DocumentRecall {
  documentNumber: string;
  why: "withdrawn" | "superseded" | "disabled" | "expired" | "missing" | "new_version";
}

const RECALL_TEXT: Record<DocumentRecall["why"], string> = {
  withdrawn: "was withdrawn",
  superseded: "was superseded",
  disabled: "was disabled",
  expired: "has expired",
  missing: "no longer exists",
  new_version: "has a newer version than the one the template was approved with",
};

function parseVersions(raw: string | null | undefined): Record<string, number> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, number>) : {};
  } catch {
    return {};
  }
}

/**
 * Why each linked document of a template can no longer be sent, or [] when they all can. A missing document is a
 * recall here (it used to be skipped). A document approved at another version than the template recorded is too.
 */
export async function recalledLinkedDocuments(tdb: TenantDb, lc: CrmEmailTemplateLifecycle, nowMs: number = Date.now()): Promise<DocumentRecall[]> {
  const source = lc.source_document_id
    ? await tdb.get<{ document_number: string }>("SELECT document_number FROM documents WHERE id = ?", [lc.source_document_id])
    : null;
  const numbers = templateDocumentNumbers(lc.allowed_content_ids, source?.document_number ?? null);
  // P1-3: the MLR approval of the layout the email was built on is a document it stands on too.
  const baseVersion = (lc as { base_layout_version_id?: number | null }).base_layout_version_id;
  if (baseVersion) {
    const layoutApproval = await tdb.get<{ document_number: string }>(
      "SELECT d.document_number FROM email_layout_versions v JOIN documents d ON d.id = v.approval_document_id WHERE v.id = ?",
      [baseVersion],
    );
    if (layoutApproval && !numbers.includes(layoutApproval.document_number)) numbers.push(layoutApproval.document_number);
  }
  if (numbers.length === 0) return [];
  const rows = await tdb.all<{ id: number; document_number: string }>(
    `SELECT id, document_number FROM documents WHERE document_number IN (${numbers.map(() => "?").join(",")})`,
    numbers,
  );
  const byNumber = new Map(rows.map((r) => [r.document_number, Number(r.id)]));
  const pinned = parseVersions((lc as { approved_document_versions?: string | null }).approved_document_versions);
  const out: DocumentRecall[] = [];
  for (const n of numbers) {
    const id = byNumber.get(n);
    const doc = id ? await loadDistributionDocument(tdb, id) : null;
    if (!doc) { out.push({ documentNumber: n, why: "missing" }); continue; }
    if (doc.document_state_slug === "withdrawn") out.push({ documentNumber: n, why: "withdrawn" });
    else if (doc.superseded_at != null) out.push({ documentNumber: n, why: "superseded" });
    else if (doc.is_disabled === 1) out.push({ documentNumber: n, why: "disabled" });
    else if (doc.expires_at != null && parseTextTime(String(doc.expires_at)) < nowMs) out.push({ documentNumber: n, why: "expired" });
    else if (pinned[n] != null && doc.current_version_id != null && Number(pinned[n]) !== Number(doc.current_version_id)) {
      out.push({ documentNumber: n, why: "new_version" });
    }
  }
  return out;
}

export function describeRecalls(recalls: DocumentRecall[]): string {
  return recalls.map((r) => `${r.documentNumber} ${RECALL_TEXT[r.why]}`).join("; ");
}

/**
 * Expire one template because of its linked documents: status, reason, links closed, CRM told (outbox), people
 * told. Guarded on the status it read, so a concurrent change wins. Returns false when nothing changed.
 */
export async function expireForLinkedDocuments(
  tdb: TenantDb,
  lc: CrmEmailTemplateLifecycle,
  recalls: DocumentRecall[],
  actorId: number | null,
  auditDb: Db = rawDb,
): Promise<boolean> {
  if (recalls.length === 0) return false;
  const reason = `A linked document ${describeRecalls(recalls)}.`;
  const now = textTime();
  const row = await tdb.get<{ id: number }>(
    `UPDATE crm_email_template_lifecycle
        SET crm_status = 'expired', linked_document_recall = ?, withdrawal_reason = ?, updated_at = ?
      WHERE id = ? AND crm_status = ? RETURNING id`,
    [JSON.stringify(recalls), reason.slice(0, 1000), now, lc.id, lc.crm_status],
  );
  if (!row) return false;
  await mirrorEmailPublications(tdb, lc.email_template_key, actorId);
  // The CRM may hold it if it was ever pushed (published, or a publish that failed half-way).
  if (lc.crm_status === "published" || lc.crm_status === "publish_failed") {
    await enqueueCrmStatus(tdb, lc.id, "Expired", reason);
  }
  if (lc.cms_document_id) await revokeViewLinks(tdb, lc.tenant_id, `tpl:${lc.cms_document_id}`, reason);
  await writeAudit(auditDb, {
    actorId,
    actorType: actorId ? "user" : "system",
    action: "crm_email_template.expired_linked_document",
    targetType: "crm_email_template_lifecycle",
    targetId: lc.id,
    after: { status: "expired", previous: lc.crm_status, recalls },
    module: "crm_email_templates",
    tenantId: lc.tenant_id,
  });
  const name = lc.template_name || lc.email_template_key;
  const message = `"${name}" can no longer be sent: ${reason} Replace or remove the document and submit the template again.`;
  const notify = new Set<number>();
  if (lc.submitted_by) notify.add(Number(lc.submitted_by));
  for (const n of notify) await createNotification(tdb, n, "crm_email_review", message, null, "/app/admin/crm-email-templates");
  await alertAdmins(tdb, message);
  return true;
}

/**
 * Approved Email was switched off after this template went live, and its review document has now left approval:
 * withdraw it, close its links and queue the withdrawal for the CRM (delivered when the function is on again).
 */
export async function withdrawForLostApproval(
  tdb: TenantDb,
  lc: CrmEmailTemplateLifecycle,
  actorId: number | null,
  auditDb: Db = rawDb,
): Promise<void> {
  const reason = "Its review document is no longer approved.";
  const now = textTime();
  const row = await tdb.get<{ id: number }>(
    `UPDATE crm_email_template_lifecycle
        SET crm_status = 'withdrawn', withdrawn_by = ?, withdrawn_at = ?, withdrawal_reason = ?, updated_at = ?
      WHERE id = ? AND crm_status = ? RETURNING id`,
    [actorId, now, reason, now, lc.id, lc.crm_status],
  );
  if (!row) return;
  await mirrorEmailPublications(tdb, lc.email_template_key, actorId);
  await enqueueCrmStatus(tdb, lc.id, "Withdrawn", reason);
  if (lc.crm_staged_at && !lc.crm_unstaged_at) {
    const { unstageTemplate } = await import("./crmEmailStaging.js");
    await unstageTemplate(tdb, lc, "withdrawn");
  }
  if (lc.cms_document_id) await revokeViewLinks(tdb, lc.tenant_id, `tpl:${lc.cms_document_id}`, reason);
  await writeAudit(auditDb, {
    actorId,
    actorType: actorId ? "user" : "system",
    action: "crm_email_template.withdrawn_lost_approval",
    targetType: "crm_email_template_lifecycle",
    targetId: lc.id,
    after: { status: "withdrawn", previous: lc.crm_status },
    module: "crm_email_templates",
    tenantId: lc.tenant_id,
  });
}

/**
 * R6 follow-up: an Approved Email (or fragment) stands on its MLR approval code. When that code is REVOKED (a person
 * voids the approval) or EXPIRES, the email may not be sent any more: it is withdrawn here, the CRM is told through
 * the outbox (never a network call: this also runs inside the revocation's transaction), a staged test copy goes
 * too, the template's view links close, and its submitter and the tenant admins are told.
 *
 * A SUPERSEDED code never withdraws anything: when v2 of an email is approved, v1's code is superseded while v1 is
 * still the live template until v2 is published.
 */
export interface InactiveApprovalCode {
  code: string;
  status: "revoked" | "expired";
  /** Why it was revoked (the revoker's reason); null for an expiry. */
  reason?: string | null;
}

export async function withdrawForInactiveApprovalCode(
  tdb: TenantDb,
  lc: CrmEmailTemplateLifecycle,
  code: InactiveApprovalCode,
  actorId: number | null,
  auditDb: Db = rawDb,
): Promise<boolean> {
  const reason = code.status === "revoked"
    ? `MLR approval code ${code.code} was revoked${code.reason ? `: ${code.reason}` : ""}.`
    : `MLR approval code ${code.code} expired.`;
  const now = textTime();
  const row = await tdb.get<{ id: number }>(
    `UPDATE crm_email_template_lifecycle
        SET crm_status = 'withdrawn', withdrawn_by = ?, withdrawn_at = ?, withdrawal_reason = ?, updated_at = ?
      WHERE id = ? AND crm_status = ? RETURNING id`,
    [actorId, now, reason.slice(0, 1000), now, lc.id, lc.crm_status],
  );
  if (!row) return false;
  await mirrorEmailPublications(tdb, lc.email_template_key, actorId);
  // The CRM may hold it if it was ever pushed (published, or a publish that failed half-way). A fragment's status
  // goes to the fragment receiver: the outbox routes it by kind.
  if (lc.crm_status === "published" || lc.crm_status === "publish_failed") {
    await enqueueCrmStatus(tdb, lc.id, "Withdrawn", reason);
  }
  if (lc.crm_staged_at && !lc.crm_unstaged_at) {
    const { unstageTemplate } = await import("./crmEmailStaging.js");
    await unstageTemplate(tdb, lc, "withdrawn");
  }
  if (lc.cms_document_id) await revokeViewLinks(tdb, lc.tenant_id, `tpl:${lc.cms_document_id}`, reason);
  await writeAudit(auditDb, {
    actorId,
    actorType: actorId ? "user" : "system",
    action: "crm_email_template.withdrawn_approval_code",
    targetType: "crm_email_template_lifecycle",
    targetId: lc.id,
    after: { status: "withdrawn", previous: lc.crm_status, approvalCode: code.code, codeStatus: code.status },
    module: "crm_email_templates",
    tenantId: lc.tenant_id,
  });
  const name = lc.template_name || lc.email_template_key;
  const what = lc.crm_kind === "fragment" ? "fragment" : "email";
  const message = `"${name}" was withdrawn: ${reason} Reps can no longer send this ${what}. Submit it for a new MLR approval to use it again.`;
  if (lc.submitted_by) await createNotification(tdb, Number(lc.submitted_by), "crm_email_review", message, null, "/app/admin/crm-email-templates");
  await alertAdmins(tdb, message);
  return true;
}

/**
 * Withdraw every usable email and fragment approved under one code (the approved review-document version the code
 * was issued for). Called by the revocation and the expiry job; a version that still has another ACTIVE code keeps
 * its emails. Returns how many were withdrawn.
 */
export async function withdrawForApprovalCodeRow(
  tdb: TenantDb,
  codeRow: { document_id: number | null; document_version_id: number | null; code: string; status: string; revocation_reason?: string | null },
  actorId: number | null,
  auditDb: Db = rawDb,
): Promise<number> {
  if (codeRow.status !== "revoked" && codeRow.status !== "expired") return 0;
  if (codeRow.document_id == null) return 0;
  const statuses = USABLE_STATUSES.map(() => "?").join(", ");
  const candidates = codeRow.document_version_id != null
    ? await tdb.all<CrmEmailTemplateLifecycle>(
        `SELECT * FROM crm_email_template_lifecycle WHERE document_id = ? AND document_version_id = ? AND crm_status IN (${statuses})`,
        [codeRow.document_id, codeRow.document_version_id, ...USABLE_STATUSES],
      )
    : await tdb.all<CrmEmailTemplateLifecycle>(
        `SELECT * FROM crm_email_template_lifecycle WHERE document_id = ? AND crm_status IN (${statuses})`,
        [codeRow.document_id, ...USABLE_STATUSES],
      );
  if (candidates.length === 0) return 0;
  const { approvalCodeFor } = await import("./crmEmailTemplates.js");
  let withdrawn = 0;
  for (const lc of candidates) {
    if ((await approvalCodeFor(tdb, lc)).state === "active") continue;
    const code: InactiveApprovalCode = { code: codeRow.code, status: codeRow.status as "revoked" | "expired", reason: codeRow.revocation_reason ?? null };
    if (await withdrawForInactiveApprovalCode(tdb, lc, code, actorId, auditDb)) withdrawn++;
  }
  return withdrawn;
}

/**
 * Safety net for the revocation and expiry hooks: any usable email or fragment whose approved version's code is
 * revoked or expired, with no active code for that version, is withdrawn. Run by the 15-minute status sync.
 */
export async function sweepInactiveApprovalCodes(db: Db = rawDb): Promise<number> {
  const rows = await db.all<{ tenant_id: number; document_id: number; document_version_id: number; code: string; status: string; revocation_reason: string | null }>(
    `SELECT DISTINCT lc.tenant_id, ac.document_id, ac.document_version_id, ac.code, ac.status, ac.revocation_reason
       FROM crm_email_template_lifecycle lc
       JOIN approval_codes ac
         ON ac.tenant_id = lc.tenant_id AND ac.document_id = lc.document_id AND ac.document_version_id = lc.document_version_id
      WHERE lc.crm_status IN (${USABLE_STATUSES.map(() => "?").join(", ")})
        AND ac.status IN ('revoked', 'expired')
        AND NOT EXISTS (
          SELECT 1 FROM approval_codes a2
           WHERE a2.tenant_id = lc.tenant_id AND a2.document_id = lc.document_id
             AND a2.document_version_id = lc.document_version_id AND a2.status = 'active')
      LIMIT 500`,
    [...USABLE_STATUSES],
  );
  let withdrawn = 0;
  for (const r of rows) {
    try {
      withdrawn += await withdrawForApprovalCodeRow(getTenantDb(db, r.tenant_id), r, null, db);
    } catch (err) {
      logger.error({ err, tenantId: r.tenant_id, code: r.code }, "crm-status-sync: approval-code withdrawal failed");
    }
  }
  return withdrawn;
}

/**
 * A document left the approved state (inside its transition): expire every usable template that links it. The CRM
 * is told afterwards by the outbox, never from inside the transaction.
 */
export async function cascadeLinkedDocumentRecall(tdb: TenantDb, documentId: number, actorId: number | null, auditDb: Db): Promise<number> {
  const doc = await tdb.get<{ document_number: string }>("SELECT document_number FROM documents WHERE id = ?", [documentId]);
  if (!doc) return 0;
  const candidates = await tdb.all<CrmEmailTemplateLifecycle>(
    `SELECT l.* FROM crm_email_template_lifecycle l
      WHERE l.crm_status IN (${USABLE_STATUSES.map(() => "?").join(", ")})
        AND (l.source_document_id = ? OR l.allowed_content_ids LIKE ?
             OR l.base_layout_version_id IN (SELECT id FROM email_layout_versions WHERE approval_document_id = ?))`,
    [...USABLE_STATUSES, documentId, `%${doc.document_number}%`, documentId],
  );
  let expired = 0;
  for (const lc of candidates) {
    const recalls = (await recalledLinkedDocuments(tdb, lc)).filter((r) => r.documentNumber === doc.document_number);
    if (await expireForLinkedDocuments(tdb, lc, recalls.length > 0 ? recalls : [{ documentNumber: doc.document_number, why: "withdrawn" }], actorId, auditDb)) expired++;
  }
  return expired;
}

/** Every usable template, across tenants: expire the ones whose linked documents were recalled. Run by the scheduler. */
export async function sweepLinkedDocuments(db: Db = rawDb, nowMs: number = Date.now()): Promise<number> {
  const rows = await db.all<{ id: number; tenant_id: number }>(
    `SELECT id, tenant_id FROM crm_email_template_lifecycle WHERE crm_status IN (${USABLE_STATUSES.map(() => "?").join(", ")}) ORDER BY id LIMIT 2000`,
    [...USABLE_STATUSES],
  );
  let expired = 0;
  for (const r of rows) {
    const tdb = getTenantDb(db, r.tenant_id);
    const lc = await tdb.get<CrmEmailTemplateLifecycle>("SELECT * FROM crm_email_template_lifecycle WHERE id = ?", [r.id]);
    if (!lc) continue;
    const recalls = await recalledLinkedDocuments(tdb, lc, nowMs);
    if (recalls.length > 0 && (await expireForLinkedDocuments(tdb, lc, recalls, null, db))) expired++;
  }
  return expired;
}

/** One scheduler tick: reconcile, sweep linked documents, then deliver. */
export async function runCrmStatusSync(db: Db = rawDb): Promise<{
  reconciled: number; expired: number; delivered: number; pending: number; failed: number;
  content: { queued: number; delivered: number; pending: number; failed: number };
}> {
  const reconciled = await reconcileCrmStatus(db);
  const expired = await sweepLinkedDocuments(db);
  // R6: an email whose MLR approval code was revoked or expired is withdrawn (safety net for the hooks).
  await sweepInactiveApprovalCodes(db);
  // G2: a staged copy whose template left review or approval is withdrawn from the CRM.
  const { sweepStagedTemplates } = await import("./crmEmailStaging.js");
  await sweepStagedTemplates(db);
  const delivery = await processCrmStatusOutbox(db);
  // N1: distributed content that was withdrawn, superseded, disabled or expired is withdrawn in the CRM too.
  const { sweepDistributedContent, processContentStatusOutbox } = await import("./crmContentStatusSync.js");
  const queued = await sweepDistributedContent(db);
  const content = { queued, ...(await processContentStatusOutbox(db)) };
  // The Publishing dashboards and calendar: CLM content in the CRM is live, recalled or expired on the CLM channel
  // (this also records content sent before the mirror existed).
  const { syncCrmClmPublications } = await import("./crmEmailPublication.js");
  const sentTenants = await db.all<{ tenant_id: number }>("SELECT DISTINCT tenant_id FROM crm_distribution_log WHERE status = 'success'");
  for (const { tenant_id } of sentTenants) {
    await syncCrmClmPublications(getTenantDb(db, tenant_id))
      .catch((err) => logger.warn({ err, tenantId: tenant_id }, "could not update CLM publication records"));
  }
  // G1: a template whose slot needs fragments but has none usable left is flagged to its owner.
  const { sweepAllFragmentSlots } = await import("./crmEmailFragments.js");
  await sweepAllFragmentSlots(db);
  return { reconciled, expired, ...delivery, content };
}

/** The Publishing dashboards: an email that left the market is no longer live on the email channel. Never fails the sync. */
async function mirrorEmailPublications(tdb: TenantDb, templateKey: string, actorId: number | null): Promise<void> {
  try {
    const { syncCrmEmailPublications } = await import("./crmEmailPublication.js");
    await syncCrmEmailPublications(tdb, { templateKey, actorId });
  } catch (err) {
    logger.warn({ err, templateKey }, "could not update the email channel's publication records");
  }
}
