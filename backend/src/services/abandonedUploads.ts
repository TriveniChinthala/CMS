/**
 * Tracker M12 — documents "Upload multiple" created whose file never arrived.
 *
 * Upload multiple creates each document (POST /api/documents, with
 * `pending_upload: true`) and then attaches its file in a second request. When
 * that second step is cancelled or fails the page discards the document it just
 * created (POST /api/documents/:id/discard); when the browser never comes back
 * (tab closed mid-upload) the hourly sweep below removes it instead.
 *
 * "There is no document delete" still holds for the product. Both paths remove
 * ONLY a document that is provably an unused shell:
 *   - documents.pending_upload is set (migration 123): only Upload multiple sets
 *     it, and attaching a file clears it. A document created without a file on
 *     purpose (the New Document wizard's "create now, attach later") never has
 *     it, so it is never a candidate;
 *   - it is still in the first stage of its workflow;
 *   - it has only its initial version, no file, no workflow transition, no
 *     binder membership, no legal hold, and none of the records that people
 *     create by working on a document (comments, claims, signatures,
 *     references, translations, distribution, …) — EMPTY_DRAFT_REFERRERS.
 * Rows the system derives on its own at creation (reuse suggestions, SLA
 * prediction, MLR checklist, methods of delivery chosen in the same request)
 * cascade with the document. The audit trail has no foreign key to documents
 * and is untouched; every removal writes its own audit entry.
 */
import { db as rawDb, withTransaction, type Db } from "../db/pg/index.js";
import { isUnderLegalHold } from "./dam/legal-hold.js";
import { writeAudit } from "./audit.js";
import { logger } from "../lib/logger.js";

/** The creator may discard a pending upload only this soon after creating it. */
export const DISCARD_WINDOW_HOURS = 24;

export type DiscardRefusal =
  | "not_found"
  | "not_creator"
  | "not_pending_upload"
  | "not_initial_stage"
  | "too_old"
  | "too_recent"
  | "legal_hold"
  | "has_file"
  | "has_versions"
  | "has_transitions"
  | "in_binder"
  | "in_use";

/**
 * Records that mean somebody has used the document. Any one of them makes it
 * ineligible. [table, column, refusal]
 */
const EMPTY_DRAFT_REFERRERS: ReadonlyArray<[string, string, DiscardRefusal]> = [
  ["assets", "document_id", "has_file"],
  ["document_transitions", "document_id", "has_transitions"],
  ["document_binder_members", "document_id", "in_binder"],
  ["binder_planned_documents", "resulting_document_id", "in_binder"],
  ["document_binders", "thumbnail_document_id", "in_binder"],
  ["documents", "parent_document_id", "in_use"],
  ["document_comments", "document_id", "in_use"],
  ["document_claims", "document_id", "in_use"],
  ["document_claim_suggestions", "document_id", "in_use"],
  ["claim_anchors", "document_id", "in_use"],
  ["claim_references", "ref_document_id", "in_use"],
  ["claim_pi_sections", "document_id", "in_use"],
  ["esignatures", "document_id", "in_use"],
  ["document_references", "source_document_id", "in_use"],
  ["document_references", "target_document_id", "in_use"],
  ["document_amendments", "document_id", "in_use"],
  ["document_amendments", "child_document_id", "in_use"],
  ["document_translations", "source_document_id", "in_use"],
  ["document_translations", "translated_document_id", "in_use"],
  ["document_modules", "document_id", "in_use"],
  ["document_canva_designs", "document_id", "in_use"],
  ["design_instances", "document_id", "in_use"],
  ["download_requests", "document_id", "in_use"],
  ["publication_records", "document_id", "in_use"],
  ["email_sends", "document_id", "in_use"],
  ["email_log", "document_id", "in_use"],
  ["crm_distribution_log", "document_id", "in_use"],
  ["review_meeting_documents", "document_id", "in_use"],
  ["event_documents", "document_id", "in_use"],
  ["campaign_documents", "document_id", "in_use"],
  ["cart_items", "document_id", "in_use"],
  ["agency_assignments", "document_id", "in_use"],
  ["parallel_review_assignments", "document_id", "in_use"],
  ["task_reassignments", "document_id", "in_use"],
  ["re_review_schedule", "document_id", "in_use"],
  ["retention_review_items", "document_id", "in_use"],
  ["briefs", "resulting_document_id", "in_use"],
  ["content_reuse_metrics", "source_document_id", "in_use"],
  ["content_reuse_metrics", "derived_document_id", "in_use"],
  ["asset_usage", "document_id", "in_use"],
  ["text_asset_usages", "document_id", "in_use"],
  ["ai_chat_sessions", "document_id", "in_use"],
];

interface CandidateRow {
  id: number;
  tenant_id: number;
  document_number: string;
  title: string;
  created_by: number | null;
  created_at: string;
  pending_upload: boolean;
  initial_stage: boolean;
  age_hours: number;
  versions: number;
}

/** Locks the document row and reports why it may not be discarded, or null. */
async function lockAndCheck(
  tx: Db,
  tenantId: number,
  documentId: number,
): Promise<{ row: CandidateRow | undefined; refusal: DiscardRefusal | null }> {
  // FOR UPDATE: a concurrent asset attach takes a key-share lock on this row
  // for its foreign key, so it waits for us and then fails on the deleted row
  // rather than attaching a file to a document we have judged empty.
  const row = await tx.get<CandidateRow>(
    `SELECT d.id, d.tenant_id, d.document_number, d.title, d.created_by, d.created_at, d.pending_upload,
            d.current_stage_id = (SELECT s.id FROM stages s WHERE s.lifecycle_id = d.lifecycle_id
                                   ORDER BY s.order_index ASC LIMIT 1) AS initial_stage,
            EXTRACT(EPOCH FROM ((now() AT TIME ZONE 'utc') - d.created_at::timestamp)) / 3600 AS age_hours,
            (SELECT COUNT(*) FROM document_versions v WHERE v.document_id = d.id)::int AS versions
       FROM documents d
      WHERE d.id = ? AND d.tenant_id = ?
        FOR UPDATE OF d`,
    [documentId, tenantId],
  );
  if (!row) return { row, refusal: "not_found" };
  if (!row.pending_upload) return { row, refusal: "not_pending_upload" };
  if (!row.initial_stage) return { row, refusal: "not_initial_stage" };
  if (Number(row.versions) > 1) return { row, refusal: "has_versions" };
  const checks = EMPTY_DRAFT_REFERRERS
    .map(([t, c], i) => `EXISTS (SELECT 1 FROM ${t} WHERE ${c} = ?) AS r${i}`)
    .join(", ");
  const found = await tx.get<Record<string, boolean>>(
    `SELECT ${checks}`,
    EMPTY_DRAFT_REFERRERS.map(() => documentId),
  );
  const hit = EMPTY_DRAFT_REFERRERS.findIndex((_, i) => found?.[`r${i}`]);
  if (hit >= 0) return { row, refusal: EMPTY_DRAFT_REFERRERS[hit][2] };
  if (await isUnderLegalHold(tx, tenantId, "document", documentId)) return { row, refusal: "legal_hold" };
  return { row, refusal: null };
}

export interface DiscardActor {
  /** The creator discarding their own upload; null for the cleanup sweep. */
  userId: number | null;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export type DiscardResult =
  | { discarded: true; documentId: number; documentNumber: string }
  | { discarded: false; reason: DiscardRefusal };

/**
 * Remove one empty pending-upload document. With a user actor: only its
 * creator, within DISCARD_WINDOW_HOURS of creating it. Without (the sweep):
 * only once it is at least `minAgeHours` old.
 */
export async function discardPendingUpload(
  tenantId: number,
  documentId: number,
  actor: DiscardActor,
  opts: { minAgeHours?: number } = {},
): Promise<DiscardResult> {
  const result = await withTransaction(async (tx): Promise<DiscardResult & { row?: CandidateRow }> => {
    const { row, refusal } = await lockAndCheck(tx, tenantId, documentId);
    if (refusal) return { discarded: false, reason: refusal };
    if (actor.userId !== null) {
      if (row!.created_by !== actor.userId) return { discarded: false, reason: "not_creator" };
      if (Number(row!.age_hours) > DISCARD_WINDOW_HOURS) return { discarded: false, reason: "too_old" };
    } else if (Number(row!.age_hours) < (opts.minAgeHours ?? DISCARD_WINDOW_HOURS)) {
      return { discarded: false, reason: "too_recent" };
    }
    await tx.run("DELETE FROM documents WHERE id = ? AND tenant_id = ?", [documentId, tenantId]);
    return { discarded: true, documentId, documentNumber: row!.document_number, row };
  });
  if (!result.discarded) return result;

  const row = result.row!;
  const bySweep = actor.userId === null;
  await writeAudit(rawDb, {
    actorId: actor.userId,
    actorType: bySweep ? "system" : "user",
    action: "document.discard",
    tenantId,
    module: "documents",
    entityType: "document",
    entityId: String(documentId),
    entityLabel: `${row.document_number} — ${row.title}`,
    targetType: "document",
    targetId: documentId,
    before: {
      document_id: documentId,
      document_number: row.document_number,
      title: row.title,
      created_by: row.created_by,
      created_at: row.created_at,
    },
    reason: bySweep
      ? "Abandoned upload: the document was created by Upload multiple and its file never arrived."
      : "Upload cancelled or failed: the document was created by Upload multiple and its file never arrived.",
    source: bySweep ? "scheduler" : "ui",
    result: "success",
    ipAddress: actor.ipAddress ?? null,
    userAgent: actor.userAgent ?? null,
  }).catch((e) => logger.warn({ err: (e as Error).message, documentId }, "abandoned-upload: audit write failed"));
  return { discarded: true, documentId, documentNumber: result.documentNumber };
}

/**
 * The safety net for a browser that never came back: removes every pending
 * upload at least `olderThanHours` old that is still an unused shell. One that
 * has been used since (a file attached some other way, a comment, a binder…)
 * is not removed — its pending flag is cleared instead, so it is never looked
 * at again.
 */
export async function sweepAbandonedUploads(
  opts: { olderThanHours: number; limit?: number; db?: Db },
): Promise<{ examined: number; discarded: number; kept: number }> {
  const db = opts.db ?? rawDb;
  const candidates = await db.all<{ id: number; tenant_id: number }>(
    `SELECT id, tenant_id FROM documents
      WHERE pending_upload
        AND created_at::timestamp < (now() AT TIME ZONE 'utc') - (? * interval '1 hour')
      ORDER BY id
      LIMIT ?`,
    [opts.olderThanHours, opts.limit ?? 500],
  );
  let discarded = 0;
  let kept = 0;
  for (const c of candidates) {
    try {
      const r = await discardPendingUpload(c.tenant_id, c.id, { userId: null }, { minAgeHours: opts.olderThanHours });
      if (r.discarded) { discarded += 1; continue; }
      if (r.reason !== "not_found" && r.reason !== "too_recent") {
        await db.run("UPDATE documents SET pending_upload = false WHERE id = ? AND tenant_id = ?", [c.id, c.tenant_id]);
        kept += 1;
      }
    } catch (e) {
      logger.warn({ err: (e as Error).message, documentId: c.id }, "abandoned-upload: could not process document");
    }
  }
  return { examined: candidates.length, discarded, kept };
}
