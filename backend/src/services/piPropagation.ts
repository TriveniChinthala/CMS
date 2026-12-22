/**
 * Parent-child document notifications on PI update — Roadmap #22.
 *
 * A promotional document declares which Prescribing Information document it
 * relies on (documents.pi_document_id, migration 068). When that PI genuinely
 * changes, every document relying on it is flagged for re-review and its owner
 * is told. "Genuinely changes" means one of exactly two things, which are the
 * two places a PI actually moves in this codebase:
 *
 *   1. A NEW PI VERSION supersedes an existing one — a new pi_documents row
 *      whose supersedes_pi_id points at the old one
 *      (routes/admin/reference/pi-documents.ts POST /).
 *   2. AN EXISTING PI IS EDITED IN PLACE — version, effective date, status, or
 *      any of its sections (that route's PUT /:id).
 *
 * In the supersede case the documents to flag are the ones still pointing at
 * the OLD id. That is the whole point: they have not been re-pointed at the new
 * version yet, and somebody has to decide whether they still read correctly
 * against it. Documents already pointing at the new row are flagged too, since
 * the row they point at is the thing that just came into existence.
 *
 * ---------------------------------------------------------------------------
 * Why this is NOT `rereview_due`
 * ---------------------------------------------------------------------------
 * `rereview_due` already exists as an EventType and already means something
 * specific: services/expiry.ts fires it when a document reaches its SCHEDULED
 * re-review date. That is a calendar event. Nothing about the document or its
 * source material changed; the clock ran out.
 *
 * A PI-content change is the opposite kind of event. It is unscheduled, it is
 * caused by something outside the document, and — the part that matters — the
 * reviewer's job is different. "Your annual re-review is due" means confirm
 * this is still accurate. "The label you wrote this against has been replaced
 * by version 4.0" means go and diff it against the new label. A reviewer who
 * cannot tell which of those they have been handed will do the wrong one.
 *
 * Conflating them would also make the two indistinguishable downstream: webhook
 * subscribers, push copy, email templates and the tenant-admin template
 * override screen are all keyed by EventType, so a single key means an external
 * pharmacovigilance system cannot subscribe to label-change cascades without
 * also receiving every calendar re-review in the tenant.
 *
 * The codebase already contains the precedent for splitting rather than
 * conflating: `claim_withdrawn_cascade` is its own EventType even though it,
 * too, ends in "this document needs re-review". It exists separately because
 * the recipient needs to know a CLAIM was withdrawn. Same argument, same
 * answer, so `pi_updated_rereview` is a new EventType following the exact
 * existing pattern — union member, emailTemplates.ts entry, pushNotifications.ts
 * copy — which gets webhook and push fan-out for free through
 * services/notifications.ts `sendNotification`. No second dispatch path.
 *
 * ---------------------------------------------------------------------------
 * The flag
 * ---------------------------------------------------------------------------
 * Sets the EXISTING documents.needs_re_review + re_review_reason pair (the same
 * one the claim-withdrawal cascade, the approval-code registry and the pack-shot
 * service all set, and which the document detail page already renders a banner
 * from), plus the new needs_pi_rereview_since timestamp that records when and
 * says it was the PI. See migration 068 for why both rather than either.
 */

import type { Db } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import {
  sendNotification,
  buildDocumentUrl,
  dedupeRecipientIds,
  usersInRole,
} from "./notifications.js";
import { piBrandMismatch } from "./isiPiLinkage.js";

/** Which of the two triggers fired. Shapes the reason text and the email copy. */
export type PiChangeTrigger = "superseded" | "edited";

export interface PiChangeInput {
  /** The PI that changed. In the supersede case, the NEW row's id. */
  piDocumentId: number;
  /** For "superseded": the id being replaced. Documents still on it are flagged. */
  supersededPiId?: number | null;
  trigger: PiChangeTrigger;
  /** Who made the change, for the notification copy. */
  actorUserId: number | null;
}

export interface FlaggedDocument {
  id: number;
  document_number: string;
  title: string;
  created_by: number | null;
  /** Which PI id this document was pointing at when it was flagged. */
  pi_document_id: number;
}

export interface PiPropagationResult {
  flagged: FlaggedDocument[];
  /** Distinct users notified across all flagged documents. */
  notifiedUserIds: number[];
}

/**
 * Human-readable text for documents.re_review_reason.
 *
 * Deliberately plain and factual. It is shown verbatim in a banner on the
 * document detail page, and it is indexed into the document search vector
 * (services/documentSearch.ts concatenates re_review_reason), so it should read
 * as a sentence rather than a code.
 */
function reasonText(input: PiChangeInput, piLabel: string): string {
  return input.trigger === "superseded"
    ? `The Prescribing Information this document relies on has been superseded by ${piLabel}. Re-review the content against the new label.`
    : `The Prescribing Information this document relies on (${piLabel}) has been updated. Re-review the content against the revised label.`;
}

/**
 * Find every document affected by a PI change, flag it, and notify.
 *
 * Returns what it flagged so the caller can log or surface it. A PI with no
 * referencing documents flags nothing and sends nothing — the early return is
 * load-bearing, not an optimisation: firing a notification with an empty
 * recipient list would still dispatch a webhook to every subscriber, telling
 * external systems that material needs re-review when none does.
 */
export async function propagatePiChange(
  rawDb: Db,
  tenantId: number,
  input: PiChangeInput,
): Promise<PiPropagationResult> {
  const tdb: TenantDb = getTenantDb(rawDb, tenantId);

  // The set of PI ids whose dependents are affected. For an in-place edit that
  // is just the edited row. For a supersede it is the new row AND the row it
  // replaces, because the documents that most need attention are precisely the
  // ones still pointing at the old version.
  const affectedPiIds = [input.piDocumentId];
  if (input.trigger === "superseded"
      && input.supersededPiId != null
      && input.supersededPiId !== input.piDocumentId) {
    affectedPiIds.push(input.supersededPiId);
  }

  const placeholders = affectedPiIds.map(() => "?").join(",");
  const docs = await tdb.all<FlaggedDocument>(
    `SELECT d.id, d.document_number, d.title, d.created_by, d.pi_document_id
       FROM documents d
      WHERE d.pi_document_id IN (${placeholders})
      ORDER BY d.id`,
    affectedPiIds,
  );
  if (docs.length === 0) return { flagged: [], notifiedUserIds: [] };

  // A label for the PI in the reason text and the email. Best-effort: a PI row
  // that has vanished between the write and this call should not abort the
  // cascade, which is the part that protects compliance.
  const pi = await tdb.get<{ version: string; country_code: string | null; brand_id: number | null }>(
    "SELECT version, country_code, brand_id FROM pi_documents WHERE id = ?",
    [input.piDocumentId],
  );
  const brand = pi?.brand_id != null
    ? await tdb.get<{ name: string }>("SELECT name FROM brands WHERE id = ?", [pi.brand_id])
    : null;
  const piLabel = [brand?.name, pi?.version ? `v${pi.version}` : null, pi?.country_code]
    .filter(Boolean)
    .join(" ") || `PI #${input.piDocumentId}`;

  const reason = reasonText(input, piLabel);
  const now = new Date().toISOString();

  const docPlaceholders = docs.map(() => "?").join(",");
  await tdb.run(
    `UPDATE documents
        SET needs_re_review = 1,
            re_review_reason = ?,
            needs_pi_rereview_since = ?
      WHERE id IN (${docPlaceholders})`,
    [reason, now, ...docs.map((d) => d.id)],
  );

  // ---------------------------------------------------------------------------
  // Recipients.
  //
  // The document's creator (the Initiator), matching the claim-withdrawal
  // cascade, PLUS every Medical Reviewer in the tenant. The second half is the
  // difference between the two cascades and is deliberate: a withdrawn claim is
  // a content problem the author can usually fix, while a label change is a
  // medical/regulatory judgement about whether material is still on-label. The
  // author is told because it is their document; medical is told because they
  // are the ones who have to make that call.
  //
  // The actor is NOT excluded. In a regulated system the person who edited the
  // PI receiving confirmation of exactly which materials it cascaded to is a
  // feature, not noise.
  // ---------------------------------------------------------------------------
  // usersInRole takes a role ID, so the slug is resolved first. A tenant whose
  // role set does not include this slug simply gets the creator-only fan-out
  // rather than an error — role slugs are tenant-configurable.
  const medicalRole = await tdb.get<{ id: number }>(
    "SELECT id FROM roles WHERE slug = ?", ["medical-reviewer"],
  );
  const medicalReviewers = (await usersInRole(tdb, medicalRole?.id ?? null)).map((u) => u.id);

  const actor = input.actorUserId != null
    ? await tdb.get<{ name: string | null; email: string }>(
        "SELECT name, email FROM users WHERE id = ?", [input.actorUserId],
      )
    : null;
  const actorName = actor?.name ?? actor?.email ?? "An administrator";

  const notified = new Set<number>();
  for (const doc of docs) {
    const recipients = dedupeRecipientIds([
      ...(doc.created_by != null ? [doc.created_by] : []),
      ...medicalReviewers,
    ]);
    if (recipients.length === 0) continue;
    for (const r of recipients) notified.add(r);

    // Fire-and-forget, matching every other cascade in this codebase: a mail
    // transport outage must not roll back the flag, which is the durable part.
    await sendNotification({
      tenant_id: tenantId,
      event_type: "pi_updated_rereview",
      document_id: doc.id,
      recipient_user_ids: recipients,
      context: {
        document_number: doc.document_number,
        document_title: doc.title,
        actor_name: actorName,
        pi_version: pi?.version ?? undefined,
        pi_label: piLabel,
        pi_change_type: input.trigger,
        reason,
        document_url: buildDocumentUrl(doc.id),
      },
    }).catch(() => { /* best effort — the flag is the durable record */ });
  }

  return { flagged: docs, notifiedUserIds: [...notified] };
}

/**
 * Point a document at the PI it relies on (or clear the link with null).
 *
 * Validates that the PI belongs to this tenant — the tenantDb wrapper injects
 * the predicate, so a PI from another tenant reads as absent and is refused
 * rather than silently linked.
 */
export class PiLinkError extends Error {
  constructor(public readonly code: "document_not_found" | "pi_not_found" | "pi_brand_mismatch") {
    super(code);
    this.name = "PiLinkError";
  }
}

export async function setDocumentPiLink(
  tdb: TenantDb,
  documentId: number,
  piDocumentId: number | null,
): Promise<void> {
  const doc = await tdb.get<{ id: number; brand_id: number | null }>(
    "SELECT id, brand_id FROM documents WHERE id = ?", [documentId],
  );
  if (!doc) throw new PiLinkError("document_not_found");

  // Clearing (null) is always allowed, so a wrong link stored earlier can be removed.
  if (piDocumentId != null) {
    const pi = await tdb.get<{ id: number; brand_id: number | null }>(
      "SELECT id, brand_id FROM pi_documents WHERE id = ?", [piDocumentId],
    );
    if (!pi) throw new PiLinkError("pi_not_found");
    if (piBrandMismatch(doc.brand_id, pi.brand_id)) throw new PiLinkError("pi_brand_mismatch");
  }

  // Re-pointing at a different PI resolves any outstanding PI-driven re-review:
  // the reviewer has answered the question this cascade asked. The flag is only
  // cleared when it was set BY a PI change (needs_pi_rereview_since IS NOT
  // NULL), so a claim-withdrawal or pack-shot re-review flag on the same
  // document survives untouched.
  await tdb.run(
    `UPDATE documents
        SET pi_document_id = ?,
            needs_re_review = CASE WHEN needs_pi_rereview_since IS NOT NULL THEN 0 ELSE needs_re_review END,
            re_review_reason = CASE WHEN needs_pi_rereview_since IS NOT NULL THEN NULL ELSE re_review_reason END,
            needs_pi_rereview_since = NULL
      WHERE id = ?`,
    [piDocumentId, documentId],
  );
}
