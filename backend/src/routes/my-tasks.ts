import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth";
import { resolveEffectiveRoles, hasActiveOutbound } from "../services/delegation";
import { getBrandScopeForUser, getDivisionScopeForUser, getContentTypeScopeForUser } from "../services/document";
import { computeWorkingDaysRemaining } from "../services/expiry";
import { effectiveSlaDays, PRIORITY_RANK, type Priority } from "../services/taskPriority";
import { canonicalCountryCode } from "../lib/countryCodes";

const router: IRouter = Router();

/**
 * A stage only produces a task when there is review work left to do on it.
 * Excluded:
 *   - approval-issuing stages (e.g. "Approved Promotional"): the document is
 *     already approved; their owner role exists so someone can Withdraw it,
 *     not because anything is pending. Without this, every approved document
 *     sat in the Legal & Compliance approver's My Tasks forever.
 *   - terminal stages with no outgoing transitions (Withdrawn, Cancelled).
 * Used as a predicate on alias `s` (stages).
 */
export const ACTIONABLE_STAGE_SQL = `s.issues_approval_code = 0
         AND EXISTS (SELECT 1 FROM transitions t_out WHERE t_out.from_stage_id = s.id)`;

router.use(requireUser);

// ---------------------------------------------------------------------------
// GET /api/my-tasks
//
// Returns documents waiting on the current user's action. A document is
// "actionable" by the user when the document's current_stage.owner_role_id
// matches one of the user's role IDs.
//
// Sort order (computed client-side from returned fields):
//   1. Overdue items (sla_remaining_hours < 0), ascending remaining (most
//      overdue first).
//   2. Within-SLA items, ascending remaining (most urgent first).
//   3. No-SLA items, descending age_in_stage_hours (oldest waiting first).
//
// Cost: 1 list query + 1 transitions query + 1 last-transition query per
// doc — fine at demo scale (<50 docs/user). Optimise via batched IN if it
// ever grows.
// ---------------------------------------------------------------------------

interface TaskRow {
  document_id: number;
  document_number: string;
  title: string;
  target_country: string | null;
  brand_id: number | null;
  division_id: number | null;
  content_type: string;
  brand_name: string | null;
  molecule_name: string | null;
  object_type_name: string | null;
  document_type_label: string | null;
  stage_id: number;
  stage_name: string;
  stage_slug: string;
  sla_days: number | null;
  // Migration 051 — priority + the stage's priority→SLA multipliers.
  priority: string;
  // AI Feature 5 — deterministic complexity rating, for queue triage. NULL
  // until a reviewer summary has been generated for the document.
  complexity_rating: string | null;
  complexity_score: number | null;
  estimated_review_minutes: number | null;
  sla_urgent_multiplier: number | null;
  sla_high_multiplier: number | null;
  stage_entered_at: string | null;
  /** Owner-role of the stage — used to decide which (if any) delegation routed this task. */
  owner_role_id: number | null;
  /** Per-person assignment (migration 064). NULL = legacy shared role queue. */
  assigned_user_id: number | null;
  assigned_user_name: string | null;
}

interface TransitionRow {
  id: number;
  from_stage_id: number;
  action_label: string;
  action_type: string;
}

interface LastTxnRow {
  actor_name: string | null;
  action_label: string;
  action_type: string;
  performed_at: string;
  comment: string | null;
}

router.get("/", async (req: Request, res: Response) => {
  const userId = req.session!.userId!;
  const tenantDb = req.tenantDb!;

  // Step 19: expand acting role set with any active inbound delegations.
  // Anti-double-count: if THIS user has an active outbound delegation, their
  // own owner-role tasks are now their delegate's responsibility — drop the
  // own-role set from THEIR view (delegate still sees them via inbound).
  const eff = await resolveEffectiveRoles(tenantDb, userId);
  const hasOutbound = (await hasActiveOutbound(tenantDb, userId)) !== null;
  // Migration 182: Approved Email reviews are document tasks like any other (they appear in the lists below);
  // the separate email review list is empty and kept only so older clients still read the field.
  const emailReviews: never[] = [];
  const visibleRoleIds = hasOutbound
    ? eff.borrowed.flatMap((b) => b.roleIds) // suppress own; keep inbound only
    : eff.effectiveRoleIds;

  // Build delegation lookup: roleId → first borrowing delegation that grants it.
  const roleToDelegation = new Map<number, { delegationId: number; delegatorName: string; delegatorUserId: number }>();
  for (const b of eff.borrowed) {
    for (const rid of b.roleIds) {
      if (!roleToDelegation.has(rid)) {
        roleToDelegation.set(rid, {
          delegationId: b.delegationId,
          delegatorName: b.delegatorName,
          delegatorUserId: b.delegatorUserId,
        });
      }
    }
  }
  // Own roles always win over borrowed for attribution.
  const ownSet = new Set(eff.ownRoleIds);

  if (visibleRoleIds.length === 0) {
    res.json({
      as_of: new Date().toISOString(),
      count: 0,
      tasks: [],
      email_reviews: emailReviews,
      acting_as_delegate_for: eff.borrowed.map((b) => ({
        delegation_id: b.delegationId,
        delegator_name: b.delegatorName,
      })),
      has_active_outbound: hasOutbound,
    });
    return;
  }

  const ph = visibleRoleIds.map(() => "?").join(",");
  const rawRows = await tenantDb.all<TaskRow>(
    `WITH ranked AS (
       SELECT
         d.id              AS document_id,
         d.document_number AS document_number,
         d.title           AS title,
         d.target_country  AS target_country,
         d.brand_id        AS brand_id,
         d.division_id     AS division_id,
         d.content_type    AS content_type,
         d.priority        AS priority,
         s.sla_urgent_multiplier AS sla_urgent_multiplier,
         s.sla_high_multiplier   AS sla_high_multiplier,
         s.id              AS stage_id,
         s.name            AS stage_name,
         s.slug            AS stage_slug,
         s.sla_days        AS sla_days,
         s.owner_role_id   AS owner_role_id,
         d.assigned_user_id AS assigned_user_id,
         (SELECT au.name FROM users au WHERE au.id = d.assigned_user_id) AS assigned_user_name,
         (SELECT b.name FROM brands b WHERE b.id = d.brand_id)         AS brand_name,
         (SELECT m.inn_name FROM molecules m WHERE m.id = d.molecule_id) AS molecule_name,
         (SELECT ot.name FROM object_types ot WHERE ot.id = d.object_type_id) AS object_type_name,
         (SELECT ct.type_label FROM content_taxonomy ct WHERE ct.id = d.document_type_id) AS document_type_label,
         ars.complexity_rating        AS complexity_rating,
         ars.complexity_score         AS complexity_score,
         ars.estimated_review_minutes AS estimated_review_minutes,
         (SELECT MAX(dt.performed_at) FROM document_transitions dt
            WHERE dt.document_id = d.id AND dt.to_stage_id = d.current_stage_id
              AND dt.parallel_assignment_id IS NULL) AS stage_entered_at
       FROM documents d
       JOIN stages s ON s.id = d.current_stage_id
       LEFT JOIN ai_review_summaries ars ON ars.document_id = d.id
       WHERE s.owner_role_id IN (${ph}) AND d.is_disabled = 0
         AND ${ACTIONABLE_STAGE_SQL}
     )
     SELECT * FROM ranked
     ORDER BY stage_entered_at IS NULL, stage_entered_at DESC, document_id DESC`,
    visibleRoleIds,
  );

  // Brand DAC: a brand-scoped user (e.g. Brand Manager) only sees tasks for
  // their assigned brands. Unrestricted users (scope === null) see all.
  const brandScope = await getBrandScopeForUser(tenantDb, userId);
  const brandRows =
    brandScope === null
      ? rawRows
      : rawRows.filter((r) => r.brand_id != null && brandScope.includes(r.brand_id));

  // Division scope (tenant-configurable): additional narrowing filter ANDed
  // with brand DAC. NULL division_id = shared "Common" = visible to everyone.
  const divisionScope = await getDivisionScopeForUser(tenantDb, userId);
  const divisionRows =
    divisionScope === null
      ? brandRows
      : brandRows.filter((r) => r.division_id == null || divisionScope.includes(r.division_id));

  // Content-type scope: narrowing filter ANDed with brand DAC and division scope.
  const contentScope = await getContentTypeScopeForUser(tenantDb, userId);
  const contentRows =
    contentScope === null
      ? divisionRows
      : divisionRows.filter((r) => contentScope.includes(r.content_type));

  // Per-person assignment (migration 064): when a document carries an
  // assignee, it is EXCLUSIVE to that person — same-role colleagues no longer
  // see it. Visible when:
  //   1. assigned to me, OR
  //   2. assigned to someone actively delegating (outbound) to me — the
  //      existing inbound-delegation rules (borrowed roles + "acting for X"
  //      tag) already route the role; this just narrows to their docs, OR
  //   3. assigned_user_id IS NULL → legacy shared role queue (fallback).
  const inboundDelegatorIds = new Set(eff.borrowed.map((b) => b.delegatorUserId));
  const rows = contentRows.filter(
    (r) =>
      r.assigned_user_id == null ||
      r.assigned_user_id === userId ||
      inboundDelegatorIds.has(r.assigned_user_id),
  );

  // Batched lookups (avoid N+1):
  //   - transitions per from_stage_id
  //   - last document_transition per document_id
  const stageIds = Array.from(new Set(rows.map((r) => r.stage_id)));
  const docIds = rows.map((r) => r.document_id);

  const transitionsByStage = new Map<number, TransitionRow[]>();
  if (stageIds.length > 0) {
    const placeholders = stageIds.map(() => "?").join(",");
    const allTransitions = await tenantDb.all<TransitionRow>(
      `SELECT id, from_stage_id, action_label, action_type
       FROM transitions
       WHERE from_stage_id IN (${placeholders})
       ORDER BY id`,
      stageIds,
    );
    for (const t of allTransitions) {
      const list = transitionsByStage.get(t.from_stage_id) ?? [];
      list.push(t);
      transitionsByStage.set(t.from_stage_id, list);
    }
  }

  const lastTxnByDoc = new Map<number, LastTxnRow>();
  if (docIds.length > 0) {
    const placeholders = docIds.map(() => "?").join(",");
    // Window-function-free: pick first per document_id ordered by performed_at desc.
    const allTxns = await tenantDb.all<LastTxnRow & { document_id: number }>(
      `SELECT
         dt.document_id  AS document_id,
         (SELECT u.name FROM users u WHERE u.id = dt.performed_by) AS actor_name,
         t.action_label  AS action_label,
         t.action_type   AS action_type,
         dt.performed_at AS performed_at,
         dt.comment      AS comment
       FROM document_transitions dt
       JOIN transitions t ON t.id = dt.transition_id
       WHERE dt.document_id IN (${placeholders})
       ORDER BY dt.document_id, dt.performed_at DESC, dt.id DESC`,
      docIds,
    );
    for (const row of allTxns) {
      if (!lastTxnByDoc.has(row.document_id)) {
        lastTxnByDoc.set(row.document_id, row);
      }
    }
  }

  const nowMs = Date.now();
  const nowDate = new Date(nowMs);
  const HOUR = 1000 * 60 * 60;

  // Stage-SLA calendars: resolve each row's target_country to a calendar id
  // and bulk-load its holidays, so the working-day SLA breach check below
  // honors configured public holidays instead of always using an empty set.
  const countryCalendarByCode = new Map<string, number>();
  {
    const calRows = await tenantDb.all<{ id: number; country_code: string }>(
      "SELECT id, country_code FROM country_calendars",
    );
    // Keyed by canonical code (M13), so "IN" documents find an "IND" calendar.
    for (const c of calRows) countryCalendarByCode.set(canonicalCountryCode(c.country_code) ?? c.country_code, c.id);
  }
  const holidaysByCalendarId = new Map<number, Set<string>>();
  {
    const calIds = Array.from(new Set(
      rows.map((r) => (r.target_country ? countryCalendarByCode.get(canonicalCountryCode(r.target_country) ?? r.target_country) : null))
          .filter((x): x is number => x != null),
    ));
    if (calIds.length > 0) {
      const ph2 = calIds.map(() => "?").join(",");
      const hRows = await tenantDb.all<{ country_calendar_id: number; holiday_date: string }>(
        `SELECT country_calendar_id, holiday_date FROM country_holidays WHERE country_calendar_id IN (${ph2})`,
        calIds,
      );
      for (const h of hRows) {
        const s = holidaysByCalendarId.get(h.country_calendar_id) ?? new Set<string>();
        s.add(h.holiday_date.slice(0, 10));
        holidaysByCalendarId.set(h.country_calendar_id, s);
      }
    }
  }

  const tasks = rows.map((r) => {
    const stageCalId = r.target_country ? (countryCalendarByCode.get(canonicalCountryCode(r.target_country) ?? r.target_country) ?? null) : null;
    const stageHolidays = stageCalId ? (holidaysByCalendarId.get(stageCalId) ?? new Set<string>()) : new Set<string>();
    const lastTxn = lastTxnByDoc.get(r.document_id) ?? null;

    const enteredAt = r.stage_entered_at ? new Date(r.stage_entered_at).getTime() : null;
    const ageHours = enteredAt != null ? Math.max(0, (nowMs - enteredAt) / HOUR) : 0;
    // Migration 051: the deadline is the stage SLA compressed by the
    // document's priority (urgent × 0.5, high × 0.75, medium/low unchanged),
    // so an urgent document is due sooner and sorts up before it is late.
    const slaDays = effectiveSlaDays(r, r.priority);
    // Calendar-hour SLA (for display + sort). Stage sla_days only — lifecycle
    // default is admin-side only, not a runtime fallback (null stage = "—").
    const slaRemaining =
      slaDays != null && enteredAt != null
        ? slaDays * 24 - ageHours
        : null;
    const isOverdue = slaRemaining != null && slaRemaining < 0;
    // Working-day SLA breach (Mon–Fri minus the document's country calendar
    // holidays, when configured) — consistent with the notifier.
    let slaBreached = false;
    if (slaDays != null && r.stage_entered_at != null) {
      const elapsed = computeWorkingDaysRemaining(
        new Date(r.stage_entered_at), nowDate, stageHolidays,
      );
      slaBreached = elapsed > slaDays;
    }

    const availableActions = (transitionsByStage.get(r.stage_id) ?? []).map((t) => ({
      transition_id: t.id,
      action_label: t.action_label,
      action_type: t.action_type,
    }));

    // Delegation attribution: if the row's owner_role_id is in user's own
    // roles, no tag. Otherwise look up which inbound delegation routed it.
    const delegated =
      r.owner_role_id != null && !ownSet.has(r.owner_role_id)
        ? roleToDelegation.get(r.owner_role_id) ?? null
        : null;

    const assignedAt = r.stage_entered_at;
    const dueAt =
      slaDays != null && enteredAt != null
        ? new Date(enteredAt + slaDays * 24 * HOUR).toISOString()
        : null;

    return {
      document_id: r.document_id,
      document_number: r.document_number,
      title: r.title,
      brand_name: r.brand_name,
      molecule_name: r.molecule_name,
      object_type_name: r.object_type_name,
      document_type_label: r.document_type_label,
      target_country: r.target_country,
      priority: r.priority,
      complexity_rating: r.complexity_rating,
      complexity_score: r.complexity_score,
      estimated_review_minutes: r.estimated_review_minutes,
      assigned_at: assignedAt,
      due_at: dueAt,
      assigned_user_id: r.assigned_user_id,
      assigned_user_name: r.assigned_user_name,
      delegated_from_user_id: delegated?.delegatorUserId ?? null,
      delegated_from_name: delegated?.delegatorName ?? null,
      delegation_id: delegated?.delegationId ?? null,
      current_stage: {
        id: r.stage_id,
        name: r.stage_name,
        slug: r.stage_slug,
        sla_days: r.sla_days,
        effective_sla_days: slaDays,
      },
      age_in_stage_hours: Math.round(ageHours * 10) / 10,
      sla_remaining_hours: slaRemaining == null ? null : Math.round(slaRemaining * 10) / 10,
      is_overdue: isOverdue,
      sla_breached: slaBreached,
      last_transition: lastTxn
        ? {
            actor_name: lastTxn.actor_name ?? "Unknown",
            action_label: lastTxn.action_label,
            action_type: lastTxn.action_type as "forward" | "send_back",
            performed_at: lastTxn.performed_at,
            comment: lastTxn.comment,
          }
        : null,
      available_actions: availableActions,
    };
  });

  // Sort: priority first (urgent > high > medium > low), then the existing
  // urgency-aware ordering — overdue first (asc remaining), then within-SLA
  // (asc remaining), then no-SLA (desc age). The existing comparator is
  // layered UNDER the new priority tiebreak rather than replaced, so within a
  // priority band the ordering people already rely on is unchanged.
  tasks.sort((a, b) => {
    const pa = PRIORITY_RANK[(a.priority as Priority)] ?? PRIORITY_RANK.medium;
    const pb = PRIORITY_RANK[(b.priority as Priority)] ?? PRIORITY_RANK.medium;
    if (pa !== pb) return pa - pb;
    const aHasSla = a.sla_remaining_hours != null;
    const bHasSla = b.sla_remaining_hours != null;
    if (aHasSla && !bHasSla) return -1;
    if (!aHasSla && bHasSla) return 1;
    if (aHasSla && bHasSla) {
      return (a.sla_remaining_hours as number) - (b.sla_remaining_hours as number);
    }
    return b.age_in_stage_hours - a.age_in_stage_hours;
  });

  // Download approvals: pending source-file requests on documents this user created.
  // Integrated here so the My Tasks page uses a single endpoint (no separate poll).
  const downloadApprovals = await tenantDb.all<{
    id: number;
    document_id: number;
    document_number: string;
    document_title: string;
    requester_id: number;
    requester_name: string;
    requester_email: string;
    requester_role: string | null;
    reason: string;
    created_at: string;
    asset_id: number | null;
    asset_file_name: string | null;
  }>(
    // CMS-74: show which file is being requested — approving now grants access
    // to one specific asset, not every source file on the document.
    `SELECT dr.id, dr.document_id, d.document_number, d.title AS document_title,
            dr.requester_id, u.name AS requester_name, u.email AS requester_email,
            (SELECT r.name FROM roles r
               JOIN user_roles ur ON ur.role_id = r.id
              WHERE ur.user_id = dr.requester_id LIMIT 1) AS requester_role,
            dr.reason, dr.created_at,
            dr.asset_id, ast.file_name AS asset_file_name
     FROM download_requests dr
     JOIN documents d ON d.id = dr.document_id
     JOIN users u ON u.id = dr.requester_id
     LEFT JOIN assets ast ON ast.id = dr.asset_id
     WHERE d.created_by = ? AND dr.status = 'pending' AND d.is_disabled = 0
     ORDER BY dr.created_at ASC`,
    [userId],
  );

  res.json({
    as_of: new Date().toISOString(),
    count: tasks.length,
    tasks,
    download_approvals: downloadApprovals,
    email_reviews: emailReviews,
    acting_as_delegate_for: eff.borrowed.map((b) => ({
      delegation_id: b.delegationId,
      delegator_name: b.delegatorName,
    })),
    has_active_outbound: hasOutbound,
  });
});

export default router;
