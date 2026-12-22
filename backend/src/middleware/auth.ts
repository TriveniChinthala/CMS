import type { Request, Response, NextFunction } from "express";
import { db } from "../db/pg/index";
import { getTenantDb } from "../db/pg/tenantDb";
import { auditRequestStore } from "../services/audit";

interface UserSnapshotRow {
  status: string;
  password_changed_at: string | null;
}

export async function requireUser(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (req.session?.userType !== "user") {
    res.status(401).json({ error: "unauthenticated" });
    return;
  }
  const tenantId = req.session.tenantId;
  const userId = req.session.userId;
  if (!tenantId || !userId) {
    res.status(401).json({ error: "no_tenant" });
    return;
  }

  // Step 22b: stale-session check. After a password change we bump
  // users.password_changed_at; sessions whose snapshot doesn't match are
  // destroyed on their next request. This is how we deliver
  // "invalidate all OTHER sessions" without a sessions table — the
  // session that performed the change updates its own snapshot inside
  // the change-password handler and stays alive on this device.
  // We also revoke the session if the user has been disabled.
  const u = (await db.get(
    "SELECT status, password_changed_at FROM users WHERE id = ?",
    [userId],
  )) as UserSnapshotRow | undefined;
  if (!u || u.status !== "active") {
    req.session.destroy(() => {
      res.status(401).json({ error: "session_revoked" });
    });
    return;
  }
  // Strict equality required: any mismatch (including session-null
  // vs db-non-null) is treated as stale. Migration 024 backfilled
  // every existing user's password_changed_at from created_at and
  // routes/auth.ts login + admin user creation set it on every new
  // row, so a null DB value is only possible for pre-migration rows
  // (none after boot). A null SESSION value can only come from a
  // session minted before Step 22b; we'd rather force one extra
  // sign-in than leave a window where stale sessions survive a
  // password change.
  const sessionStamp = req.session.passwordChangedAt ?? null;
  if (sessionStamp !== u.password_changed_at) {
    req.session.destroy(() => {
      res.status(401).json({ error: "password_changed" });
    });
    return;
  }

  req.tenantId = tenantId;
  req.tenantDb = getTenantDb(db, tenantId);
  // The shared AI client resolves credentials from trusted request context.
  // Keep it tenant-scoped for the rest of this request rather than allowing a
  // caller to choose credentials through input data.
  auditRequestStore.run({ captured: false, tenantId }, next);
}

// Step 28: Super Admin gate for the cross-tenant platform-admin module.
// Super-admin sessions carry userType="admin" + adminId (set in
// routes/auth.ts login). Unlike requireUser this is intentionally NOT
// tenant-scoped — the platform routes query across every tenant via the
// raw `db` handle, never the TenantDb wrapper.
export async function requireSuperAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (req.session?.userType !== "admin" || !req.session.adminId) {
    res.status(401).json({ error: "unauthenticated" });
    return;
  }
  const admin = (await db.get(
    "SELECT id FROM super_admins WHERE id = ?",
    [req.session.adminId],
  )) as { id: number } | undefined;
  if (!admin) {
    req.session.destroy(() => {
      res.status(401).json({ error: "session_revoked" });
    });
    return;
  }
  next();
}

// Step 22b: exported so /auth/me can reuse the same stale-session
// + status check on the user branch. Returns true and writes a 401
// response when the session is no longer valid; the caller should
// bail out in that case.
export async function rejectIfStaleUserSession(req: Request, res: Response): Promise<boolean> {
  if (req.session?.userType !== "user") return false;
  const userId = req.session.userId;
  if (!userId) return false;
  const u = (await db.get(
    "SELECT status, password_changed_at FROM users WHERE id = ?",
    [userId],
  )) as UserSnapshotRow | undefined;
  if (!u || u.status !== "active") {
    req.session.destroy(() => {
      res.status(401).json({ error: "session_revoked" });
    });
    return true;
  }
  const sessionStamp = req.session.passwordChangedAt ?? null;
  if (sessionStamp !== u.password_changed_at) {
    req.session.destroy(() => {
      res.status(401).json({ error: "password_changed" });
    });
    return true;
  }
  return false;
}
