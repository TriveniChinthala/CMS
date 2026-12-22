/**
 * Who may MANAGE a binder (as opposed to see it or file into it).
 *
 * Seeing a binder is decided by resolveBinderAccess / binderHiddenFrom in
 * services/documentBinder.ts (migration 112). Seeing is not enough to change
 * it: a view-only user must not be able to rename, move, delete, lock,
 * archive, re-scope or empty a colleague's binder. This module is the single
 * rule every mutating binder route goes through.
 *
 *   MANAGE (rename, move, delete, visibility, lock, lifecycle, filing rules,
 *   auto-file, planned slots, section/document ordering, version binding,
 *   new sections, removing or moving out other people's documents):
 *     - a tenant admin (the same direct 'tenant-admin' role as the binder
 *       visibility bypass), or
 *     - the creator of the binder or of any binder above it — so whoever owns
 *       the top-level binder manages every section in it, or
 *     - a user holding a role granted the `binders.manage` feature permission
 *       (role_permissions). Tenant admins grant it per role in
 *       Admin → Roles → Feature permissions → Binders; nothing is hardcoded
 *       to a role name, so each tenant decides which of its roles curate
 *       binders (e.g. a marketing or brand role).
 *
 *   UNLOCK ("Create Draft") is narrower: a tenant admin or the user who
 *   locked the binder. A lock freezes approved content, so lifting it is kept
 *   with the person accountable for the lock (or an admin).
 *
 *   FILE (add a document): anyone who can see the binder, provided they can
 *   read the document — checked per document by addDocumentToBinder. A user
 *   may also take back out a document they filed themselves
 *   (document_binder_members.added_by).
 *
 * Refusals are BinderValidationError("binder_forbidden"), which the binder
 * routes answer as 403 { error: "binder_forbidden", message }.
 */

import type { TenantDb } from "../db/pg/tenantDb.js";
import { hasTenantAdminRole } from "./document.js";
import { BinderValidationError, ancestorChain, getBinder, lockingBinder } from "./documentBinder.js";

/** role_permissions key granting binder management (see module header). */
export const PERM_BINDERS_MANAGE = "binders.manage";

/** True when one of the user's (direct) roles holds `binders.manage`. */
export async function hasBinderManagePermission(tdb: TenantDb, userId: number): Promise<boolean> {
  const row = await tdb.get<{ n: number }>(
    `SELECT 1 AS n FROM role_permissions rp
       JOIN user_roles ur ON ur.role_id = rp.role_id
      WHERE ur.user_id = ? AND rp.permission_key = ?
      LIMIT 1`,
    [userId, PERM_BINDERS_MANAGE],
  );
  return !!row;
}

/**
 * The caller's binder-wide rights, resolved once per request: whether they
 * manage EVERY binder (tenant admin or `binders.manage`) and whether they are
 * a tenant admin (for unlock).
 */
export interface BinderManageRights {
  userId: number;
  isAdmin: boolean;
  /** Tenant admin or a `binders.manage` holder: manages every binder they can see. */
  managesAll: boolean;
}

export async function resolveBinderManageRights(tdb: TenantDb, userId: number): Promise<BinderManageRights> {
  const isAdmin = await hasTenantAdminRole(tdb, userId);
  const managesAll = isAdmin || (await hasBinderManagePermission(tdb, userId));
  return { userId, isAdmin, managesAll };
}

/** True when the caller created `binderId` or any binder above it. */
async function ownsBinderTree(tdb: TenantDb, userId: number, binderId: number): Promise<boolean> {
  const chain = await ancestorChain(tdb, binderId);
  if (chain.length === 0) return false;
  const row = await tdb.get<{ n: number }>(
    `SELECT 1 AS n FROM document_binders WHERE id IN (${chain.map(() => "?").join(",")}) AND created_by = ? LIMIT 1`,
    [...chain, userId],
  );
  return !!row;
}

export async function canManageBinder(tdb: TenantDb, rights: BinderManageRights, binderId: number): Promise<boolean> {
  if (rights.managesAll) return true;
  return ownsBinderTree(tdb, rights.userId, binderId);
}

/**
 * Who may unlock: a tenant admin, or the user who locked the binder that
 * governs the lock (the binder itself, or — for a section — the locked
 * ancestor, so the permissions object answers sensibly on a section page).
 */
export async function canUnlockBinder(tdb: TenantDb, rights: BinderManageRights, binderId: number): Promise<boolean> {
  if (rights.isAdmin) return true;
  const governing = await lockingBinder(tdb, binderId);
  if (governing === null) return false;
  const b = await getBinder(tdb, governing);
  return !!b && b.locked_by === rights.userId;
}

const MANAGE_MESSAGE =
  "Only the binder's owner, a tenant admin or a user with the Manage Binders permission can do this.";

export async function assertCanManageBinder(tdb: TenantDb, rights: BinderManageRights, binderId: number): Promise<void> {
  // A missing binder falls through so the caller's own not-found handling answers.
  if (!(await getBinder(tdb, binderId))) return;
  if (!(await canManageBinder(tdb, rights, binderId))) {
    throw new BinderValidationError("binder_forbidden", MANAGE_MESSAGE);
  }
}

/**
 * Top-level ordering (parent null) belongs to no one binder, so only the
 * binder-wide managers (tenant admin / `binders.manage`) may change it.
 */
export async function assertCanManageParent(tdb: TenantDb, rights: BinderManageRights, parentId: number | null): Promise<void> {
  if (parentId !== null) { await assertCanManageBinder(tdb, rights, parentId); return; }
  if (!rights.managesAll) {
    throw new BinderValidationError("binder_forbidden", "Only a tenant admin or a user with the Manage Binders permission can reorder top-level binders.");
  }
}

export async function assertCanUnlockBinder(tdb: TenantDb, rights: BinderManageRights, binderId: number): Promise<void> {
  if (!(await getBinder(tdb, binderId))) return;
  if (!(await canUnlockBinder(tdb, rights, binderId))) {
    throw new BinderValidationError("binder_forbidden", "Only the user who locked this binder or a tenant admin can unlock it.");
  }
}

/**
 * Remove (or move out) one document: a binder manager, or the user who filed
 * it there. A membership that does not exist falls through (the caller answers
 * 404 / member_not_found as before).
 */
export async function assertCanRemoveMember(
  tdb: TenantDb,
  rights: BinderManageRights,
  binderId: number,
  documentId: number,
): Promise<void> {
  const member = await tdb.get<{ added_by: number }>(
    "SELECT added_by FROM document_binder_members WHERE binder_id = ? AND document_id = ?",
    [binderId, documentId],
  );
  if (!member) return;
  if (Number(member.added_by) === rights.userId) return;
  if (!(await canManageBinder(tdb, rights, binderId))) {
    throw new BinderValidationError(
      "binder_forbidden",
      "Only the user who filed this document, the binder's owner, a tenant admin or a user with the Manage Binders permission can remove it.",
    );
  }
}

/** The `permissions` object on GET /api/document-binders/:id, so the UI does not duplicate the rule. */
export interface BinderPermissions {
  can_manage: boolean;
  can_unlock: boolean;
  /** Visible binders accept filing; the lock / archive state still applies. */
  can_file: boolean;
}

export async function binderPermissionsFor(
  tdb: TenantDb,
  rights: BinderManageRights,
  binderId: number,
): Promise<BinderPermissions> {
  return {
    can_manage: await canManageBinder(tdb, rights, binderId),
    can_unlock: await canUnlockBinder(tdb, rights, binderId),
    can_file: true,
  };
}
