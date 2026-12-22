import type { TenantDb } from "../db/pg/tenantDb";

// ---------------------------------------------------------------------------
// Step 19: Workflow Delegation
//
// Personal out-of-office. When a user has an ACTIVE delegation in the current
// date window, the delegate inherits the delegator's role set for the purpose
// of:
//   1. Task routing in /api/my-tasks (delegate sees delegator's queue).
//   2. canTransition checks in performTransition (audit recorded).
//
// canRead is NOT widened by delegation. The delegate already passes canRead
// Path B (matches owner_role_id) via the borrowed roles once the document
// is open from their queue, because canRead resolves at the request boundary
// against the *effective* role set. (Verified in routes/documents.ts via
// getEffectiveRoleIds.)
//
// Anti-double-count: if a user has an ACTIVE OUTBOUND delegation, their own
// queue suppresses owner-role tasks (those are now their delegate's job).
// ---------------------------------------------------------------------------

export interface DelegationRow {
  id: number;
  tenant_id: number;
  delegator_user_id: number;
  delegate_user_id: number;
  start_date: string;
  end_date: string;
  reason: string | null;
  status: "active" | "cancelled";
  cancelled_at: string | null;
  cancelled_by: number | null;
  created_at: string;
}

export interface DelegationWithNames extends DelegationRow {
  delegator_name: string;
  delegator_email: string;
  delegate_name: string;
  delegate_email: string;
}

export type DelegationDisplayStatus = "active" | "upcoming" | "expired" | "cancelled";

export function displayStatus(d: DelegationRow, today: string): DelegationDisplayStatus {
  if (d.status === "cancelled") return "cancelled";
  if (today < d.start_date) return "upcoming";
  if (today > d.end_date) return "expired";
  return "active";
}

function todayISO(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Read helpers
// ---------------------------------------------------------------------------

export async function getOutboundForUser(
  tdb: TenantDb,
  userId: number,
): Promise<DelegationWithNames | null> {
  // Returns the user's current OUTBOUND delegation (active or upcoming,
  // not yet expired or cancelled). At most one.
  const today = todayISO();
  const row = await tdb.get<DelegationWithNames>(
    `SELECT d.*,
            (SELECT name  FROM users WHERE id = d.delegator_user_id) AS delegator_name,
            (SELECT email FROM users WHERE id = d.delegator_user_id) AS delegator_email,
            (SELECT name  FROM users WHERE id = d.delegate_user_id)  AS delegate_name,
            (SELECT email FROM users WHERE id = d.delegate_user_id)  AS delegate_email
       FROM delegations d
      WHERE d.delegator_user_id = ?
        AND d.status = 'active'
        AND d.end_date >= ?
      ORDER BY d.start_date ASC
      LIMIT 1`,
    [userId, today],
  );
  return row ?? null;
}

export async function getActiveInboundForUser(
  tdb: TenantDb,
  userId: number,
  now: Date = new Date(),
): Promise<DelegationWithNames[]> {
  const today = todayISO(now);
  return tdb.all<DelegationWithNames>(
    `SELECT d.*,
            (SELECT name  FROM users WHERE id = d.delegator_user_id) AS delegator_name,
            (SELECT email FROM users WHERE id = d.delegator_user_id) AS delegator_email,
            (SELECT name  FROM users WHERE id = d.delegate_user_id)  AS delegate_name,
            (SELECT email FROM users WHERE id = d.delegate_user_id)  AS delegate_email
       FROM delegations d
      WHERE d.delegate_user_id = ?
        AND d.status = 'active'
        AND d.start_date <= ?
        AND d.end_date   >= ?
      ORDER BY d.start_date ASC`,
    [userId, today, today],
  );
}

export async function hasActiveOutbound(
  tdb: TenantDb,
  userId: number,
  now: Date = new Date(),
): Promise<DelegationRow | null> {
  const today = todayISO(now);
  return (await tdb.get<DelegationRow>(
    `SELECT * FROM delegations
      WHERE delegator_user_id = ?
        AND status = 'active'
        AND start_date <= ?
        AND end_date   >= ?
      LIMIT 1`,
    [userId, today, today],
  )) ?? null;
}

export async function listAllForTenant(tdb: TenantDb): Promise<DelegationWithNames[]> {
  return tdb.all<DelegationWithNames>(
    `SELECT d.*,
            (SELECT name  FROM users WHERE id = d.delegator_user_id) AS delegator_name,
            (SELECT email FROM users WHERE id = d.delegator_user_id) AS delegator_email,
            (SELECT name  FROM users WHERE id = d.delegate_user_id)  AS delegate_name,
            (SELECT email FROM users WHERE id = d.delegate_user_id)  AS delegate_email
       FROM delegations d
      ORDER BY d.start_date DESC, d.id DESC`,
  );
}

export async function getById(tdb: TenantDb, id: number): Promise<DelegationWithNames | null> {
  return (await tdb.get<DelegationWithNames>(
    `SELECT d.*,
            (SELECT name  FROM users WHERE id = d.delegator_user_id) AS delegator_name,
            (SELECT email FROM users WHERE id = d.delegator_user_id) AS delegator_email,
            (SELECT name  FROM users WHERE id = d.delegate_user_id)  AS delegate_name,
            (SELECT email FROM users WHERE id = d.delegate_user_id)  AS delegate_email
       FROM delegations d
      WHERE d.id = ?`,
    [id],
  )) ?? null;
}

// ---------------------------------------------------------------------------
// Eligible delegate candidates — users who share ≥1 role with the delegator.
// ---------------------------------------------------------------------------

export interface DelegateCandidate {
  id: number;
  name: string;
  email: string;
  shared_roles: string;
}

export async function listEligibleDelegates(
  tdb: TenantDb,
  delegatorUserId: number,
): Promise<DelegateCandidate[]> {
  // Active users (not the delegator) who share at least one role.
  return tdb.all<DelegateCandidate>(
    `SELECT u.id, u.name, u.email,
            string_agg(DISTINCT CAST(r.name AS text), ',') AS shared_roles
       FROM users u
       JOIN user_roles ur ON ur.user_id = u.id
       JOIN roles r       ON r.id = ur.role_id
      WHERE u.id != ?
        AND u.status = 'active'
        AND ur.role_id IN (SELECT role_id FROM user_roles WHERE user_id = ?)
      GROUP BY u.id, u.name, u.email
      ORDER BY u.name`,
    [delegatorUserId, delegatorUserId],
  );
}

// ---------------------------------------------------------------------------
// Effective role resolution — used by canTransition + my-tasks routing.
// ---------------------------------------------------------------------------

export interface BorrowedRoles {
  delegationId: number;
  delegatorUserId: number;
  delegatorName: string;
  roleIds: number[];
}

export interface EffectiveRoles {
  ownRoleIds: number[];
  borrowed: BorrowedRoles[];
  /** Union of all role IDs the user can act with right now. */
  effectiveRoleIds: number[];
}

export async function resolveEffectiveRoles(
  tdb: TenantDb,
  userId: number,
  now: Date = new Date(),
): Promise<EffectiveRoles> {
  const own = (await tdb.all<{ role_id: number }>(
    "SELECT role_id FROM user_roles WHERE user_id = ?",
    [userId],
  )).map((r) => r.role_id);

  const inbound = await getActiveInboundForUser(tdb, userId, now);
  const borrowed: BorrowedRoles[] = [];
  const seen = new Set<number>(own);

  for (const d of inbound) {
    const roles = (await tdb.all<{ role_id: number }>(
      "SELECT role_id FROM user_roles WHERE user_id = ?",
      [d.delegator_user_id],
    )).map((r) => r.role_id);
    borrowed.push({
      delegationId: d.id,
      delegatorUserId: d.delegator_user_id,
      delegatorName: d.delegator_name,
      roleIds: roles,
    });
    for (const r of roles) seen.add(r);
  }

  return { ownRoleIds: own, borrowed, effectiveRoleIds: [...seen] };
}

// ---------------------------------------------------------------------------
// Write helpers
// ---------------------------------------------------------------------------

export class DelegationValidationError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = "DelegationValidationError";
  }
}

export interface CreateDelegationInput {
  delegateUserId: number;
  startDate: string; // ISO yyyy-mm-dd
  endDate: string;
  reason?: string | null;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export async function createDelegation(
  tdb: TenantDb,
  delegatorUserId: number,
  input: CreateDelegationInput,
  now: Date = new Date(),
): Promise<DelegationWithNames> {
  if (!ISO_DATE.test(input.startDate) || !ISO_DATE.test(input.endDate)) {
    throw new DelegationValidationError("INVALID_DATE", "start_date and end_date must be YYYY-MM-DD");
  }
  if (input.startDate > input.endDate) {
    throw new DelegationValidationError("DATE_ORDER", "start_date must be on or before end_date");
  }
  const today = todayISO(now);
  if (input.endDate < today) {
    throw new DelegationValidationError("END_IN_PAST", "end_date is in the past");
  }
  if (input.delegateUserId === delegatorUserId) {
    throw new DelegationValidationError("SELF_DELEGATE", "Cannot delegate to yourself");
  }

  // Delegate must exist, be active, and share at least one role.
  const overlap = await tdb.get<{ n: number }>(
    `SELECT COUNT(*) AS n
       FROM user_roles a
       JOIN user_roles b ON a.role_id = b.role_id
      WHERE a.user_id = ? AND b.user_id = ?`,
    [delegatorUserId, input.delegateUserId],
  );
  if (!overlap || overlap.n === 0) {
    throw new DelegationValidationError(
      "NO_ROLE_OVERLAP",
      "Delegate must share at least one role with you",
    );
  }
  const delegate = await tdb.get<{ id: number; status: string }>(
    "SELECT id, status FROM users WHERE id = ?",
    [input.delegateUserId],
  );
  if (!delegate || delegate.status !== "active") {
    throw new DelegationValidationError("DELEGATE_INACTIVE", "Delegate account is not active");
  }

  // Window-uniqueness: no other active outbound from this user whose window
  // intersects the new one. (Cancelled rows do not conflict.)
  const conflict = await tdb.get<DelegationRow>(
    `SELECT * FROM delegations
      WHERE delegator_user_id = ?
        AND status = 'active'
        AND start_date <= ?
        AND end_date   >= ?
      LIMIT 1`,
    [delegatorUserId, input.endDate, input.startDate],
  );
  if (conflict) {
    throw new DelegationValidationError(
      "WINDOW_CONFLICT",
      `An active delegation already covers ${conflict.start_date} → ${conflict.end_date}. Cancel it first.`,
    );
  }

  const r = await tdb.run(
    `INSERT INTO delegations
       (delegator_user_id, delegate_user_id, start_date, end_date, reason, status, created_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?)`,
    [
      delegatorUserId, input.delegateUserId,
      input.startDate, input.endDate,
      input.reason?.trim() || null,
      now.toISOString(),
    ],
  );
  const created = await getById(tdb, Number(r.lastInsertRowid));
  if (!created) throw new Error("delegation insert succeeded but row missing");
  return created;
}

export async function cancelDelegation(
  tdb: TenantDb,
  delegationId: number,
  cancellingUserId: number,
  now: Date = new Date(),
): Promise<DelegationWithNames> {
  const row = await getById(tdb, delegationId);
  if (!row) throw new DelegationValidationError("NOT_FOUND", "Delegation not found");
  if (row.status === "cancelled") {
    throw new DelegationValidationError("ALREADY_CANCELLED", "Delegation is already cancelled");
  }
  if (row.delegator_user_id !== cancellingUserId) {
    throw new DelegationValidationError("NOT_OWNER", "Only the delegator can cancel this delegation");
  }
  await tdb.run(
    `UPDATE delegations
        SET status = 'cancelled', cancelled_at = ?, cancelled_by = ?
      WHERE id = ?`,
    [now.toISOString(), cancellingUserId, delegationId],
  );
  return (await getById(tdb, delegationId))!;
}
