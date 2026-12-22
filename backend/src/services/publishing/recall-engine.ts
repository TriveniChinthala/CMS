/**
 * Content recall — withdrawing material that is already in market.
 *
 * ---------------------------------------------------------------------------
 * THIS IS NOT AN EXPIRY, AND IT IS NOT A DELETE
 * ---------------------------------------------------------------------------
 * An expiry is a calendar event everyone saw coming and which the expiry sweep
 * handles on its own. A recall is an unplanned instruction to STOP USING
 * something now, usually because of a safety or claims problem, and it has to
 * reach every person who received the material — not just the owner. That is
 * why it has its own EventType, its own urgency vocabulary and its own audit
 * action.
 *
 * Nothing is deleted. Every publication_records row survives with
 * status='recalled' plus the reason, who did it and when. "What was in market
 * on the 14th" must stay answerable AFTER a recall — more so, in fact, because
 * that is exactly the question a regulator asks about recalled material.
 *
 * ---------------------------------------------------------------------------
 * WHAT A CHANNEL RECALL ACTUALLY DOES, HONESTLY
 * ---------------------------------------------------------------------------
 * This deployment has no live integration with Instagram, a CRM content
 * library, an LMS or a print house. So for every channel this records, in
 * distribution_tracking.metadata, the ACTION THAT IS REQUIRED — "remove the
 * post", "issue a destruction notice to the print run" — and marks whether the
 * system performed it or a person must.
 *
 * That distinction is the whole point. A recall screen that says "unpublished
 * from 6 channels" when it has only written six database rows is worse than
 * useless: it tells a compliance officer the material is out of market when it
 * is still on a website. Every action carries `performed_by: "system"` or
 * `"manual_action_required"`, and the API returns them so the UI can show a
 * checklist rather than a success message.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS DOES NOT FORCE A STAGE TRANSITION
 * ---------------------------------------------------------------------------
 * The spec for this feature asks for a transition to a Withdrawn stage "if the
 * lifecycle has one". It is not done, and the reason is not effort.
 *
 * Every stage change in this system goes through performTransitionTx, which
 * captures an e-signature when the stage requires one, appends to the
 * document_transitions HASH CHAIN, and enforces canTransition. Writing
 * `documents.current_stage_id = <withdrawn>` directly would bypass all three
 * and put an unsigned, unchained state change into a 21 CFR Part 11 workflow —
 * which is precisely the kind of record this system exists to make impossible.
 *
 * And routing a recall through performTransitionTx properly is not possible in
 * general: it needs a real `transitions` row from the CURRENT stage to the
 * withdrawn one, which most lifecycles do not have from an approval stage, and
 * the recalling user may not hold the role that transition requires.
 *
 * So instead: the document is flagged with the EXISTING needs_re_review /
 * re_review_reason pair — the same flag the claim-withdrawal cascade, the
 * approval-code registry and the pack-shot service all set, which the document
 * detail page already renders a banner from — and the result reports whether a
 * withdrawn stage EXISTS, so the UI can tell the recaller to take that
 * transition deliberately, with their signature on it.
 */

import type { Db } from "../../db/pg/index.js";
import type { TenantDb } from "../../db/pg/tenantDb.js";
import { logger } from "../../lib/logger.js";
import { writeAudit } from "../audit.js";
import { buildDocumentUrl, sendNotification } from "../notifications.js";

export const RECALL_URGENCIES = ["immediate", "end_of_day", "end_of_week"] as const;
export type RecallUrgency = (typeof RECALL_URGENCIES)[number];

/** A reason short enough to be useless is worse than none — it looks answered. */
export const MIN_RECALL_REASON = 20;

export type RecallErrorCode =
  | "document_not_found"
  | "reason_too_short"
  | "invalid_urgency"
  | "nothing_to_recall"
  | "replacement_not_found"
  | "replacement_is_self";

export class RecallError extends Error {
  constructor(
    public readonly code: RecallErrorCode,
    message?: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message ?? code);
    this.name = "RecallError";
  }
}

export interface ChannelAction {
  channel_code: string;
  channel_name: string;
  channel_type: string;
  action: string;
  /** "system" when this code did it; "manual_action_required" when a person must. */
  performed_by: "system" | "manual_action_required";
}

export interface RecallResult {
  publications_recalled: number;
  recipients_notified: number;
  channels_affected: string[];
  actions_taken: ChannelAction[];
  translations_flagged: number;
  stakeholders_notified: number;
  /**
   * The Withdrawn stage, when the lifecycle has one. NOT transitioned to — see
   * the module header. The UI turns this into "now take the Withdraw
   * transition", with the recaller's signature on it.
   */
  withdrawn_stage: { id: number; name: string } | null;
}

/**
 * What a recall means on each kind of channel.
 *
 * Every entry is written as an INSTRUCTION, not as a description of something
 * this code did, because for all of them a person has to do it. The one thing
 * the system genuinely performs is marking the publication recalled, which is
 * what stops it appearing as live anywhere this application renders it.
 */
const CHANNEL_RECALL_ACTIONS: Record<string, string> = {
  clm: "Push the withdrawal to the field-force tablets and delete the package from every device's local library. Reps offline at the time must be chased.",
  email: "Stop any further sends. Email already delivered CANNOT be retracted — send the recall notice to every recipient (this system has done so) and log the exposure.",
  website: "Remove the page or asset from the brand site and purge it from the CDN cache. Check for a cached copy in search results.",
  social: "Delete the post from the platform. Screenshot it first for the recall file, and check for shares and reposts.",
  print: "Issue a destruction notice for undistributed stock and a stop-use notice for material already with the field. Record the quantities.",
  portal: "Remove the item from the brand portal so no further downloads are possible, and review the download log for who already has it.",
  lms: "Withdraw the course from the LMS and void completions recorded against the recalled version.",
  crm: "Remove the content from the CRM library so reps can no longer present or send it.",
  messaging: "Stop further sends. Messages already delivered cannot be retracted; the recall notice is the remedy.",
  file_share: "Delete the file from the shared folder and check the version history for retained copies.",
};

function actionFor(channelType: string): string {
  return CHANNEL_RECALL_ACTIONS[channelType]
    ?? "Withdraw the material from this channel and confirm no copies remain available.";
}

interface RecalledPublication {
  id: number;
  channel_id: number;
  channel_code: string;
  channel_name: string;
  channel_type: string;
  approval_code: string;
}

export interface RecallInput {
  reason: string;
  urgency: string;
  replacementDocumentId?: number | null;
  /** Test seam. */
  now?: Date;
}

export async function recallContent(
  db: Db,
  tdb: TenantDb,
  tenantId: number,
  documentId: number,
  userId: number,
  input: RecallInput,
): Promise<RecallResult> {
  const now = input.now ?? new Date();

  const reason = input.reason?.trim() ?? "";
  if (reason.length < MIN_RECALL_REASON) {
    throw new RecallError(
      "reason_too_short",
      `A recall reason of at least ${MIN_RECALL_REASON} characters is required. `
      + "It is read by everyone who received the material and it goes into the audit trail.",
    );
  }
  if (!(RECALL_URGENCIES as readonly string[]).includes(input.urgency)) {
    throw new RecallError(
      "invalid_urgency",
      `urgency must be one of: ${RECALL_URGENCIES.join(", ")}.`,
    );
  }
  const urgency = input.urgency as RecallUrgency;

  const doc = await tdb.get<{
    id: number; document_number: string; title: string; created_by: number;
  }>(
    "SELECT id, document_number, title, created_by FROM documents WHERE id = ?",
    [documentId],
  );
  if (!doc) throw new RecallError("document_not_found");

  let replacement: { id: number; document_number: string } | null = null;
  if (input.replacementDocumentId != null) {
    if (input.replacementDocumentId === documentId) {
      throw new RecallError("replacement_is_self", "A document cannot replace itself.");
    }
    const r = await tdb.get<{ id: number; document_number: string }>(
      "SELECT id, document_number FROM documents WHERE id = ?",
      [input.replacementDocumentId],
    );
    if (!r) throw new RecallError("replacement_not_found");
    replacement = r;
  }

  // --- 1. Which publications are actually in market -------------------------
  // 'active' AND 'scheduled': a scheduled publication has not gone out yet, but
  // leaving it scheduled would mean the recalled material publishes itself
  // three days from now. That is the single worst thing this function could
  // fail to do.
  const publications = await tdb.all<RecalledPublication>(
    `SELECT p.id, p.channel_id, p.approval_code,
            c.channel_code, c.channel_name, c.channel_type
       FROM publication_records p
       JOIN publishing_channels c ON c.id = p.channel_id
      WHERE p.document_id = ? AND p.status IN ('active', 'scheduled')`,
    [documentId],
  );
  if (publications.length === 0) {
    throw new RecallError(
      "nothing_to_recall",
      "This document has no active or scheduled publications to recall.",
    );
  }

  // --- 2. Mark them recalled ------------------------------------------------
  await tdb.run(
    `UPDATE publication_records
        SET status = 'recalled', recall_reason = ?, recalled_at = CAST(? AS timestamptz),
            recalled_by = ?, updated_at = NOW()
      WHERE document_id = ? AND status IN ('active', 'scheduled')`,
    [reason, now.toISOString(), userId, documentId],
  );

  // --- 3. Per-channel actions, recorded honestly ----------------------------
  const actions: ChannelAction[] = [];
  const channelsAffected = new Set<string>();
  for (const p of publications) {
    const action = actionFor(p.channel_type);
    channelsAffected.add(p.channel_name);
    actions.push({
      channel_code: p.channel_code,
      channel_name: p.channel_name,
      channel_type: p.channel_type,
      action,
      // Nothing here has a live integration to call. Saying "done" would tell a
      // compliance officer the material is out of market when it is still on a
      // website — see the module header.
      performed_by: "manual_action_required",
    });
    await tdb.run(
      `INSERT INTO distribution_tracking
         (publication_id, channel, action, action_at, metadata)
       VALUES (?, ?, 'recalled', CAST(? AS timestamptz), ?)`,
      [
        p.id, p.channel_code, now.toISOString(),
        JSON.stringify({
          reason, urgency, recalled_by: userId,
          channel_action: action,
          performed_by: "manual_action_required",
          replacement_document_id: replacement?.id ?? null,
        }),
      ],
    );
  }

  // --- 4. Tell the people who received it -----------------------------------
  const recipients = await tdb.all<{ recipient_id: number | null }>(
    `SELECT DISTINCT recipient_id
       FROM publication_recipients
      WHERE publication_id IN (
        SELECT id FROM publication_records WHERE document_id = ?
      ) AND recipient_id IS NOT NULL`,
    [documentId],
  );
  const recipientUserIds = recipients
    .map((r) => r.recipient_id)
    .filter((n): n is number => typeof n === "number");

  // --- 5. The document flag -------------------------------------------------
  // The EXISTING needs_re_review / re_review_reason pair, not a fourth parallel
  // "needs attention" column — the document detail page already renders a
  // banner from it and the claim-withdrawal cascade, the approval-code registry
  // and the pack-shot service all set the same two fields.
  await tdb.run(
    `UPDATE documents
        SET needs_re_review = 1,
            re_review_reason = ?
      WHERE id = ?`,
    [`Recalled from distribution (${urgency}): ${reason}`, documentId],
  );

  const withdrawnStage = await withdrawnStageFor(tdb, documentId);

  // --- 6. Stakeholders ------------------------------------------------------
  const stakeholders = await recallStakeholders(tdb, documentId, doc.created_by, userId);

  // --- 7. Downstream translations ------------------------------------------
  // A translation of recalled material is recalled material in another
  // language. Flagging it with the existing requires_update / update_reason
  // pair is what makes it visible on the translation worklist.
  const flagged = await tdb.run(
    `UPDATE document_translations
        SET requires_update = true,
            update_reason = ?,
            updated_at = now()
      WHERE source_document_id = ?`,
    [`Source document recalled: ${reason}`, documentId],
  );

  // --- 8. Audit -------------------------------------------------------------
  await writeAudit(db, {
    actorId: userId,
    actorType: "user",
    action: "content_recalled",
    tenantId,
    module: "publishing",
    entityType: "document",
    entityId: documentId,
    entityLabel: `${doc.document_number} — ${doc.title}`,
    targetType: "document",
    targetId: documentId,
    reason,
    source: "ui",
    result: "success",
    after: {
      reason,
      urgency,
      channels_affected: [...channelsAffected],
      recipients_notified: recipientUserIds.length,
      publications_recalled: publications.length,
      replacement_document_id: replacement?.id ?? null,
      actions_taken: actions,
    },
  });

  // --- 9. Notify ------------------------------------------------------------
  // Recipients and stakeholders get the SAME urgent message. A recall is not a
  // status update to be softened for an external audience.
  const allRecipients = [...new Set([...recipientUserIds, ...stakeholders])];
  if (allRecipients.length > 0) {
    void sendNotification({
      tenant_id: tenantId,
      event_type: "content_recalled",
      document_id: documentId,
      recipient_user_ids: allRecipients,
      context: {
        document_number: doc.document_number,
        document_title: doc.title,
        document_url: buildDocumentUrl(documentId),
        approval_code: publications[0]?.approval_code,
        recall_reason: reason,
        recall_urgency: urgency,
        channels_affected: [...channelsAffected].join(", "),
        replacement_document_number: replacement?.document_number,
        replacement_url: replacement ? buildDocumentUrl(replacement.id) : undefined,
      },
    }).catch((e) => logger.error(
      { err: (e as Error).message, documentId }, "recall: notification failed",
    ));
  }

  return {
    publications_recalled: publications.length,
    recipients_notified: recipientUserIds.length,
    channels_affected: [...channelsAffected],
    actions_taken: actions,
    translations_flagged: flagged.changes ?? 0,
    stakeholders_notified: stakeholders.length,
    withdrawn_stage: withdrawnStage,
  };
}

/**
 * Does this document's lifecycle have a stage mapped to the 'withdrawn'
 * document state? Reported, never taken — see the module header.
 */
async function withdrawnStageFor(
  tdb: TenantDb, documentId: number,
): Promise<{ id: number; name: string } | null> {
  const row = await tdb.get<{ id: number; name: string }>(
    `SELECT s.id, s.name
       FROM stages s
       JOIN document_states ds ON ds.id = s.document_state_id
       JOIN documents d ON d.lifecycle_id = s.lifecycle_id
      WHERE d.id = ? AND ds.slug = 'withdrawn'
      ORDER BY s.order_index
      LIMIT 1`,
    [documentId],
  );
  return row ?? null;
}

/**
 * Who has to hear about this beyond the recipients.
 *
 *   * the document owner — it is their material;
 *   * everyone who SIGNED it — they put their name to the approval, and a
 *     recall says that approval is now in question;
 *   * tenant admins and compliance officers — the same pair every other
 *     compliance event in this codebase notifies (see
 *     services/dam/rights-manager.ts);
 *   * the recalling user, so they have the record of what went out.
 */
async function recallStakeholders(
  tdb: TenantDb, documentId: number, ownerId: number, actorId: number,
): Promise<number[]> {
  const ids = new Set<number>([ownerId, actorId]);

  const signers = await tdb.all<{ signer_user_id: number }>(
    "SELECT DISTINCT signer_user_id FROM esignatures WHERE document_id = ?",
    [documentId],
  );
  for (const s of signers) ids.add(s.signer_user_id);

  const admins = await tdb.all<{ user_id: number }>(
    `SELECT ur.user_id
       FROM user_roles ur
       JOIN roles r ON r.id = ur.role_id
      WHERE r.slug IN ('tenant-admin', 'compliance-officer')`,
  );
  for (const a of admins) ids.add(a.user_id);

  return [...ids];
}

// ---------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------

export const RECALL_ROLE_SLUGS = ["tenant-admin", "compliance-officer"] as const;

/**
 * Who may recall.
 *
 * Narrow on purpose, and narrower than who may PUBLISH. Publishing is an
 * ordinary act by the person accountable for the material; recalling declares
 * that something already in market is a problem, sends an urgent instruction to
 * everyone who received it, and is itself a reportable event. That is a
 * compliance decision, not an authoring one — the same two slugs
 * services/dam/rights-manager.ts treats as the compliance audience.
 */
export async function canRecall(tdb: TenantDb, userId: number): Promise<boolean> {
  const row = await tdb.get<{ n: number }>(
    `SELECT COUNT(*) AS n
       FROM user_roles ur
       JOIN roles r ON r.id = ur.role_id
      WHERE ur.user_id = ? AND r.slug = ANY(?)`,
    [userId, [...RECALL_ROLE_SLUGS]],
  );
  return Number(row?.n ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export interface RecallEventRow {
  publication_id: number;
  document_id: number;
  document_number: string;
  document_title: string;
  channel_name: string;
  approval_code: string;
  recall_reason: string | null;
  recalled_at: string | null;
  recalled_by: number | null;
  recalled_by_name: string | null;
  target_countries: unknown;
}

/** Every recall this tenant has performed, newest first. */
export async function listRecalls(
  tdb: TenantDb, limit = 100,
): Promise<RecallEventRow[]> {
  return tdb.all<RecallEventRow>(
    `SELECT p.id AS publication_id, p.document_id, p.approval_code,
            p.recall_reason, p.recalled_at, p.recalled_by, p.target_countries,
            d.document_number, d.title AS document_title,
            c.channel_name,
            u.name AS recalled_by_name
       FROM publication_records p
       JOIN documents d ON d.id = p.document_id
       JOIN publishing_channels c ON c.id = p.channel_id
       LEFT JOIN users u ON u.id = p.recalled_by
      WHERE p.status = 'recalled'
      ORDER BY p.recalled_at DESC NULLS LAST, p.id DESC
      LIMIT ?`,
    [limit],
  );
}
