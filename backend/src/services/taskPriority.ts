/**
 * Task priority, reviewer teams and task reassignment (migration 051).
 *
 * Priority is a property of the DOCUMENT; the multipliers that turn it into a
 * shorter deadline are properties of the STAGE. Everything defaults so that an
 * untouched document keeps precisely the SLA it has today.
 */

import { type Db, withTransaction } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { writeAudit } from "./audit.js";
import { logger } from "../lib/logger.js";
import { sendNotification, buildDocumentUrl, dedupeRecipientIds, dispatchNotificationWebhook } from "./notifications.js";
import { activeNotificationDigest } from "./notificationDigest.js";

export const PRIORITIES = ["urgent", "high", "medium", "low"] as const;
export type Priority = (typeof PRIORITIES)[number];

/** Sort weight — lower sorts first. Used by My Tasks and the team queue. */
export const PRIORITY_RANK: Record<Priority, number> = {
  urgent: 0, high: 1, medium: 2, low: 3,
};

export function isPriority(v: unknown): v is Priority {
  return typeof v === "string" && (PRIORITIES as readonly string[]).includes(v);
}

export class TaskAssignmentError extends Error {
  constructor(message: string) { super(message); this.name = "TaskAssignmentError"; }
}

export interface StageSlaMultipliers {
  sla_days: number | null;
  sla_urgent_multiplier?: number | null;
  sla_high_multiplier?: number | null;
}

/**
 * The stage's SLA in days for a document of this priority.
 *
 *   urgent → ceil(sla_days × sla_urgent_multiplier)   (default 0.5)
 *   high   → ceil(sla_days × sla_high_multiplier)     (default 0.75)
 *   medium / low → the base sla_days, unchanged
 *
 * Never returns 0 for a stage that has an SLA: a compressed deadline of "zero
 * days" would mean every urgent document is born already breached. The floor
 * is one day.
 */
export function effectiveSlaDays(stage: StageSlaMultipliers, priority: string | null | undefined): number | null {
  const base = stage.sla_days;
  if (base == null) return null;
  let multiplier = 1;
  if (priority === "urgent") multiplier = stage.sla_urgent_multiplier ?? 0.5;
  else if (priority === "high") multiplier = stage.sla_high_multiplier ?? 0.75;
  if (multiplier === 1) return base;
  return Math.max(1, Math.ceil(base * multiplier));
}

// ---------------------------------------------------------------------------
// Reviewer teams
// ---------------------------------------------------------------------------

export interface ReviewerTeamRow {
  id: number;
  tenant_id: number;
  name: string;
  manager_user_id: number;
  description: string | null;
  is_active: boolean;
  created_at: string;
  manager_name?: string | null;
  member_count?: number;
}

export async function listTeams(tdb: TenantDb): Promise<ReviewerTeamRow[]> {
  return tdb.all<ReviewerTeamRow>(
    `SELECT t.*,
            (SELECT u.name FROM users u WHERE u.id = t.manager_user_id) AS manager_name,
            (SELECT COUNT(*) FROM reviewer_team_members m WHERE m.team_id = t.id) AS member_count
       FROM reviewer_teams t
      ORDER BY t.is_active DESC, t.name`,
  );
}

/** Teams this user manages — the gate for GET /api/team-tasks. */
export async function teamsManagedBy(tdb: TenantDb, userId: number): Promise<ReviewerTeamRow[]> {
  return tdb.all<ReviewerTeamRow>(
    "SELECT * FROM reviewer_teams WHERE manager_user_id = ? AND is_active = true ORDER BY name",
    [userId],
  );
}

export async function createTeam(
  tdb: TenantDb,
  input: { name: string; managerUserId: number; description?: string | null },
): Promise<number> {
  const name = input.name.trim();
  if (!name) throw new TaskAssignmentError("team name is required");
  const manager = await tdb.get<{ id: number }>(
    "SELECT id FROM users WHERE id = ? AND status = 'active'", [input.managerUserId],
  );
  if (!manager) throw new TaskAssignmentError("manager_user_id must be an active user");
  const res = await tdb.run(
    "INSERT INTO reviewer_teams (name, manager_user_id, description) VALUES (?, ?, ?)",
    [name, input.managerUserId, input.description ?? null],
  );
  return Number(res.lastInsertRowid);
}

export async function updateTeam(
  tdb: TenantDb,
  teamId: number,
  input: { name?: string; managerUserId?: number; description?: string | null; isActive?: boolean },
): Promise<void> {
  const sets: string[] = [];
  const params: unknown[] = [];
  if (input.name !== undefined) { sets.push("name = ?"); params.push(input.name.trim()); }
  if (input.managerUserId !== undefined) { sets.push("manager_user_id = ?"); params.push(input.managerUserId); }
  if (input.description !== undefined) { sets.push("description = ?"); params.push(input.description); }
  if (input.isActive !== undefined) { sets.push("is_active = ?"); params.push(input.isActive); }
  if (sets.length === 0) return;
  const res = await tdb.run(
    `UPDATE reviewer_teams SET ${sets.join(", ")} WHERE id = ?`,
    [...params, teamId],
  );
  if (res.changes !== 1) throw new TaskAssignmentError("team not found");
}

export async function addTeamMember(tdb: TenantDb, teamId: number, userId: number): Promise<void> {
  // reviewer_team_members has no tenant_id of its own, so verify the parent
  // team is in THIS tenant (tdb scopes that query) before writing.
  const team = await tdb.get<{ id: number }>("SELECT id FROM reviewer_teams WHERE id = ?", [teamId]);
  if (!team) throw new TaskAssignmentError("team not found");
  const user = await tdb.get<{ id: number }>("SELECT id FROM users WHERE id = ?", [userId]);
  if (!user) throw new TaskAssignmentError("user not found in this tenant");
  await tdb.raw.run(
    "INSERT INTO reviewer_team_members (team_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING",
    [teamId, userId],
  );
}

export async function removeTeamMember(tdb: TenantDb, teamId: number, userId: number): Promise<void> {
  const team = await tdb.get<{ id: number }>("SELECT id FROM reviewer_teams WHERE id = ?", [teamId]);
  if (!team) throw new TaskAssignmentError("team not found");
  await tdb.raw.run(
    "DELETE FROM reviewer_team_members WHERE team_id = ? AND user_id = ?",
    [teamId, userId],
  );
}

export async function listTeamMembers(
  tdb: TenantDb,
  teamId: number,
): Promise<Array<{ user_id: number; name: string; email: string; joined_at: string }>> {
  const team = await tdb.get<{ id: number }>("SELECT id FROM reviewer_teams WHERE id = ?", [teamId]);
  if (!team) return [];
  return tdb.all<{ user_id: number; name: string; email: string; joined_at: string }>(
    `SELECT m.user_id, u.name, u.email, m.joined_at
       FROM reviewer_team_members m
       JOIN users u ON u.id = m.user_id
      WHERE m.team_id = ?
      ORDER BY u.name`,
    [teamId],
  );
}

// ---------------------------------------------------------------------------
// Team queue
// ---------------------------------------------------------------------------

export interface TeamMemberTask {
  document_id: number;
  document_number: string;
  title: string;
  priority: string;
  stage_id: number;
  stage_name: string;
  sla_days: number | null;
  effective_sla_days: number | null;
  stage_entered_at: string | null;
  days_in_stage: number;
  is_overdue: boolean;
}

export interface TeamMemberLoad {
  user_id: number;
  name: string;
  email: string;
  pending_count: number;
  overdue_count: number;
  urgent_count: number;
  avg_review_days_30d: number | null;
  tasks: TeamMemberTask[];
}

export interface TeamQueue {
  team: { id: number; name: string; manager_user_id: number };
  summary: {
    member_count: number;
    pending_count: number;
    overdue_count: number;
    urgent_count: number;
    avg_review_days_30d: number | null;
  };
  members: TeamMemberLoad[];
}

const MS_PER_DAY = 86_400_000;

/**
 * Per-member workload for one team.
 *
 * "Pending" = documents currently assigned to that member (documents.
 * assigned_user_id). Overdue is computed against the PRIORITY-ADJUSTED stage
 * SLA, so an urgent document shows as late sooner than a medium one on the
 * same stage — that is the whole point of the multipliers.
 */
export async function getTeamQueue(
  tdb: TenantDb,
  teamId: number,
  now: Date = new Date(),
): Promise<TeamQueue | null> {
  const team = await tdb.get<ReviewerTeamRow>("SELECT * FROM reviewer_teams WHERE id = ?", [teamId]);
  if (!team) return null;

  const members = await listTeamMembers(tdb, teamId);
  const memberLoads: TeamMemberLoad[] = [];

  for (const m of members) {
    const rows = await tdb.all<{
      document_id: number; document_number: string; title: string; priority: string;
      stage_id: number; stage_name: string; sla_days: number | null;
      sla_urgent_multiplier: number | null; sla_high_multiplier: number | null;
      stage_entered_at: string | null;
    }>(
      `SELECT d.id AS document_id, d.document_number, d.title, d.priority,
              s.id AS stage_id, s.name AS stage_name, s.sla_days,
              s.sla_urgent_multiplier, s.sla_high_multiplier,
              (SELECT MAX(dt.performed_at) FROM document_transitions dt
                WHERE dt.document_id = d.id AND dt.to_stage_id = d.current_stage_id
                  AND dt.parallel_assignment_id IS NULL) AS stage_entered_at
         FROM documents d
         JOIN stages s ON s.id = d.current_stage_id
        WHERE d.assigned_user_id = ? AND d.is_disabled = 0 AND s.issues_approval_code = 0
        ORDER BY d.id`,
      [m.user_id],
    );

    const tasks: TeamMemberTask[] = rows.map((r) => {
      const effective = effectiveSlaDays(r, r.priority);
      const enteredAt = r.stage_entered_at ? new Date(r.stage_entered_at).getTime() : null;
      const daysInStage = enteredAt != null ? (now.getTime() - enteredAt) / MS_PER_DAY : 0;
      return {
        document_id: r.document_id,
        document_number: r.document_number,
        title: r.title,
        priority: r.priority,
        stage_id: r.stage_id,
        stage_name: r.stage_name,
        sla_days: r.sla_days,
        effective_sla_days: effective,
        stage_entered_at: r.stage_entered_at,
        days_in_stage: Math.round(daysInStage * 10) / 10,
        is_overdue: effective != null && daysInStage > effective,
      };
    });

    // Average calendar days between entering and leaving a stage, over the
    // transitions this member performed in the last 30 days.
    const since = new Date(now.getTime() - 30 * MS_PER_DAY).toISOString();
    const avgRow = await tdb.get<{ avg_days: number | null }>(
      `SELECT AVG(
                EXTRACT(EPOCH FROM (CAST(dt.performed_at AS timestamp) - CAST(prev.performed_at AS timestamp))) / 86400.0
              ) AS avg_days
         FROM document_transitions dt
         JOIN document_transitions prev
           ON prev.document_id = dt.document_id
          AND prev.to_stage_id = dt.from_stage_id
          AND prev.performed_at < dt.performed_at
        WHERE dt.performed_by = ?
          AND dt.performed_at >= ?
          AND dt.parallel_assignment_id IS NULL
          AND dt.from_stage_id != dt.to_stage_id`,
      [m.user_id, since],
    );

    memberLoads.push({
      user_id: m.user_id,
      name: m.name,
      email: m.email,
      pending_count: tasks.length,
      overdue_count: tasks.filter((t) => t.is_overdue).length,
      urgent_count: tasks.filter((t) => t.priority === "urgent").length,
      avg_review_days_30d:
        avgRow?.avg_days != null ? Math.round(Number(avgRow.avg_days) * 10) / 10 : null,
      tasks: tasks.sort(
        (a, b) =>
          (PRIORITY_RANK[a.priority as Priority] ?? 2) - (PRIORITY_RANK[b.priority as Priority] ?? 2) ||
          b.days_in_stage - a.days_in_stage,
      ),
    });
  }

  const avgValues = memberLoads
    .map((m) => m.avg_review_days_30d)
    .filter((v): v is number => v != null);

  return {
    team: { id: team.id, name: team.name, manager_user_id: team.manager_user_id },
    summary: {
      member_count: memberLoads.length,
      pending_count: memberLoads.reduce((s, m) => s + m.pending_count, 0),
      overdue_count: memberLoads.reduce((s, m) => s + m.overdue_count, 0),
      urgent_count: memberLoads.reduce((s, m) => s + m.urgent_count, 0),
      avg_review_days_30d:
        avgValues.length > 0
          ? Math.round((avgValues.reduce((s, v) => s + v, 0) / avgValues.length) * 10) / 10
          : null,
    },
    members: memberLoads,
  };
}

// ---------------------------------------------------------------------------
// Reassignment
// ---------------------------------------------------------------------------

export interface ReassignResult {
  documentId: number;
  fromUserId: number | null;
  toUserId: number;
  reassignmentId: number;
}

/**
 * Can this user redistribute work? Team managers (any team), tenant-admins,
 * and compliance officers — the same admin-adjacent set that gates other
 * cross-user actions in this codebase.
 */
export async function canReassign(tdb: TenantDb, userId: number): Promise<boolean> {
  const managed = await tdb.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM reviewer_teams WHERE manager_user_id = ? AND is_active = true",
    [userId],
  );
  if ((managed?.n ?? 0) > 0) return true;
  const privileged = await tdb.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM user_roles ur
       JOIN roles r ON r.id = ur.role_id
      WHERE ur.user_id = ? AND r.slug IN ('tenant-admin', 'compliance-officer')`,
    [userId],
  );
  return (privileged?.n ?? 0) > 0;
}

/**
 * Hand a task to a different person.
 *
 * Writes documents.assigned_user_id DIRECTLY and deliberately does NOT call
 * performTransition: assigned_user_id is a routing hint, never an
 * authorization gate (canTransition does not read it), so a reassignment is
 * not a workflow event and must not be recorded as a stage move in the
 * 21 CFR Part 11 lifecycle trail. It gets its own row in task_reassignments
 * plus a system_audit_log entry.
 *
 * The target must actually be able to act at the document's current stage —
 * holding the stage's owner_role_id or an explicit stage_permissions grant —
 * otherwise reassignment would simply park the task somewhere it can never
 * move from.
 */
export async function reassignTask(
  rawDb: Db,
  tenantId: number,
  actorUserId: number,
  documentId: number,
  toUserId: number,
  reason: string | null,
  now: Date = new Date(),
): Promise<ReassignResult> {
  return withTransaction(async (tx): Promise<ReassignResult> => {
    const tdb = getTenantDb(tx, tenantId);

    if (!(await canReassign(tdb, actorUserId))) {
      throw new TaskAssignmentError(
        "only a reviewer-team manager, tenant admin or compliance officer may reassign tasks",
      );
    }

    const doc = await tdb.get<{
      id: number; document_number: string; title: string;
      current_stage_id: number; assigned_user_id: number | null;
    }>(
      "SELECT id, document_number, title, current_stage_id, assigned_user_id FROM documents WHERE id = ?",
      [documentId],
    );
    if (!doc) throw new TaskAssignmentError(`document ${documentId} not found`);
    if (doc.assigned_user_id === toUserId) {
      throw new TaskAssignmentError("the document is already assigned to that user");
    }

    const target = await tdb.get<{ id: number; name: string; status: string }>(
      "SELECT id, name, status FROM users WHERE id = ?", [toUserId],
    );
    if (!target || target.status !== "active") {
      throw new TaskAssignmentError("target user is not an active user in this tenant");
    }

    const stage = await tdb.get<{ id: number; name: string; owner_role_id: number | null }>(
      "SELECT id, name, owner_role_id FROM stages WHERE id = ?", [doc.current_stage_id],
    );
    if (!stage) throw new TaskAssignmentError("stage lookup failed");

    const targetRoleIds = (
      await tdb.all<{ role_id: number }>("SELECT role_id FROM user_roles WHERE user_id = ?", [toUserId])
    ).map((r) => r.role_id);
    let eligible =
      stage.owner_role_id != null && targetRoleIds.includes(stage.owner_role_id);
    if (!eligible && targetRoleIds.length > 0) {
      const ph = targetRoleIds.map(() => "?").join(",");
      const grant = await tdb.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM stage_permissions
          WHERE stage_id = ? AND allowed = 1
            AND action IN ('transition', 'parallel_reviewer', 'approve')
            AND role_id IN (${ph})`,
        [stage.id, ...targetRoleIds],
      );
      eligible = (grant?.n ?? 0) > 0;
    }
    if (!eligible) {
      throw new TaskAssignmentError(
        `${target.name} does not hold a role that can act at stage "${stage.name}" — ` +
          "reassigning would park the task where nobody can move it",
      );
    }

    await tdb.run("UPDATE documents SET assigned_user_id = ? WHERE id = ?", [toUserId, documentId]);

    const ins = await tdb.run(
      `INSERT INTO task_reassignments
         (document_id, stage_id, from_user_id, to_user_id, reassigned_by, reason, reassigned_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [documentId, stage.id, doc.assigned_user_id, toUserId, actorUserId, reason, now.toISOString()],
    );

    const fromName = doc.assigned_user_id
      ? (await tdb.get<{ name: string }>("SELECT name FROM users WHERE id = ?", [doc.assigned_user_id]))?.name ?? null
      : null;

    await writeAudit(tx, {
      actorId: actorUserId,
      actorType: "user",
      action: "document.task_reassigned",
      tenantId,
      module: "workflow",
      entityType: "document",
      entityId: String(documentId),
      entityLabel: `${doc.document_number} — ${doc.title}`,
      targetType: "document",
      targetId: documentId,
      before: { assigned_user_id: doc.assigned_user_id, assignee: fromName },
      after: { assigned_user_id: toUserId, assignee: target.name, stage: stage.name },
      changedFields: ["assignee"],
      fieldChanges: [{ field: "assignee", old: fromName, new: target.name }],
      reason,
      source: "ui",
      result: "success",
    });

    // Both the outgoing and incoming assignee hear about it.
    const recipients = dedupeRecipientIds([doc.assigned_user_id, toUserId]);
    if (recipients.length > 0) {
      const ctx = {
        document_number: doc.document_number,
        document_title: doc.title,
        current_stage: stage.name,
        to_stage: stage.name,
        actor_name: target.name,
        comment: reason ?? undefined,
        document_url: buildDocumentUrl(documentId),
      };
      // Inside a bulk reassign the people above get one summary when the job
      // ends instead of one email per document (tracker M7); webhooks still
      // fire per document.
      const digest = activeNotificationDigest();
      if (digest) {
        digest.add({
          kind: "task_reassigned",
          document_id: documentId,
          document_number: doc.document_number,
          title: doc.title,
          detail: stage.name,
          link_url: null,
          recipient_ids: recipients,
        });
        dispatchNotificationWebhook({
          tenant_id: tenantId, event_type: "stage_transition_forward", document_id: documentId, context: ctx,
        });
      } else setImmediate(() => {
        void sendNotification({
          tenant_id: tenantId,
          event_type: "stage_transition_forward",
          document_id: documentId,
          recipient_user_ids: recipients,
          context: ctx,
        }).catch((e) =>
          logger.error({ err: (e as Error).message, documentId }, "reassignment notification failed"),
        );
      });
    }

    return {
      documentId,
      fromUserId: doc.assigned_user_id,
      toUserId,
      reassignmentId: Number(ins.lastInsertRowid),
    };
  });
}
