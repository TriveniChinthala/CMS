import bcrypt from "bcryptjs";
import type { Db } from "../db/pg/index";

export type VerifyOutcome =
  | { ok: true }
  | { ok: false; status: 400 | 401 | 429; error: string };

const WINDOW_MS = 60_000;
const LIMIT = 5;
const MAX_ENTRIES = 10_000;

interface AttemptRec {
  count: number;
  windowStart: number;
}

const attempts = new Map<string, AttemptRec>();

function sweep(now: number): void {
  if (attempts.size < MAX_ENTRIES) return;
  for (const [k, v] of attempts) {
    if (now - v.windowStart >= WINDOW_MS) attempts.delete(k);
  }
  if (attempts.size >= MAX_ENTRIES) {
    const overflow = attempts.size - Math.floor(MAX_ENTRIES * 0.9);
    let i = 0;
    for (const k of attempts.keys()) {
      if (i++ >= overflow) break;
      attempts.delete(k);
    }
  }
}

/**
 * Tenant-scoped password re-verification for the current session user.
 * Applies the same 5/min/session rate limit used by /auth/verify-password,
 * so the transition signing path is throttled identically and cannot be
 * used as an oracle bypass.
 */
export async function verifySessionPassword(
  db: Db,
  sessionId: string,
  userId: number,
  tenantId: number,
  password: string,
): Promise<VerifyOutcome> {
  if (!password) return { ok: false, status: 400, error: "password_required" };

  const now = Date.now();
  const rec = attempts.get(sessionId);
  if (rec && now - rec.windowStart < WINDOW_MS) {
    if (rec.count >= LIMIT) return { ok: false, status: 429, error: "rate_limited" };
    rec.count++;
  } else {
    attempts.set(sessionId, { count: 1, windowStart: now });
    sweep(now);
  }

  const user = (await db.get(
    "SELECT password_hash FROM users WHERE id = ? AND tenant_id = ? AND status = 'active'",
    [userId, tenantId],
  )) as { password_hash: string } | undefined;

  if (!user) return { ok: false, status: 401, error: "invalid_credentials" };

  const valid = await bcrypt.compare(password, user.password_hash);
  if (!valid) return { ok: false, status: 401, error: "invalid_credentials" };

  return { ok: true };
}

/**
 * Super-admin password re-verification. Same 5/min/session rate limit as
 * tenant verify so the email-config unlock path cannot be used as an oracle.
 */
export async function verifySuperAdminPassword(
  db: Db,
  sessionId: string,
  adminId: number,
  password: string,
): Promise<VerifyOutcome> {
  if (!password) return { ok: false, status: 400, error: "password_required" };

  const now = Date.now();
  const rec = attempts.get(sessionId);
  if (rec && now - rec.windowStart < WINDOW_MS) {
    if (rec.count >= LIMIT) return { ok: false, status: 429, error: "rate_limited" };
    rec.count++;
  } else {
    attempts.set(sessionId, { count: 1, windowStart: now });
    sweep(now);
  }

  const admin = (await db.get(
    "SELECT password_hash FROM super_admins WHERE id = ?",
    [adminId],
  )) as { password_hash: string } | undefined;

  if (!admin) return { ok: false, status: 401, error: "invalid_credentials" };

  const valid = await bcrypt.compare(password, admin.password_hash);
  if (!valid) return { ok: false, status: 401, error: "invalid_credentials" };

  return { ok: true };
}

/** Drop the rate-limit entry for a session (call on logout). */
export function clearPasswordVerificationAttempts(sessionId: string): void {
  attempts.delete(sessionId);
}
