/**
 * Parallel multi-reviewer approval — state helpers.
 *
 * The transition engine itself (handleParallelTransitionTx) lives in
 * services/document.ts next to performTransition, because a consolidation has
 * to run inside the SAME transaction as the real stage move. This module holds
 * everything that does NOT need the engine: assignment queries, mandatory-role
 * resolution, round arithmetic, and the read-model the API surfaces.
 *
 * Round semantics (see pg-migrations/048): assignment rows are never deleted.
 * Each entry into the stage opens a new `round`; the current round is
 * MAX(round) for (document_id, stage_id); older rounds remain as history.
 */

import type { TenantDb } from "../db/pg/tenantDb.js";
import { addWorkingDays, findCalendarIdForDocument, getHolidaysForCalendar } from "./expiry.js";

/**
 * stage_permissions.action value that designates a role as a MANDATORY
 * approver at a parallel stage.
 *
 * Deliberately NOT action='transition'. That action answers "may this role act
 * at this stage" (canTransition path C) and is granted broadly — in the shipped
 * Wockhardt seed it is granted to nobody, and via the admin matrix it is
 * routinely granted to coordinator/admin roles that are not intended to be
 * required signatories. Overloading it would silently conscript those roles
 * into a Medical + Legal + Regulatory gate and stall every document.
 */
export const PARALLEL_REVIEWER_ACTION = "parallel_reviewer";

export type ParallelAssignmentStatus = "pending" | "approved" | "rejected" | "waived";

export interface ParallelAssignmentRow {
  id: number;
  tenant_id: number;
  document_id: number;
  stage_id: number;
  reviewer_role_id: number;
  reviewer_user_id: number | null;
  round: number;
  status: ParallelAssignmentStatus;
  decision_at: string | null;
  decision_by: number | null;
  decision_comment: string | null;
  decision_transition_id: number | null;
  esignature_id: number | null;
  sla_due_at: string | null;
  is_mandatory: boolean;
  created_at: string;
}

export interface ParallelAssignmentView {
  assignment_id: number;
  role_id: number;
  role: string;
  status: ParallelAssignmentStatus;
  reviewer_user_id: number | null;
  reviewer: string | null;
  decided_at: string | null;
  comment: string | null;
  esignature_id: number | null;
  sla_due_at: string | null;
  is_mandatory: boolean;
}

export interface ParallelReviewStatus {
  is_parallel: true;
  stage_id: number;
  round: number;
  required: number;
  assignments: ParallelAssignmentView[];
  decided_count: number;
  pending_count: number;
  all_decided: boolean;
  can_advance: boolean;
  has_rejection: boolean;
}

/** A stage runs a parallel gate iff it asks for more than one approver. */
export function isParallelStage(stage: { parallel_approvers_required?: number | null }): boolean {
  return (stage.parallel_approvers_required ?? 1) > 1;
}

/**
 * Roles that MUST sign off before a parallel stage can advance.
 * Returns [] when the stage has no explicit designation — callers treat that
 * as a misconfiguration and fail closed rather than guessing a reviewer set.
 */
export async function getMandatoryReviewerRoleIds(
  tdb: TenantDb,
  stageId: number,
): Promise<number[]> {
  const rows = await tdb.all<{ role_id: number }>(
    `SELECT sp.role_id
       FROM stage_permissions sp
      WHERE sp.stage_id = ? AND sp.action = ? AND sp.allowed = 1
      ORDER BY sp.role_id`,
    [stageId, PARALLEL_REVIEWER_ACTION],
  );
  return rows.map((r) => r.role_id);
}

/** MAX(round) for a document+stage; 0 when the stage has never been entered. */
export async function getCurrentRound(
  tdb: TenantDb,
  documentId: number,
  stageId: number,
): Promise<number> {
  const row = await tdb.get<{ round: number | null }>(
    "SELECT MAX(round) AS round FROM parallel_review_assignments WHERE document_id = ? AND stage_id = ?",
    [documentId, stageId],
  );
  return row?.round ?? 0;
}

export async function getAssignmentsForRound(
  tdb: TenantDb,
  documentId: number,
  stageId: number,
  round: number,
): Promise<ParallelAssignmentRow[]> {
  if (round < 1) return [];
  return tdb.all<ParallelAssignmentRow>(
    `SELECT * FROM parallel_review_assignments
      WHERE document_id = ? AND stage_id = ? AND round = ?
      ORDER BY id`,
    [documentId, stageId, round],
  );
}

/**
 * Create one pending assignment row per mandatory reviewer role for `round`.
 * `sla_due_at` uses the same working-day calendar the SLA notifier and expiry
 * engine use, so a reviewer's per-slot deadline agrees with the stage clock.
 */
export async function createAssignmentsForRound(
  tdb: TenantDb,
  documentId: number,
  stage: { id: number; sla_days: number | null },
  roleIds: number[],
  round: number,
  now: Date,
): Promise<void> {
  let slaDueAt: string | null = null;
  if (stage.sla_days != null) {
    try {
      const calId = await findCalendarIdForDocument(tdb, documentId);
      const holidays = calId ? await getHolidaysForCalendar(tdb, calId) : new Set<string>();
      slaDueAt = addWorkingDays(now, stage.sla_days, holidays).toISOString();
    } catch {
      slaDueAt = null; // never block a review because a calendar lookup failed
    }
  }
  for (const roleId of roleIds) {
    await tdb.run(
      `INSERT INTO parallel_review_assignments
         (document_id, stage_id, reviewer_role_id, round, status, sla_due_at, is_mandatory)
       VALUES (?, ?, ?, ?, 'pending', ?, true)`,
      [documentId, stage.id, roleId, round, slaDueAt],
    );
  }
}

/** True once every mandatory row in the round carries a non-pending status. */
export function allMandatoryDecided(assignments: ParallelAssignmentRow[]): boolean {
  const mandatory = assignments.filter((a) => a.is_mandatory);
  if (mandatory.length === 0) return false;
  return mandatory.every((a) => a.status !== "pending");
}

/** The decisive rejection for a round, if any (earliest one wins). */
export function firstRejection(
  assignments: ParallelAssignmentRow[],
): ParallelAssignmentRow | undefined {
  return assignments.filter((a) => a.status === "rejected").sort((a, b) => a.id - b.id)[0];
}

/**
 * Read-model for GET /documents/:id and GET /documents/:id/parallel-status.
 * Returns null when the document is not sitting at a parallel stage.
 */
export async function getParallelReviewStatus(
  tdb: TenantDb,
  documentId: number,
  stage: { id: number; parallel_approvers_required?: number | null },
): Promise<ParallelReviewStatus | null> {
  if (!isParallelStage(stage)) return null;
  const round = await getCurrentRound(tdb, documentId, stage.id);
  const rows = await getAssignmentsForRound(tdb, documentId, stage.id, round);

  const assignments: ParallelAssignmentView[] = [];
  for (const r of rows) {
    const role = await tdb.get<{ name: string }>("SELECT name FROM roles WHERE id = ?", [
      r.reviewer_role_id,
    ]);
    const reviewer = r.decision_by
      ? await tdb.get<{ name: string; email: string }>("SELECT name, email FROM users WHERE id = ?", [
          r.decision_by,
        ])
      : null;
    assignments.push({
      assignment_id: r.id,
      role_id: r.reviewer_role_id,
      role: role?.name ?? `Role ${r.reviewer_role_id}`,
      status: r.status,
      reviewer_user_id: r.decision_by,
      reviewer: reviewer ? reviewer.name || reviewer.email : null,
      decided_at: r.decision_at,
      comment: r.decision_comment,
      esignature_id: r.esignature_id,
      sla_due_at: r.sla_due_at,
      is_mandatory: r.is_mandatory,
    });
  }

  const mandatory = rows.filter((a) => a.is_mandatory);
  const decided = mandatory.filter((a) => a.status !== "pending").length;
  const allDecided = mandatory.length > 0 && decided === mandatory.length;
  const hasRejection = rows.some((a) => a.status === "rejected");

  return {
    is_parallel: true,
    stage_id: stage.id,
    round,
    required: stage.parallel_approvers_required ?? 1,
    assignments,
    decided_count: decided,
    pending_count: mandatory.length - decided,
    all_decided: allDecided,
    can_advance: allDecided && !hasRejection,
    has_rejection: hasRejection,
  };
}
