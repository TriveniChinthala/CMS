// ---------------------------------------------------------------------------
// Approver statistics for the Insights "Approvers" tab (CMS-267).
//
// An APPROVAL TRANSITION is a forward transition that either leaves a review
// stage (flagged Medical, Legal or Regulatory review, or requiring an
// e-signature) or enters a stage that issues the approval code. That covers
// workflows whose last review stage is itself the approved state (Hetero:
// Medical Content Approval -> Final Approval) and ones with a separate final
// "Approved" stage.
//
// A user HAS APPROVAL ACCESS when they hold a role that can perform an
// approval transition, by the same rules canTransition() applies: the
// transition's required role, the from-stage's owner role, or an explicit
// stage_permissions grant ('transition' or 'parallel_reviewer') on it.
//
// One APPROVAL is one approval transition performed by the user —
// parallel-review approvals included, emergency bypasses excluded (a bypass is
// an override, not an approval decision). Counts are all-time.
//
// Listed users = active users with approval access ∪ anyone who has approved
// (so an approver whose role was later removed, or who is now inactive, still
// shows their history). Access is role-based and reported for every listed user.
// Note: at a parallel stage the real gate is the assignment's reviewer role; like
// canTransition, this access check does not narrow to it.
// ---------------------------------------------------------------------------

import type { TenantDb } from "../db/pg/tenantDb.js";

/** Applies to `transitions t` joined to its from-stage `sf` and to-stage `st`. */
const APPROVAL_TRANSITION_SQL =
  "t.action_type = 'forward' AND (sf.is_medical_review = 1 OR sf.is_legal_review = 1"
  + " OR sf.is_regulatory_review = 1 OR sf.requires_esignature = 1 OR st.issues_approval_code = 1)";
const STAGE_JOINS = "JOIN stages sf ON sf.id = t.from_stage_id JOIN stages st ON st.id = t.to_stage_id";

export interface ApproverRow {
  user_id: number;
  name: string;
  email: string;
  active: boolean;
  has_approval_access: boolean;
  roles: string[];
  divisions: string[];
  approvals: number;
  /** Of `approvals`, those made while acting as someone's delegate. */
  approvals_via_delegation: number;
  last_approved_at: string | null;
}

export interface ApproverStats {
  approvers: ApproverRow[];
  /** Filter options, independent of the active filters. */
  options: {
    divisions: Array<{ id: number; name: string }>;
    users: Array<{ id: number; name: string }>;
  };
}

export interface ApproverFilters {
  divisionId?: number | null;
  /** Show only these users (empty or absent = everyone). */
  userIds?: number[];
}

// Parallel review and emergency bypass arrived in later migrations than the
// one production is on, so their columns are not on every database yet. The
// query includes their rules only where the columns exist; the schema does not
// change while the server runs, so this is looked up once per process.
let transitionColumns: Promise<{ bypass: boolean; parallel: boolean }> | null = null;
function optionalTransitionColumns(tdb: TenantDb): Promise<{ bypass: boolean; parallel: boolean }> {
  transitionColumns ??= tdb.all<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
      WHERE table_name = 'document_transitions' AND column_name IN ('is_emergency_bypass', 'parallel_assignment_id')`,
  ).then((rows) => {
    const cols = new Set(rows.map((r) => r.column_name));
    return { bypass: cols.has("is_emergency_bypass"), parallel: cols.has("parallel_assignment_id") };
  }).catch((err) => { transitionColumns = null; throw err; });
  return transitionColumns;
}

/** Role ids that can perform at least one approval transition. */
export async function approvalRoleIds(tdb: TenantDb): Promise<Set<number>> {
  const ids = new Set<number>();
  const owners = await tdb.all<{ role_id: number }>(
    `SELECT DISTINCT sf.owner_role_id AS role_id FROM transitions t ${STAGE_JOINS}
      WHERE sf.owner_role_id IS NOT NULL AND ${APPROVAL_TRANSITION_SQL}`,
  );
  const required = await tdb.all<{ role_id: number }>(
    `SELECT DISTINCT t.required_role_id AS role_id FROM transitions t ${STAGE_JOINS}
      WHERE t.required_role_id IS NOT NULL AND ${APPROVAL_TRANSITION_SQL}`,
  );
  const granted = await tdb.all<{ role_id: number }>(
    `SELECT DISTINCT sp.role_id FROM stage_permissions sp
       JOIN transitions t ON t.from_stage_id = sp.stage_id ${STAGE_JOINS}
      WHERE sp.action IN ('transition', 'parallel_reviewer') AND sp.allowed = 1 AND ${APPROVAL_TRANSITION_SQL}`,
  );
  for (const r of [...owners, ...required, ...granted]) ids.add(Number(r.role_id));
  return ids;
}

export async function getApproverStats(tdb: TenantDb, filters: ApproverFilters = {}): Promise<ApproverStats> {
  const roleIds = await approvalRoleIds(tdb);

  // Everyone holding an approver role, whatever their status: the role decides
  // has_approval_access; being active only decides whether a 0-approval user is listed.
  const accessUsers = roleIds.size === 0 ? [] : await tdb.all<{ user_id: number; active: boolean }>(
    `SELECT DISTINCT ur.user_id, CASE WHEN COALESCE(u.status, 'active') = 'active' THEN true ELSE false END AS active FROM user_roles ur
       JOIN users u ON u.id = ur.user_id
      WHERE ur.role_id IN (${[...roleIds].map(() => "?").join(",")})`,
    [...roleIds],
  );

  // Emergency bypasses are overrides, not approval decisions. And when the last
  // mandatory parallel reviewer approves, the engine writes their decision row
  // (parallel_assignment_id set) AND the stage move under the same user,
  // transition and timestamp: the decision is the approval, the move is
  // bookkeeping, so it is not counted a second time.
  const cols = await optionalTransitionColumns(tdb);
  const bypassRule = cols.bypass ? "AND dt.is_emergency_bypass = false" : "";
  const parallelRule = cols.parallel
    ? `AND NOT (dt.parallel_assignment_id IS NULL AND EXISTS (
          SELECT 1 FROM document_transitions p
           WHERE p.document_id = dt.document_id AND p.parallel_assignment_id IS NOT NULL
             AND p.performed_by = dt.performed_by AND p.transition_id = dt.transition_id
             AND p.performed_at = dt.performed_at))`
    : "";
  const counts = await tdb.all<{ user_id: number; approvals: number; via_delegation: number; last_approved_at: string | null }>(
    `SELECT dt.performed_by AS user_id, COUNT(*) AS approvals,
            SUM(CASE WHEN dt.performed_via_delegation_id IS NOT NULL THEN 1 ELSE 0 END) AS via_delegation,
            MAX(dt.performed_at) AS last_approved_at
       FROM document_transitions dt
       JOIN transitions t ON t.id = dt.transition_id ${STAGE_JOINS}
      WHERE ${APPROVAL_TRANSITION_SQL} ${bypassRule} ${parallelRule}
      GROUP BY dt.performed_by`,
  );

  const accessSet = new Set(accessUsers.map((r) => Number(r.user_id)));
  const activeAccess = new Set(accessUsers.filter((r) => r.active).map((r) => Number(r.user_id)));
  const countBy = new Map(counts.map((c) => [Number(c.user_id), c]));
  const allIds = [...new Set([...activeAccess, ...countBy.keys()])];

  const divisions = await tdb.all<{ id: number; name: string }>(
    "SELECT id, name FROM divisions WHERE status = 'active' ORDER BY name",
  );
  if (allIds.length === 0) return { approvers: [], options: { divisions, users: [] } };

  const ph = allIds.map(() => "?").join(",");
  const users = await tdb.all<{ id: number; name: string | null; display_name: string | null; email: string; status: string | null }>(
    `SELECT id, name, display_name, email, status FROM users WHERE id IN (${ph})`, allIds,
  );
  const roleRows = await tdb.all<{ user_id: number; name: string | null }>(
    `SELECT ur.user_id, r.name FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id IN (${ph})`, allIds,
  );
  const divRows = await tdb.all<{ user_id: number; division_id: number; name: string }>(
    `SELECT ud.user_id, ud.division_id, d.name FROM user_divisions ud JOIN divisions d ON d.id = ud.division_id
      WHERE ud.user_id IN (${ph})`, allIds,
  );

  const group = <T extends { user_id: number }>(rows: T[]) => {
    const m = new Map<number, T[]>();
    for (const r of rows) {
      const k = Number(r.user_id);
      const list = m.get(k);
      if (list) list.push(r); else m.set(k, [r]);
    }
    return m;
  };
  const rolesBy = group(roleRows);
  const divsBy = group(divRows);

  const all: ApproverRow[] = users.map((u) => {
    const c = countBy.get(Number(u.id));
    return {
      user_id: Number(u.id),
      name: u.display_name || u.name || u.email,
      email: u.email,
      active: (u.status ?? "active") === "active",
      has_approval_access: accessSet.has(Number(u.id)),
      roles: [...new Set((rolesBy.get(Number(u.id)) ?? []).map((r) => r.name ?? "").filter(Boolean))].sort(),
      divisions: [...new Set((divsBy.get(Number(u.id)) ?? []).map((d) => d.name))].sort(),
      approvals: Number(c?.approvals ?? 0),
      approvals_via_delegation: Number(c?.via_delegation ?? 0),
      last_approved_at: c?.last_approved_at ?? null,
    };
  });

  const userDivisionIds = new Map<number, Set<number>>();
  for (const d of divRows) {
    const k = Number(d.user_id);
    if (!userDivisionIds.has(k)) userDivisionIds.set(k, new Set());
    userDivisionIds.get(k)!.add(Number(d.division_id));
  }

  const approvers = all
    .filter((a) => !filters.userIds?.length || filters.userIds.includes(a.user_id))
    .filter((a) => filters.divisionId == null || (userDivisionIds.get(a.user_id)?.has(filters.divisionId) ?? false))
    .sort((a, b) => b.approvals - a.approvals || a.name.localeCompare(b.name));

  return {
    approvers,
    options: {
      divisions,
      users: all.map((a) => ({ id: a.user_id, name: a.name })).sort((a, b) => a.name.localeCompare(b.name)),
    },
  };
}
