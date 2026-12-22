/**
 * Binder membership notifications — tell a document's owner when SOMEONE ELSE
 * files, unfiles or moves their document by hand.
 *
 * WHO. The owner is documents.created_by (this schema has no separate owner
 * column). Nobody is notified about their own action.
 *
 * WHEN. Only the manual membership paths call this: the binder routes
 * (single add, multi add, move, remove), the bulk "add to binder" job, filling
 * a planned slot and assembling a compliance package. Auto-filing never does:
 * services/binderAutoFiling.ts writes its own origin = 'auto' rows directly
 * and never goes through addDocumentToBinder / removeDocumentFromBinder /
 * moveDocumentBetweenBinders or through this module; its outcome is reported
 * to the person who ran it by the bulk-job completion notification, unchanged.
 *
 * HOW. The same two calls every other "something happened to your document"
 * notification in this codebase makes: createNotification (the in-app bell,
 * category "binders", deep-linked to the binder) and sendNotification (email,
 * webhooks and push through the one dispatch point).
 *
 * BULK. Inside a bulk action (the bulk job runner, the binder screen's
 * multi-document add) the same owner and the same wording are worked out, but
 * the in-app row and the email are folded into one digest per owner per
 * action (services/notificationDigest.ts, tracker M7). Webhooks still fire per
 * document.
 *
 * Best-effort: a notification failure is logged and never fails the filing.
 */

import type { Db } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { logger } from "../lib/logger.js";
import { ancestorChain, binderHiddenFrom, resolveBinderAccess } from "./documentBinder.js";
import {
  appOrigin,
  buildDocumentUrl,
  createNotification,
  dispatchNotificationWebhook,
  sendNotification,
  type EventType,
} from "./notifications.js";
import { activeNotificationDigest } from "./notificationDigest.js";

export type BinderMembershipChange = "filed" | "removed" | "moved";

const EVENT: Record<BinderMembershipChange, EventType> = {
  filed: "binder_document_filed",
  removed: "binder_document_removed",
  moved: "binder_document_moved",
};

/** "Launch › Print › Leaflets" — a section's name alone is often ambiguous. */
export async function binderPathLabel(tdb: TenantDb, binderId: number): Promise<string | null> {
  const chain = await ancestorChain(tdb, binderId);
  if (chain.length === 0) return null;
  const rows = await tdb.all<{ id: number; name: string }>(
    `SELECT id, name FROM document_binders WHERE id IN (${chain.map(() => "?").join(",")})`,
    chain,
  );
  const byId = new Map(rows.map((r) => [Number(r.id), r.name]));
  const names = [...chain].reverse().map((id) => byId.get(id)).filter((n): n is string => !!n);
  return names.length > 0 ? names.join(" › ") : null;
}

export async function notifyBinderMembershipChange(
  rawDb: Db,
  tenantId: number,
  entry: {
    change: BinderMembershipChange;
    documentId: number;
    /** The person who acted. Null (a system actor) never notifies anyone. */
    actorId: number | null;
    /** The binder filed into / removed from / moved TO. */
    binderId: number;
    /** Move only: the binder the document left. */
    fromBinderId?: number;
  },
): Promise<void> {
  try {
    if (!entry.actorId) return;
    const tdb = getTenantDb(rawDb, tenantId);
    const doc = await tdb.get<{ id: number; document_number: string; title: string; created_by: number | null }>(
      "SELECT id, document_number, title, created_by FROM documents WHERE id = ?",
      [entry.documentId],
    );
    if (!doc || !doc.created_by) return;
    const ownerId = Number(doc.created_by);
    if (ownerId === entry.actorId) return; // no self-notification

    // The owner is told WHAT happened to their document, but a binder they may
    // not see themselves (division-only / private, migration 112) is not named
    // or linked — the notification must not disclose it.
    const ownerAccess = await resolveBinderAccess(tdb, ownerId);
    const label = async (id: number): Promise<{ name: string; visible: boolean }> => {
      if (await binderHiddenFrom(tdb, ownerAccess, id)) return { name: "a binder you do not have access to", visible: false };
      return { name: (await binderPathLabel(tdb, id)) ?? "a binder", visible: true };
    };
    const target = await label(entry.binderId);
    const binderName = target.name;
    const fromName = entry.fromBinderId === undefined ? null : (await label(entry.fromBinderId)).name;
    const actor = await tdb.get<{ name: string }>(
      "SELECT COALESCE(NULLIF(TRIM(display_name), ''), name) AS name FROM users WHERE id = ?",
      [entry.actorId],
    );
    const actorName = actor?.name ?? "A colleague";
    const title = doc.title || doc.document_number;
    const linkUrl = target.visible ? `/app/binders/${entry.binderId}` : null;

    const message = entry.change === "filed"
      ? `Document filed into binder: your document '${title}' was filed into '${binderName}' by ${actorName}.`
      : entry.change === "removed"
        ? `Document removed from binder: your document '${title}' was removed from '${binderName}' by ${actorName}.`
        : `Document moved between binders: your document '${title}' was moved from '${fromName}' to '${binderName}' by ${actorName}.`;

    const event = {
      tenant_id: tenantId,
      event_type: EVENT[entry.change],
      document_id: doc.id,
      context: {
        document_number: doc.document_number,
        document_title: doc.title,
        document_url: buildDocumentUrl(doc.id),
        actor_name: actorName,
        binder_name: binderName,
        ...(fromName !== null ? { from_binder_name: fromName } : {}),
        ...(linkUrl ? { binder_url: `${appOrigin()}${linkUrl}` } : {}),
      },
    };

    const digest = activeNotificationDigest();
    if (digest) {
      digest.add({
        kind: entry.change === "filed" ? "binder_filed" : entry.change === "removed" ? "binder_removed" : "binder_moved",
        document_id: doc.id,
        document_number: doc.document_number,
        title,
        detail: entry.change === "moved" ? `${fromName} → ${binderName}` : binderName,
        link_url: linkUrl,
        recipient_ids: [ownerId],
      });
      dispatchNotificationWebhook(event);
      return;
    }

    await createNotification(tdb, ownerId, "binders", message, doc.id, linkUrl);
    await sendNotification({ ...event, recipient_user_ids: [ownerId] });
  } catch (e) {
    logger.error(
      { err: (e as Error).message, documentId: entry.documentId, binderId: entry.binderId, change: entry.change },
      "binder membership notification failed",
    );
  }
}
