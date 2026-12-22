/**
 * Bulk notification digests (tracker M7) — one notice per person per bulk
 * action instead of one per document.
 *
 * THE PROBLEM. The per-document notifiers (binder filing, stage transitions,
 * task reassignment) are called once per document by the bulk paths, so a
 * 1,000-document "Add to binder" mailed the owner 1,000 times.
 *
 * HOW. A bulk action runs inside collectNotificationDigest(). While a digest
 * is active, those notifiers still work out exactly WHO they would tell and
 * WHAT they would say (their recipient rules are unchanged), but instead of
 * sending they add an entry here. When the action ends, sendNotificationDigest
 * sends each recipient ONE in-app notification and ONE email listing what
 * happened to their documents (count + the first DIGEST_LIST_CAP, "and N
 * more"). Outside a digest — every single-document action — nothing changes:
 * the notifiers send immediately, per document, as before.
 *
 * Rules the digest applies on top of the notifiers' own:
 *   - The person who ran the action is never sent a digest: they already get
 *     the bulk-job completion notice, which lists every outcome.
 *   - A recipient is only shown documents they can read right now (canRead,
 *     the single read gate) — a digest is a list, and a list must not name a
 *     document its reader could not open. Nothing about the hidden ones is
 *     disclosed, not even their number.
 *   - Preferences are the ordinary ones: the in-app row goes through
 *     createNotification (per-category opt-out), the email through
 *     sendNotification (email_notifications_enabled, inactive users, push,
 *     webhooks).
 *
 * The bulk-job runner also persists the entries on the job row as they are
 * collected (bulk_jobs.notification_digest), so a job interrupted by a restart
 * still sends the digest for what it actually did.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { Db } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { logger } from "../lib/logger.js";
import { resolveEffectiveRoles } from "./delegation.js";
import { canRead, type DocumentRow } from "./document.js";
import {
  appOrigin,
  buildDocumentUrl,
  createNotification,
  sendNotification,
  type InAppNotificationType,
  type NotificationContext,
} from "./notifications.js";

export type DigestKind =
  | "binder_filed" | "binder_removed" | "binder_moved"
  | "stage_forward" | "stage_sendback" | "task_reassigned";

export interface DigestEntry {
  kind: DigestKind;
  document_id: number;
  document_number: string;
  title: string;
  /** What happened, as the notifier worded it for these recipients (binder path, stage name). */
  detail: string | null;
  /** In-app link for the detail (e.g. the binder) when the recipients may open it. */
  link_url: string | null;
  recipient_ids: number[];
}

/** Documents listed individually in the digest email before "and N more". */
export const DIGEST_LIST_CAP = 20;
/** Document numbers named in the (one-line) in-app notification. */
const IN_APP_LIST_CAP = 5;

export class NotificationDigest {
  readonly entries: DigestEntry[] = [];
  private unsaved: DigestEntry[] = [];

  add(entry: DigestEntry): void {
    const recipients = Array.from(new Set(entry.recipient_ids.filter((id) => Number.isInteger(id) && id > 0)));
    if (recipients.length === 0) return;
    const e = { ...entry, recipient_ids: recipients };
    this.entries.push(e);
    this.unsaved.push(e);
  }

  /** Entries added since the last call — what the job runner still has to persist. */
  takeUnsaved(): DigestEntry[] {
    const out = this.unsaved;
    this.unsaved = [];
    return out;
  }
}

const store = new AsyncLocalStorage<NotificationDigest>();

/** Run `fn` with per-document notifications collected into `digest` instead of sent. */
export function collectNotificationDigest<T>(digest: NotificationDigest, fn: () => Promise<T>): Promise<T> {
  return store.run(digest, fn);
}

/** The digest collecting for the current bulk action, if any. */
export function activeNotificationDigest(): NotificationDigest | undefined {
  return store.getStore();
}

const KIND_CATEGORY: Record<DigestKind, InAppNotificationType> = {
  binder_filed: "binders",
  binder_removed: "binders",
  binder_moved: "binders",
  stage_forward: "workflow",
  stage_sendback: "workflow",
  task_reassigned: "workflow",
};

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

/** One sentence per kind: "3 of your documents were filed into 'Launch'". */
function describeKind(kind: DigestKind, items: DigestEntry[]): string {
  const n = items.length;
  const details = new Set(items.map((i) => i.detail ?? ""));
  const one = details.size === 1 ? items[0]!.detail : null;
  const docs = `${n} ${plural(n, "document", "documents")}`;
  const yours = `${n} of your documents`;
  const was = plural(n, "was", "were");
  switch (kind) {
    case "binder_filed": return `${yours} ${was} filed into ${one ? `'${one}'` : "binders"}`;
    case "binder_removed": return `${yours} ${was} removed from ${one ? `'${one}'` : "binders"}`;
    case "binder_moved": return `${yours} ${was} moved between binders${one ? ` (${one})` : ""}`;
    case "stage_forward": return `${docs} moved to ${one ? `'${one}'` : "a new stage"} and ${plural(n, "is", "are")} waiting on your review`;
    case "stage_sendback": return `${docs} ${was} sent back to ${one ? `'${one}'` : "an earlier stage"} for revision`;
    case "task_reassigned": return `${n} review ${plural(n, "task was", "tasks were")} reassigned${one ? ` at '${one}'` : ""}`;
  }
}

async function loadDocuments(tdb: TenantDb, ids: number[]): Promise<Map<number, DocumentRow>> {
  const out = new Map<number, DocumentRow>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const rows = await tdb.all<DocumentRow>(
      `SELECT * FROM documents WHERE id IN (${chunk.map(() => "?").join(",")})`, chunk,
    );
    for (const r of rows) out.set(Number(r.id), r);
  }
  return out;
}

/**
 * Send every recipient in `entries` one in-app notification and one email.
 * Best-effort, like every notifier: failures are logged, never thrown.
 * Returns the number of recipients who were sent a digest.
 */
export async function sendNotificationDigest(
  rawDb: Db,
  tenantId: number,
  entries: DigestEntry[],
  opts: { actorId: number | null; actionLabel: string },
): Promise<number> {
  if (entries.length === 0) return 0;
  try {
    const tdb = getTenantDb(rawDb, tenantId);
    // Last entry wins for a (kind, document, recipient) repeated in one job.
    const byRecipient = new Map<number, Map<string, DigestEntry>>();
    for (const e of entries) {
      for (const r of e.recipient_ids) {
        if (r === opts.actorId) continue;
        let m = byRecipient.get(r);
        if (!m) byRecipient.set(r, (m = new Map()));
        m.set(`${e.kind}:${e.document_id}`, e);
      }
    }
    if (byRecipient.size === 0) return 0;

    const docs = await loadDocuments(tdb, Array.from(new Set(entries.map((e) => e.document_id))));
    const actor = opts.actorId
      ? await tdb.get<{ name: string }>(
        "SELECT COALESCE(NULLIF(TRIM(display_name), ''), name) AS name FROM users WHERE id = ?", [opts.actorId])
      : undefined;
    const actorName = actor?.name ?? "A colleague";

    let sent = 0;
    for (const [recipientId, itemsByKey] of byRecipient) {
      try {
        const { effectiveRoleIds } = await resolveEffectiveRoles(tdb, recipientId);
        const visible: DigestEntry[] = [];
        for (const e of itemsByKey.values()) {
          const doc = docs.get(e.document_id);
          if (doc && (await canRead(tdb, effectiveRoleIds, doc, recipientId))) visible.push(e);
        }
        if (visible.length === 0) continue;
        await sendOneDigest(tdb, tenantId, recipientId, visible, { actorName, actionLabel: opts.actionLabel });
        sent += 1;
      } catch (e) {
        logger.error({ err: (e as Error).message, recipientId, tenantId }, "notification digest failed for a recipient");
      }
    }
    return sent;
  } catch (e) {
    logger.error({ err: (e as Error).message, tenantId }, "notification digest failed");
    return 0;
  }
}

async function sendOneDigest(
  tdb: TenantDb,
  tenantId: number,
  recipientId: number,
  items: DigestEntry[],
  opts: { actorName: string; actionLabel: string },
): Promise<void> {
  const kinds = new Map<DigestKind, DigestEntry[]>();
  for (const i of items) {
    const list = kinds.get(i.kind) ?? [];
    list.push(i);
    kinds.set(i.kind, list);
  }
  const summary = Array.from(kinds, ([k, list]) => describeKind(k, list)).join("; ");
  const documentIds = Array.from(new Set(items.map((i) => i.document_id)));
  const singleDocId = documentIds.length === 1 ? documentIds[0]! : null;
  const links = new Set(items.map((i) => i.link_url));
  const commonLink = links.size === 1 ? items[0]!.link_url : null;
  const isWorkflow = items.every((i) => KIND_CATEGORY[i.kind] === "workflow");
  const linkUrl = commonLink ?? (singleDocId ? `/app/documents/${singleDocId}` : isWorkflow ? "/app/tasks" : "/app/documents");

  // In-app: one row. A bulk action is a single kind of change, so in
  // practice there is one category; if a mix ever occurs each category is
  // its own row so the per-category opt-out still means what it says.
  const byCategory = new Map<InAppNotificationType, DigestEntry[]>();
  for (const i of items) {
    const c = KIND_CATEGORY[i.kind];
    byCategory.set(c, [...(byCategory.get(c) ?? []), i]);
  }
  for (const [category, list] of byCategory) {
    const numbers = Array.from(new Set(list.map((i) => i.document_number)));
    const named = numbers.slice(0, IN_APP_LIST_CAP).join(", ");
    const more = numbers.length - Math.min(numbers.length, IN_APP_LIST_CAP);
    const sentences = Array.from(new Set(list.map((i) => i.kind)))
      .map((k) => describeKind(k, list.filter((i) => i.kind === k))).join("; ");
    const message = `${opts.actionLabel} by ${opts.actorName}: ${sentences} — ${named}${more > 0 ? ` and ${more} more` : ""}.`;
    await createNotification(tdb, recipientId, category, message, singleDocId, linkUrl);
  }

  const listed = items.slice(0, DIGEST_LIST_CAP).map((i) => ({
    document_id: i.document_id,
    document_number: i.document_number,
    title: i.title,
    detail: i.detail,
    url: buildDocumentUrl(i.document_id),
  }));
  await sendNotification({
    tenant_id: tenantId,
    event_type: "bulk_documents_digest",
    document_id: singleDocId,
    recipient_user_ids: [recipientId],
    context: {
      bulk_action: opts.actionLabel,
      actor_name: opts.actorName,
      digest_count: items.length,
      digest_summary: summary,
      digest_items: listed,
      digest_more: Math.max(0, items.length - listed.length),
      digest_list: listed.map((i) => `${i.document_number} — ${i.title}`).join("; ")
        + (items.length > listed.length ? `; and ${items.length - listed.length} more` : ""),
      digest_url: `${appOrigin()}${linkUrl}`,
    } as NotificationContext,
  });
}
