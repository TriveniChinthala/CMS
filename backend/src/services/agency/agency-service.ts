/**
 * Agency Collaboration Portal — Innovation Feature 7.
 *
 * ===========================================================================
 * THIS FILE IS A TRUST BOUNDARY. Read the whole header before changing it.
 * ===========================================================================
 *
 * An agency user is an EXTERNAL, non-employee collaborator. They must be
 * structurally incapable of seeing anything beyond what is explicitly assigned
 * to their agency. The failure mode is not "a bug" — it is one client's
 * unreleased promotional material shown to a different agency, or a contractor
 * inside internal MLR review data.
 *
 * The design rests on four things, in order of how much they matter:
 *
 *  1. DEFAULT DENY ON THE WHOLE INTERNAL API.
 *     middleware/blockAgencyUsers.ts refuses an agency user on every route
 *     except an explicit allowlist. That is one check in one place, rather
 *     than a permission check bolted onto each of dozens of internal routes
 *     where a single forgotten one is a leak.
 *
 *  2. A DEDICATED, PRE-FILTERED ROUTER.
 *     routes/portal/agency.ts. Every route there starts from "what is this
 *     agency assigned to" — it never begins from a client-supplied id and then
 *     tries to prove access. Follows the precedent of routes/dam/portal.ts.
 *
 *  3. PER-REQUEST DB VERIFICATION.
 *     resolveAgencyContext() re-reads, from the database, on EVERY request:
 *       (a) the user holds the `agency_external` role,
 *       (b) they have an agency_users row naming exactly one agency,
 *       (c) that agency is active.
 *     No agency id is ever taken from the client. assertDocumentAssigned()
 *     then proves (d) the target document has a live agency_assignments row
 *     for that exact agency.
 *
 *  4. NO WORKFLOW AUTHORITY, BY CONSTRUCTION.
 *     canTransition() in services/document.ts authorises on
 *     (A) transition.required_role_id, (B) fromStage.owner_role_id, or
 *     (C) a stage_permissions grant. The `agency_external` role is seeded with
 *     none of the three and must never be given any, so it cannot satisfy
 *     canTransition even by a role-name coincidence. Asserted in
 *     tests/agencyPortal.test.ts.
 *
 * -------------------------------------------------------------------------
 * WHY "SUBMIT FOR REVIEW" DOES NOT PERFORM A WORKFLOW TRANSITION
 * -------------------------------------------------------------------------
 * The feature spec asked for submit to "trigger the real transition the
 * assignment's document is waiting on". It cannot, and must not:
 *
 *   * By point 4 above there is deliberately NO stage an agency user is
 *     authorised to act from. A submit that transitioned would either need
 *     the agency role to hold a stage grant — contradicting the security
 *     requirement — or would have to run the transition under an internal
 *     user's identity, forging an actor in a 21 CFR Part 11 immutable trail.
 *     Neither is acceptable.
 *
 *   * So submit records the handover on the ASSIGNMENT (status='submitted',
 *     submission_count++, last_submitted_at) and notifies the internal team.
 *     The internal reviewer then performs the real transition through the
 *     existing machinery, signing it with their own identity — which is what
 *     the Part 11 record is supposed to say anyway.
 *
 * This is the closest working alternative to the spec, and the divergence is
 * deliberate rather than an oversight.
 */

import bcrypt from "bcryptjs";
import type { Db } from "../../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../../db/pg/tenantDb.js";
import { logger } from "../../lib/logger.js";
import { computeWorkingDaysRemaining } from "../expiry.js";
import { parseStamp, mean, monthStart, monthEnd, dateKey } from "../analytics/velocity-engine.js";

export const AGENCY_ROLE_SLUG = "agency_external";
const BCRYPT_COST = 12;

export class AgencyError extends Error {
  readonly code: string;
  constructor(code: string, message?: string) {
    super(message ?? code);
    this.code = code;
    this.name = "AgencyError";
  }
}

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

export interface AgencyContext {
  userId: number;
  agencyId: number;
  agencyName: string;
  agencyCode: string;
  agencyRole: "contributor" | "lead";
  brandsAuthorized: number[];
}

/**
 * Is this user an agency user at all? Used by the default-deny middleware, so
 * it is deliberately the cheapest possible check and never throws.
 *
 * Requires BOTH the role and the link row. Either alone is not enough: a role
 * with no link has no agency to scope to, and a link with no role means an
 * administrator has half-revoked the account.
 */
export async function isAgencyUser(db: Db, tenantId: number, userId: number): Promise<boolean> {
  try {
    const tdb = getTenantDb(db, tenantId);
    const row = await tdb.get<{ n: number }>(
      `SELECT 1 AS n
         FROM agency_users au
         JOIN user_roles ur ON ur.user_id = au.user_id
         JOIN roles r ON r.id = ur.role_id
        WHERE au.user_id = ? AND r.slug = ?
        LIMIT 1`,
      [userId, AGENCY_ROLE_SLUG],
    );
    return row != null;
  } catch (e) {
    // FAIL CLOSED. If we cannot determine whether this is an agency user, the
    // safe answer for a default-deny gate is "yes, treat them as restricted".
    logger.error(
      { err: (e as Error).message, userId, tenantId },
      "agency: isAgencyUser check failed — failing closed",
    );
    return true;
  }
}

/**
 * The full agency identity for a request. Re-read from the database EVERY
 * time; nothing about the agency is ever trusted from the session or the
 * client. Throws AgencyError when the user is not a valid, active agency user.
 */
export async function resolveAgencyContext(
  tdb: TenantDb,
  userId: number,
): Promise<AgencyContext> {
  // (a) the agency_external role, (b) the agency_users link, (c) active agency
  // — all three in one query so no branch can be skipped.
  const row = await tdb.get<{
    agency_id: number; name: string; agency_code: string;
    agency_role: "contributor" | "lead"; is_active: boolean; brands_authorized: unknown;
  }>(
    `SELECT a.id AS agency_id, a.name, a.agency_code, au.agency_role,
            a.is_active, a.brands_authorized
       FROM agency_users au
       JOIN agency_accounts a ON a.id = au.agency_id
       JOIN user_roles ur ON ur.user_id = au.user_id
       JOIN roles r ON r.id = ur.role_id
      WHERE au.user_id = ? AND r.slug = ?
      LIMIT 1`,
    [userId, AGENCY_ROLE_SLUG],
  );
  if (!row) throw new AgencyError("not_an_agency_user");
  if (!row.is_active) throw new AgencyError("agency_inactive");

  return {
    userId,
    agencyId: row.agency_id,
    agencyName: row.name,
    agencyCode: row.agency_code,
    agencyRole: row.agency_role,
    brandsAuthorized: parseIdList(row.brands_authorized),
  };
}

function parseIdList(raw: unknown): number[] {
  if (raw == null) return [];
  const arr = typeof raw === "string" ? safeParse(raw) : raw;
  if (!Array.isArray(arr)) return [];
  return arr.map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0);
}

function safeParse(s: string): unknown {
  try { return JSON.parse(s); } catch { return null; }
}

// ---------------------------------------------------------------------------
// Document access — the single gate every document-scoped portal route uses
// ---------------------------------------------------------------------------

export interface AssignmentRow {
  id: number;
  agency_id: number;
  document_id: number;
  brief_summary: string | null;
  assigned_at: string;
  assigned_by: number;
  due_date: string | null;
  status: string;
  submission_count: number;
  last_submitted_at: string | null;
  feedback_summary: string | null;
}

/** Assignment statuses that still grant the agency access to the document. */
const LIVE_STATUSES = ["assigned", "in_progress", "submitted", "revision_requested", "approved"];

/**
 * Prove that `documentId` is assigned to `ctx.agencyId` and return the
 * assignment. Throws `not_found` otherwise.
 *
 * `not_found`, never `forbidden`: this codebase's convention for a resource
 * that exists but the caller may not see is a 404 (see routes/dam/portal.ts's
 * download gate, which 404s an asset outside the user's brand scope even with
 * a guessed id). Telling an external agency "that document exists but is not
 * yours" is itself a small leak — it confirms a document number belongs to a
 * competitor's campaign.
 */
export async function assertDocumentAssigned(
  tdb: TenantDb,
  ctx: AgencyContext,
  documentId: number,
): Promise<AssignmentRow> {
  const placeholders = LIVE_STATUSES.map(() => "?").join(",");
  const row = await tdb.get<AssignmentRow>(
    `SELECT id, agency_id, document_id, brief_summary, assigned_at, assigned_by,
            TO_CHAR(due_date, 'YYYY-MM-DD') AS due_date, status,
            submission_count, last_submitted_at, feedback_summary
       FROM agency_assignments
      WHERE document_id = ? AND agency_id = ? AND status IN (${placeholders})`,
    [documentId, ctx.agencyId, ...LIVE_STATUSES],
  );
  if (!row) throw new AgencyError("not_found");
  return row;
}

// ---------------------------------------------------------------------------
// Portal reads
// ---------------------------------------------------------------------------

export interface PortalAssignment {
  assignment_id: number;
  document_id: number;
  document_number: string;
  title: string;
  brand_name: string | null;
  content_type_label: string | null;
  brief_summary: string | null;
  due_date: string | null;
  status: string;
  submission_count: number;
  last_submitted_at: string | null;
  feedback_summary: string | null;
  assigned_at: string;
  current_stage_name: string | null;
  asset_count: number;
}

/**
 * Every assignment for this agency. The query STARTS from agency_assignments
 * filtered to the caller's agency — the document table is joined onto that,
 * never the other way round, so there is no shape of this query that can
 * return a document the agency was not assigned.
 */
export async function listMyAssignments(
  tdb: TenantDb,
  ctx: AgencyContext,
): Promise<PortalAssignment[]> {
  return tdb.all<PortalAssignment>(
    `SELECT aa.id AS assignment_id, aa.document_id, d.document_number, d.title,
            aa.brief_summary, TO_CHAR(aa.due_date, 'YYYY-MM-DD') AS due_date,
            aa.status, aa.submission_count, aa.last_submitted_at, aa.feedback_summary,
            aa.assigned_at,
            (SELECT b.name FROM brands b WHERE b.id = d.brand_id) AS brand_name,
            (SELECT ct.type_label FROM content_taxonomy ct WHERE ct.id = d.document_type_id) AS content_type_label,
            (SELECT s.name FROM stages s WHERE s.id = d.current_stage_id) AS current_stage_name,
            (SELECT COUNT(*) FROM assets a WHERE a.document_id = d.id AND a.deleted_at IS NULL) AS asset_count
       FROM agency_assignments aa
       JOIN documents d ON d.id = aa.document_id
      WHERE aa.agency_id = ? AND aa.status != 'cancelled'
      ORDER BY aa.due_date NULLS LAST, aa.assigned_at DESC`,
    [ctx.agencyId],
  );
}

export interface PortalDocument {
  document_id: number;
  document_number: string;
  title: string;
  brand_name: string | null;
  content_type_label: string | null;
  target_country: string | null;
  current_stage_name: string | null;
  assignment: AssignmentRow;
  assets: Array<{
    id: number; file_name: string; mime_type: string; file_size: number;
    version: string; uploaded_at: string | null;
  }>;
}

/**
 * The restricted document view.
 *
 * Deliberately a HAND-PICKED column list, not `SELECT *`. The internal
 * documents row carries compliance risk scores, SLA state, division and
 * lifecycle internals, assignee identity and legal-hold flags — none of which
 * an external agency has any business seeing. A future column added to
 * `documents` is therefore invisible here by default, which is the correct
 * failure mode for an external surface.
 */
export async function getPortalDocument(
  tdb: TenantDb,
  ctx: AgencyContext,
  documentId: number,
): Promise<PortalDocument> {
  const assignment = await assertDocumentAssigned(tdb, ctx, documentId);

  const doc = await tdb.get<{
    id: number; document_number: string; title: string; target_country: string | null;
    brand_name: string | null; content_type_label: string | null; current_stage_name: string | null;
  }>(
    `SELECT d.id, d.document_number, d.title, d.target_country,
            (SELECT b.name FROM brands b WHERE b.id = d.brand_id) AS brand_name,
            (SELECT ct.type_label FROM content_taxonomy ct WHERE ct.id = d.document_type_id) AS content_type_label,
            (SELECT s.name FROM stages s WHERE s.id = d.current_stage_id) AS current_stage_name
       FROM documents d WHERE d.id = ?`,
    [documentId],
  );
  if (!doc) throw new AgencyError("not_found");

  const assets = await tdb.all<{
    id: number; file_name: string; mime_type: string; file_size: number;
    version_major: number; version_minor: number; uploaded_at: string | null;
  }>(
    `SELECT id, file_name, mime_type, file_size, version_major, version_minor, uploaded_at
       FROM assets WHERE document_id = ? AND deleted_at IS NULL
      ORDER BY id DESC`,
    [documentId],
  );

  return {
    document_id: doc.id,
    document_number: doc.document_number,
    title: doc.title,
    brand_name: doc.brand_name,
    content_type_label: doc.content_type_label,
    target_country: doc.target_country,
    current_stage_name: doc.current_stage_name,
    assignment,
    assets: assets.map((a) => ({
      id: a.id,
      file_name: a.file_name,
      mime_type: a.mime_type,
      file_size: a.file_size,
      version: `${a.version_major}.${a.version_minor}`,
      uploaded_at: a.uploaded_at,
    })),
  };
}

export interface PortalAnnotation {
  id: number;
  asset_id: number;
  page: number;
  comment: string;
  status: string;
  author_name: string | null;
  created_at: string | null;
  resolved_at: string | null;
}

/** Read-only annotations on the assignment's assets. */
export async function listPortalAnnotations(
  tdb: TenantDb,
  ctx: AgencyContext,
  documentId: number,
): Promise<PortalAnnotation[]> {
  await assertDocumentAssigned(tdb, ctx, documentId);
  return tdb.all<PortalAnnotation>(
    `SELECT an.id, an.asset_id, an.page, an.comment, an.status, an.created_at, an.resolved_at,
            (SELECT COALESCE(u.display_name, u.name, u.email) FROM users u WHERE u.id = an.author_id) AS author_name
       FROM annotations an
       JOIN assets a ON a.id = an.asset_id
      WHERE a.document_id = ? AND a.deleted_at IS NULL
      ORDER BY an.asset_id, an.page, an.id`,
    [documentId],
  );
}

export interface PortalComment {
  id: number;
  body: string;
  author_name: string | null;
  is_mine: boolean;
  created_at: string;
}

export async function listPortalComments(
  tdb: TenantDb,
  ctx: AgencyContext,
  documentId: number,
): Promise<PortalComment[]> {
  await assertDocumentAssigned(tdb, ctx, documentId);
  const rows = await tdb.all<{ id: number; body: string; user_id: number; author_name: string | null; created_at: string }>(
    `SELECT c.id, c.body, c.user_id, c.created_at,
            (SELECT COALESCE(u.display_name, u.name, u.email) FROM users u WHERE u.id = c.user_id) AS author_name
       FROM document_comments c
      WHERE c.document_id = ?
      ORDER BY c.created_at ASC, c.id ASC`,
    [documentId],
  );
  return rows.map((r) => ({
    id: r.id,
    body: r.body,
    author_name: r.author_name,
    is_mine: r.user_id === ctx.userId,
    created_at: r.created_at,
  }));
}

export async function addPortalComment(
  tdb: TenantDb,
  ctx: AgencyContext,
  documentId: number,
  body: string,
): Promise<{ id: number }> {
  await assertDocumentAssigned(tdb, ctx, documentId);
  const text = body.trim();
  if (!text) throw new AgencyError("empty_comment");
  if (text.length > 5000) throw new AgencyError("comment_too_long");
  // mentions_json stays empty: @-mentioning internal staff would let an
  // external user enumerate the internal user directory by trial and error.
  const result = await tdb.run(
    "INSERT INTO document_comments (document_id, user_id, body, mentions_json) VALUES (?, ?, ?, '[]')",
    [documentId, ctx.userId, text],
  );
  return { id: Number(result.lastInsertRowid) };
}

// ---------------------------------------------------------------------------
// Submit
// ---------------------------------------------------------------------------

export interface SubmitResult {
  assignment_id: number;
  status: string;
  submission_count: number;
  last_submitted_at: string | null;
}

/**
 * Hand the work back to the internal team.
 *
 * Records the handover on the assignment only — it does NOT perform a workflow
 * transition. See this file's header for why that is deliberate and not an
 * omission.
 */
export async function submitAssignment(
  tdb: TenantDb,
  ctx: AgencyContext,
  documentId: number,
): Promise<SubmitResult> {
  const assignment = await assertDocumentAssigned(tdb, ctx, documentId);
  if (assignment.status === "approved") throw new AgencyError("already_approved");
  if (assignment.status === "submitted") throw new AgencyError("already_submitted");

  const updated = await tdb.get<SubmitResult>(
    `UPDATE agency_assignments
        SET status = 'submitted',
            submission_count = submission_count + 1,
            last_submitted_at = now()
      WHERE id = ?
      RETURNING id AS assignment_id, status, submission_count, last_submitted_at`,
    [assignment.id],
  );
  return updated!;
}

// ---------------------------------------------------------------------------
// Admin: agencies, users, assignments
// ---------------------------------------------------------------------------

export interface AgencyAccountRow {
  id: number;
  name: string;
  agency_code: string;
  primary_contact_name: string | null;
  primary_contact_email: string | null;
  is_active: boolean;
  brands_authorized: unknown;
  created_at: string;
  user_count?: number;
  assignment_count?: number;
}

export async function listAgencies(tdb: TenantDb): Promise<AgencyAccountRow[]> {
  return tdb.all<AgencyAccountRow>(
    `SELECT a.id, a.name, a.agency_code, a.primary_contact_name, a.primary_contact_email,
            a.is_active, a.brands_authorized, a.created_at,
            (SELECT COUNT(*) FROM agency_users au WHERE au.agency_id = a.id) AS user_count,
            (SELECT COUNT(*) FROM agency_assignments aa WHERE aa.agency_id = a.id AND aa.status != 'cancelled') AS assignment_count
       FROM agency_accounts a
      ORDER BY a.name`,
  );
}

export async function createAgency(
  tdb: TenantDb,
  args: {
    name: string; agencyCode: string;
    primaryContactName?: string | null; primaryContactEmail?: string | null;
    brandsAuthorized?: number[];
  },
): Promise<AgencyAccountRow> {
  const code = args.agencyCode.trim().toUpperCase();
  if (!/^[A-Z0-9_-]{2,32}$/.test(code)) throw new AgencyError("invalid_agency_code");
  if (!args.name.trim()) throw new AgencyError("invalid_name");

  const dup = await tdb.get<{ id: number }>(
    "SELECT id FROM agency_accounts WHERE agency_code = ?", [code],
  );
  if (dup) throw new AgencyError("agency_code_exists");

  const row = await tdb.get<AgencyAccountRow>(
    `INSERT INTO agency_accounts
       (name, agency_code, primary_contact_name, primary_contact_email, brands_authorized)
     VALUES (?, ?, ?, ?, CAST(? AS jsonb))
     RETURNING id, name, agency_code, primary_contact_name, primary_contact_email,
               is_active, brands_authorized, created_at`,
    [
      args.name.trim(), code,
      args.primaryContactName ?? null, args.primaryContactEmail ?? null,
      JSON.stringify(args.brandsAuthorized ?? []),
    ],
  );
  return row!;
}

export async function updateAgency(
  tdb: TenantDb,
  agencyId: number,
  patch: {
    name?: string; primaryContactName?: string | null; primaryContactEmail?: string | null;
    isActive?: boolean; brandsAuthorized?: number[];
  },
): Promise<AgencyAccountRow> {
  // Built field-by-field: a parameterised comparison against a genuinely null
  // value throws "could not determine data type of parameter" on this driver,
  // and the contact fields must be clearable.
  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.name !== undefined) {
    if (!patch.name.trim()) throw new AgencyError("invalid_name");
    sets.push("name = ?"); params.push(patch.name.trim());
  }
  if (patch.primaryContactName !== undefined) {
    if (patch.primaryContactName == null) sets.push("primary_contact_name = NULL");
    else { sets.push("primary_contact_name = ?"); params.push(patch.primaryContactName); }
  }
  if (patch.primaryContactEmail !== undefined) {
    if (patch.primaryContactEmail == null) sets.push("primary_contact_email = NULL");
    else { sets.push("primary_contact_email = ?"); params.push(patch.primaryContactEmail); }
  }
  if (patch.isActive !== undefined) { sets.push("is_active = ?"); params.push(patch.isActive); }
  if (patch.brandsAuthorized !== undefined) {
    sets.push("brands_authorized = CAST(? AS jsonb)");
    params.push(JSON.stringify(patch.brandsAuthorized));
  }
  if (sets.length === 0) {
    const current = await tdb.get<AgencyAccountRow>(
      `SELECT id, name, agency_code, primary_contact_name, primary_contact_email,
              is_active, brands_authorized, created_at
         FROM agency_accounts WHERE id = ?`, [agencyId],
    );
    if (!current) throw new AgencyError("not_found");
    return current;
  }
  params.push(agencyId);
  const row = await tdb.get<AgencyAccountRow>(
    `UPDATE agency_accounts SET ${sets.join(", ")} WHERE id = ?
     RETURNING id, name, agency_code, primary_contact_name, primary_contact_email,
               is_active, brands_authorized, created_at`,
    params,
  );
  if (!row) throw new AgencyError("not_found");
  return row;
}

export interface AgencyUserRow {
  agency_user_id: number;
  user_id: number;
  email: string;
  name: string | null;
  status: string;
  agency_role: string;
  created_at: string;
}

export async function listAgencyUsers(tdb: TenantDb, agencyId: number): Promise<AgencyUserRow[]> {
  return tdb.all<AgencyUserRow>(
    `SELECT au.id AS agency_user_id, au.user_id, u.email, u.name, u.status,
            au.agency_role, au.created_at
       FROM agency_users au
       JOIN users u ON u.id = au.user_id
      WHERE au.agency_id = ?
      ORDER BY u.email`,
    [agencyId],
  );
}

/**
 * Create a real `users` row holding ONLY the agency_external role, plus the
 * agency_users link.
 *
 * The role is resolved by slug and the user is given exactly that one role.
 * There is deliberately no way through this function to hand an agency user an
 * additional internal role — that is what would let them past the default-deny
 * middleware and into the internal API.
 */
export async function createAgencyUser(
  db: Db,
  tenantId: number,
  agencyId: number,
  args: { email: string; name: string; password: string; agencyRole?: "contributor" | "lead" },
): Promise<AgencyUserRow> {
  const tdb = getTenantDb(db, tenantId);
  const agency = await tdb.get<{ id: number }>(
    "SELECT id FROM agency_accounts WHERE id = ?", [agencyId],
  );
  if (!agency) throw new AgencyError("agency_not_found");

  const email = args.email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new AgencyError("invalid_email");
  if (!args.name.trim()) throw new AgencyError("invalid_name");
  if (!args.password || args.password.length < 12) throw new AgencyError("weak_password");

  const conflict = await tdb.get<{ id: number }>(
    "SELECT id FROM users WHERE LOWER(email) = ?", [email],
  );
  if (conflict) throw new AgencyError("email_already_exists");

  const role = await tdb.get<{ id: number }>(
    "SELECT id FROM roles WHERE slug = ?", [AGENCY_ROLE_SLUG],
  );
  if (!role) throw new AgencyError("agency_role_missing");

  const hash = await bcrypt.hash(args.password, BCRYPT_COST);
  const userId = Number((await tdb.run(
    "INSERT INTO users (email, name, password_hash, status) VALUES (?, ?, ?, 'active')",
    [email, args.name.trim(), hash],
  )).lastInsertRowid);

  await tdb.run("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)", [userId, role.id]);
  await tdb.run(
    "INSERT INTO agency_users (agency_id, user_id, agency_role) VALUES (?, ?, ?)",
    [agencyId, userId, args.agencyRole ?? "contributor"],
  );

  const row = await tdb.get<AgencyUserRow>(
    `SELECT au.id AS agency_user_id, au.user_id, u.email, u.name, u.status,
            au.agency_role, au.created_at
       FROM agency_users au JOIN users u ON u.id = au.user_id
      WHERE au.user_id = ?`,
    [userId],
  );
  return row!;
}

/**
 * Revoke an agency user. Disables the `users` row as well as dropping the
 * link: removing only the link would leave a live login with no agency, which
 * the default-deny middleware would (correctly, but confusingly) still block,
 * and which no admin screen would show.
 */
export async function removeAgencyUser(
  tdb: TenantDb,
  agencyId: number,
  userId: number,
): Promise<void> {
  const link = await tdb.get<{ id: number }>(
    "SELECT id FROM agency_users WHERE agency_id = ? AND user_id = ?", [agencyId, userId],
  );
  if (!link) throw new AgencyError("not_found");
  await tdb.run("DELETE FROM agency_users WHERE id = ?", [link.id]);
  await tdb.run("UPDATE users SET status = 'disabled' WHERE id = ?", [userId]);
}

// ---------------------------------------------------------------------------
// Assignments (internal side)
// ---------------------------------------------------------------------------

export async function createAssignment(
  tdb: TenantDb,
  args: {
    agencyId: number; documentId: number; assignedBy: number;
    briefSummary?: string | null; dueDate?: string | null;
  },
): Promise<AssignmentRow> {
  const agency = await tdb.get<{ id: number; is_active: boolean; brands_authorized: unknown }>(
    "SELECT id, is_active, brands_authorized FROM agency_accounts WHERE id = ?", [args.agencyId],
  );
  if (!agency) throw new AgencyError("agency_not_found");
  if (!agency.is_active) throw new AgencyError("agency_inactive");

  const doc = await tdb.get<{ id: number; brand_id: number | null }>(
    "SELECT id, brand_id FROM documents WHERE id = ?", [args.documentId],
  );
  if (!doc) throw new AgencyError("document_not_found");

  // Coarse brand gate on top of the per-document assignment: an agency
  // restricted to certain brands cannot be handed work outside them even by a
  // mis-click. An empty list means "no brand restriction configured".
  const allowed = parseIdList(agency.brands_authorized);
  if (allowed.length > 0 && (doc.brand_id == null || !allowed.includes(doc.brand_id))) {
    throw new AgencyError("brand_not_authorized");
  }

  const dueSql = args.dueDate ? "CAST(? AS date)" : "NULL";
  const params: unknown[] = [args.agencyId, args.documentId, args.assignedBy, args.briefSummary ?? null];
  if (args.dueDate) params.push(args.dueDate);

  await tdb.run(
    `INSERT INTO agency_assignments (agency_id, document_id, assigned_by, brief_summary, due_date)
     VALUES (?, ?, ?, ?, ${dueSql})
     ON CONFLICT (agency_id, document_id) DO UPDATE SET
       brief_summary = excluded.brief_summary,
       due_date = excluded.due_date,
       assigned_by = excluded.assigned_by,
       status = CASE WHEN agency_assignments.status = 'cancelled'
                     THEN 'assigned' ELSE agency_assignments.status END`,
    params,
  );

  const row = await tdb.get<AssignmentRow>(
    `SELECT id, agency_id, document_id, brief_summary, assigned_at, assigned_by,
            TO_CHAR(due_date, 'YYYY-MM-DD') AS due_date, status,
            submission_count, last_submitted_at, feedback_summary
       FROM agency_assignments WHERE agency_id = ? AND document_id = ?`,
    [args.agencyId, args.documentId],
  );
  return row!;
}

export const INTERNAL_ASSIGNMENT_STATUSES = [
  "assigned", "in_progress", "submitted", "revision_requested", "approved", "cancelled",
];

export async function updateAssignment(
  tdb: TenantDb,
  assignmentId: number,
  patch: { status?: string; feedbackSummary?: string | null; dueDate?: string | null; briefSummary?: string | null },
): Promise<AssignmentRow> {
  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.status !== undefined) {
    if (!INTERNAL_ASSIGNMENT_STATUSES.includes(patch.status)) throw new AgencyError("invalid_status");
    sets.push("status = ?"); params.push(patch.status);
  }
  if (patch.feedbackSummary !== undefined) {
    if (patch.feedbackSummary == null) sets.push("feedback_summary = NULL");
    else { sets.push("feedback_summary = ?"); params.push(patch.feedbackSummary); }
  }
  if (patch.briefSummary !== undefined) {
    if (patch.briefSummary == null) sets.push("brief_summary = NULL");
    else { sets.push("brief_summary = ?"); params.push(patch.briefSummary); }
  }
  if (patch.dueDate !== undefined) {
    if (patch.dueDate == null) sets.push("due_date = NULL");
    else { sets.push("due_date = CAST(? AS date)"); params.push(patch.dueDate); }
  }
  if (sets.length === 0) throw new AgencyError("no_fields");
  params.push(assignmentId);

  const row = await tdb.get<AssignmentRow>(
    `UPDATE agency_assignments SET ${sets.join(", ")} WHERE id = ?
     RETURNING id, agency_id, document_id, brief_summary, assigned_at, assigned_by,
               TO_CHAR(due_date, 'YYYY-MM-DD') AS due_date, status,
               submission_count, last_submitted_at, feedback_summary`,
    params,
  );
  if (!row) throw new AgencyError("not_found");
  return row;
}

export interface AssignmentListRow extends AssignmentRow {
  agency_name: string;
  document_number: string;
  title: string;
}

export async function listAssignments(
  tdb: TenantDb,
  filter: { agencyId?: number | null; status?: string | null } = {},
): Promise<AssignmentListRow[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.agencyId != null) { where.push("aa.agency_id = ?"); params.push(filter.agencyId); }
  if (filter.status != null) { where.push("aa.status = ?"); params.push(filter.status); }
  return tdb.all<AssignmentListRow>(
    `SELECT aa.id, aa.agency_id, aa.document_id, aa.brief_summary, aa.assigned_at, aa.assigned_by,
            TO_CHAR(aa.due_date, 'YYYY-MM-DD') AS due_date, aa.status,
            aa.submission_count, aa.last_submitted_at, aa.feedback_summary,
            a.name AS agency_name, d.document_number, d.title
       FROM agency_assignments aa
       JOIN agency_accounts a ON a.id = aa.agency_id
       JOIN documents d ON d.id = aa.document_id
      ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY aa.assigned_at DESC`,
    params,
  );
}

// ---------------------------------------------------------------------------
// Performance
// ---------------------------------------------------------------------------

export interface AgencyPerformanceRow {
  agency_id: number;
  agency_name?: string;
  period_start: string;
  period_end: string;
  assignments_total: number;
  assignments_completed: number;
  on_time_rate: number | null;
  avg_revision_rounds: number | null;
  first_pass_approval_rate: number | null;
  avg_turnaround_days: number | null;
  computed_at?: string;
}

/**
 * Compute and store one agency's metrics for a period.
 *
 * Definitions, stated explicitly because each is a judgement call:
 *   on_time_rate            — of the completed assignments that HAD a due
 *                             date, the share whose last submission landed on
 *                             or before it. Assignments with no due date are
 *                             excluded rather than counted as on time.
 *   avg_revision_rounds     — mean submission_count over completed
 *                             assignments. A first-time-right job is 1.
 *   first_pass_approval_rate— share of completed assignments approved after
 *                             exactly one submission.
 *   avg_turnaround_days     — working days from assignment to last submission.
 */
export async function computeAgencyPerformance(
  db: Db,
  tenantId: number,
  agencyId: number,
  periodStart: string,
  periodEnd: string,
): Promise<AgencyPerformanceRow> {
  const tdb = getTenantDb(db, tenantId);
  const rows = await tdb.all<{
    id: number; status: string; due_date: string | null;
    assigned_at: string; last_submitted_at: string | null; submission_count: number;
  }>(
    `SELECT id, status, TO_CHAR(due_date, 'YYYY-MM-DD') AS due_date,
            assigned_at, last_submitted_at, submission_count
       FROM agency_assignments
      WHERE agency_id = ?
        AND assigned_at >= CAST(? AS date)
        AND assigned_at < CAST(? AS date) + CAST('1 day' AS interval)`,
    [agencyId, periodStart, periodEnd],
  );

  const completed = rows.filter((r) => r.status === "approved");
  const withDue = completed.filter((r) => r.due_date != null && r.last_submitted_at != null);
  const onTime = withDue.filter((r) => dateKey(r.last_submitted_at!) <= r.due_date!);
  const firstPass = completed.filter((r) => r.submission_count === 1);

  const noHolidays = new Set<string>();
  const turnarounds: number[] = [];
  for (const r of completed) {
    const start = parseStamp(r.assigned_at);
    const end = parseStamp(r.last_submitted_at);
    if (!start || !end) continue;
    const days = computeWorkingDaysRemaining(start, end, noHolidays);
    if (days >= 0) turnarounds.push(days);
  }

  const result: AgencyPerformanceRow = {
    agency_id: agencyId,
    period_start: periodStart,
    period_end: periodEnd,
    assignments_total: rows.length,
    assignments_completed: completed.length,
    on_time_rate: withDue.length === 0 ? null : round2(onTime.length / withDue.length),
    avg_revision_rounds: completed.length === 0
      ? null : mean(completed.map((r) => r.submission_count)),
    first_pass_approval_rate: completed.length === 0
      ? null : round2(firstPass.length / completed.length),
    avg_turnaround_days: mean(turnarounds),
  };

  await tdb.run(
    `INSERT INTO agency_performance
       (agency_id, period_start, period_end, assignments_total, assignments_completed,
        on_time_rate, avg_revision_rounds, first_pass_approval_rate, avg_turnaround_days)
     VALUES (?, CAST(? AS date), CAST(? AS date), ?, ?, ?, ?, ?, ?)
     ON CONFLICT (agency_id, period_start, period_end) DO UPDATE SET
       assignments_total = excluded.assignments_total,
       assignments_completed = excluded.assignments_completed,
       on_time_rate = excluded.on_time_rate,
       avg_revision_rounds = excluded.avg_revision_rounds,
       first_pass_approval_rate = excluded.first_pass_approval_rate,
       avg_turnaround_days = excluded.avg_turnaround_days,
       computed_at = now()`,
    [
      agencyId, periodStart, periodEnd, result.assignments_total, result.assignments_completed,
      result.on_time_rate, result.avg_revision_rounds,
      result.first_pass_approval_rate, result.avg_turnaround_days,
    ],
  );
  return result;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export async function listAgencyPerformance(
  tdb: TenantDb,
  agencyId?: number | null,
): Promise<AgencyPerformanceRow[]> {
  const where = agencyId != null ? "WHERE p.agency_id = ?" : "";
  const params = agencyId != null ? [agencyId] : [];
  return tdb.all<AgencyPerformanceRow>(
    `SELECT p.agency_id, a.name AS agency_name,
            TO_CHAR(p.period_start, 'YYYY-MM-DD') AS period_start,
            TO_CHAR(p.period_end, 'YYYY-MM-DD') AS period_end,
            p.assignments_total, p.assignments_completed, p.on_time_rate,
            p.avg_revision_rounds, p.first_pass_approval_rate, p.avg_turnaround_days,
            p.computed_at
       FROM agency_performance p
       JOIN agency_accounts a ON a.id = p.agency_id
      ${where}
      ORDER BY p.period_start DESC, a.name`,
    params,
  );
}

/** Monthly rollup across every tenant and agency. Called by the cron job. */
export async function computeAllAgencyPerformanceForPreviousMonth(
  db: Db,
  now: Date = new Date(),
): Promise<void> {
  const previousMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0));
  const from = monthStart(previousMonth);
  const to = monthEnd(previousMonth);
  const tenants = await db.all<{ id: number }>("SELECT id FROM tenants WHERE status = 'active'");
  for (const t of tenants) {
    try {
      const tdb = getTenantDb(db, t.id);
      const agencies = await tdb.all<{ id: number }>("SELECT id FROM agency_accounts");
      for (const a of agencies) {
        await computeAgencyPerformance(db, t.id, a.id, from, to);
      }
    } catch (e) {
      logger.error(
        { err: (e as Error).message, tenantId: t.id },
        "agency-performance: monthly rollup failed for tenant",
      );
    }
  }
}

/**
 * Idempotent per-tenant seed of the agency_external role, for tenants created
 * after migration 059 ran. Same pattern as ensureRenditionProfiles() for DAM.
 */
export async function ensureAgencyRole(db: Db): Promise<void> {
  await db.run(
    `INSERT INTO roles (tenant_id, name, slug, description, is_system)
     SELECT t.id, 'Agency (External)', ?,
            'External agency collaborator. Can only reach documents explicitly assigned to their agency, through the agency portal. Must never be granted stage permissions or stage ownership.',
            1
       FROM tenants t
      WHERE NOT EXISTS (
        SELECT 1 FROM roles r WHERE r.tenant_id = t.id AND r.slug = ?
      )`,
    [AGENCY_ROLE_SLUG, AGENCY_ROLE_SLUG],
  );
}
