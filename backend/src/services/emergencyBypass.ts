/**
 * Emergency bypass (migration 049).
 *
 * A document can get genuinely stuck: the only holder of the role a stage
 * requires has left the company, a delegation lapsed mid-review, a permission
 * was mis-seeded. Before this, the only escape was a full workflow restart,
 * which throws away every review already completed.
 *
 * WHAT A BYPASS WAIVES: exactly one thing — the ACTOR'S OWN AUTHORIZATION to
 * perform the transition. That is the situation the feature exists for.
 *
 * WHAT IT DOES NOT WAIVE:
 *   * the legal-hold freeze (performTransition refuses first of all);
 *   * pre-transition content gates and Fair Balance;
 *   * e-signature capture, when the transition or destination stage requires
 *     one. If a signature is required and none is supplied, the bypass is
 *     REFUSED with an explicit message. An approval code is never issued
 *     without a real, hash-chained signature behind it — that invariant has no
 *     emergency exception, because a code with no signer is precisely the
 *     artefact a regulator would treat as fabricated.
 *   * the workflow graph. A bypass follows an EXISTING transition edge out of
 *     the current stage; it does not teleport a document to an arbitrary
 *     stage. Skipping several stages means several bypasses, each separately
 *     justified and audited — which is the honest record of what happened.
 */

import { type Db, withTransaction } from "../db/pg/index.js";
import { getTenantDb } from "../db/pg/tenantDb.js";
import { writeAudit } from "./audit.js";
import { isUnderLegalHold, activeHoldForItem, legalHoldMessage } from "./dam/legal-hold.js";
import {
  performTransitionTx,
  LegalHoldError,
  TransitionValidationError,
  type DocumentRow,
  type StageRow,
  type TransitionRow,
  type SigningContext,
  type PerformTransitionResult,
} from "./document.js";

export const MIN_BYPASS_REASON_LENGTH = 50;

export class BypassValidationError extends Error {
  constructor(message: string) { super(message); this.name = "BypassValidationError"; }
}

export interface EmergencyBypassInput {
  documentId: number;
  targetStageId: number;
  reason: string;
  signing?: SigningContext;
  assignedUserId?: number | null;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export interface EmergencyBypassResult extends PerformTransitionResult {
  bypassed_stage_id: number;
  bypassed_stage_name: string;
  bypassed_role_id: number | null;
  waived_parallel_assignments: number;
  warning: string;
}

export async function performEmergencyBypass(
  rawDb: Db,
  tenantId: number,
  userId: number,
  input: EmergencyBypassInput,
  now: Date = new Date(),
): Promise<EmergencyBypassResult> {
  const reason = (input.reason ?? "").trim();
  if (reason.length < MIN_BYPASS_REASON_LENGTH) {
    throw new BypassValidationError(
      `reason must be at least ${MIN_BYPASS_REASON_LENGTH} characters (got ${reason.length}) — ` +
        "an emergency bypass is a permanent entry in the regulatory audit trail",
    );
  }

  return withTransaction(async (tx): Promise<EmergencyBypassResult> => {
    const tdb = getTenantDb(tx, tenantId);

    // Legal hold first, before any other validation. performTransition checks
    // this too, but only once we reach it — and this function does its own
    // target/edge/signature validation beforehand, so without this check a
    // held document could come back with a misleading "no workflow
    // transition..." error instead of "this document is frozen". Found while
    // running the end-to-end verification pass.
    if (await isUnderLegalHold(tx, tenantId, "document", input.documentId)) {
      const hold = await activeHoldForItem(tx, tenantId, "document", input.documentId);
      const name = hold?.name ?? "(unknown)";
      const reason = hold?.reason ?? "(not recorded)";
      throw new LegalHoldError(legalHoldMessage({ name, reason }), name, reason);
    }

    const doc = await tdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [input.documentId]);
    if (!doc) throw new BypassValidationError(`document ${input.documentId} not found`);

    const fromStage = await tdb.get<StageRow>("SELECT * FROM stages WHERE id = ?", [doc.current_stage_id]);
    if (!fromStage) throw new BypassValidationError("current stage lookup failed");
    if (input.targetStageId === doc.current_stage_id) {
      throw new BypassValidationError("target_stage_id is the stage the document is already on");
    }

    const toStage = await tdb.get<StageRow>(
      "SELECT * FROM stages WHERE id = ? AND lifecycle_id = ?",
      [input.targetStageId, doc.lifecycle_id],
    );
    if (!toStage) {
      throw new BypassValidationError(
        "target_stage_id is not a stage of this document's workflow",
      );
    }

    // A bypass rides an EXISTING edge — see the header comment.
    const edge = await tdb.get<TransitionRow>(
      `SELECT * FROM transitions
        WHERE from_stage_id = ? AND to_stage_id = ?
        ORDER BY id LIMIT 1`,
      [fromStage.id, toStage.id],
    );
    if (!edge) {
      throw new BypassValidationError(
        `there is no workflow transition from "${fromStage.name}" to "${toStage.name}" — ` +
          "an emergency bypass forces a document along an existing edge it is authorized-blocked on, " +
          "it does not invent new workflow paths. Bypass one stage at a time, or use Restart Approval Workflow.",
      );
    }

    // ---------------------------------------------------------------------
    // Signature gate. If the edge or the destination demands an e-signature,
    // the bypass must CAPTURE one — it cannot skip it. When the caller did not
    // supply signing details we refuse cleanly here rather than letting
    // performTransition produce a less specific error.
    // ---------------------------------------------------------------------
    const needsSignature = edge.require_esignature === 1 || toStage.requires_esignature === 1;
    if (needsSignature && !input.signing) {
      throw new BypassValidationError(
        `stage "${toStage.name}" requires an e-signature` +
          (toStage.issues_approval_code === 1 ? " and issues an approval code" : "") +
          " — an emergency bypass cannot skip signing. Provide signature details " +
          "(meaning, statement text, intent) with the bypass request.",
      );
    }

    const result = await performTransitionTx(
      tx,
      tenantId,
      userId,
      {
        documentId: doc.id,
        transitionId: edge.id,
        comment: reason,
        signing: input.signing,
        assignedUserId: input.assignedUserId ?? null,
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        emergencyBypass: { reason, authorizedBy: userId },
      },
      now,
    );

    // If the bypassed stage was a parallel gate, the outstanding reviewers are
    // no longer going to decide — record that as an explicit WAIVED decision
    // attributed to the authorizing admin rather than leaving rows pending
    // forever. Nothing is deleted; 'waived' is one of the statuses the
    // assignment table was designed to carry.
    let waived = 0;
    const round = await tdb.get<{ round: number | null }>(
      "SELECT MAX(round) AS round FROM parallel_review_assignments WHERE document_id = ? AND stage_id = ?",
      [doc.id, fromStage.id],
    );
    if (round?.round != null) {
      const upd = await tdb.run(
        `UPDATE parallel_review_assignments
            SET status = 'waived', decision_at = ?, decision_by = ?,
                decision_comment = ?
          WHERE document_id = ? AND stage_id = ? AND round = ? AND status = 'pending'`,
        [now.toISOString(), userId, `EMERGENCY BYPASS: ${reason}`, doc.id, fromStage.id, round.round],
      );
      waived = upd.changes;
    }

    await writeAudit(tx, {
      actorId: userId,
      actorType: "user",
      action: "document.emergency_bypass",
      tenantId,
      module: "workflow",
      entityType: "document",
      entityId: String(doc.id),
      entityLabel: doc.document_number ? `${doc.document_number} — ${doc.title}` : doc.title,
      targetType: "document",
      targetId: doc.id,
      before: { stage_id: fromStage.id, stage: fromStage.name },
      after: {
        stage_id: toStage.id,
        stage: toStage.name,
        transition_id: edge.id,
        bypassed_role_id: fromStage.owner_role_id,
        esignature_id: result.esignatureId,
        approval_code: result.approvalCode,
        waived_parallel_assignments: waived,
      },
      changedFields: ["stage"],
      fieldChanges: [{ field: "stage", old: fromStage.name, new: toStage.name }],
      reason,
      source: "ui",
      result: "success",
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
      httpMethod: "POST",
      httpPath: `/api/documents/${doc.id}/emergency-bypass`,
    });

    return {
      ...result,
      bypassed_stage_id: fromStage.id,
      bypassed_stage_name: fromStage.name,
      bypassed_role_id: fromStage.owner_role_id,
      waived_parallel_assignments: waived,
      warning:
        `Emergency bypass recorded. This action is permanently logged in the ` +
        `21 CFR Part 11 audit trail against your account, is visible on the document timeline, ` +
        `and has been notified to all tenant administrators.`,
    };
  });
}

/** Re-exported so routes can answer 400 on a bad bypass request uniformly. */
export { TransitionValidationError };
