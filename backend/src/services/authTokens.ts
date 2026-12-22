// ---------------------------------------------------------------------------
// One-time auth tokens: email OTP login codes + password-reset tokens.
// Pre-auth surface — uses the raw db handle (auth_tokens is deliberately NOT
// tenant-scoped; rows are keyed by user_id).
// ---------------------------------------------------------------------------
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Db } from "../db/pg/index";
import { sendRawEmail, OUTBOX_ROOT, renderAuthEventEmail } from "./notifications";
import { logger } from "../lib/logger.js";

// UTC "now" rendered as a lexically-comparable text timestamp, matching how
// expires_at / used_at are stored (PG replacement for SQLite datetime('now')).
const NOW_UTC = "to_char(now() at time zone 'utc','YYYY-MM-DD HH24:MI:SS')";

export const OTP_TTL_MINUTES = 10;
export const RESET_TTL_MINUTES = 60;
export const MAX_OTP_ATTEMPTS = 5;

export function sha256(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

export function generateOtpCode(): string {
  // 6-digit, cryptographically random, no leading-zero loss.
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
}

export function generateResetToken(): string {
  return crypto.randomBytes(32).toString("hex");
}

// In-memory request throttle: per (kind:email) — 60s cooldown, 5/hour.
const requestLog = new Map<string, number[]>();
export function throttleAuthEmail(kind: "otp" | "reset" | "mfa", email: string): boolean {
  const key = `${kind}:${email.toLowerCase()}`;
  const now = Date.now();
  const hits = (requestLog.get(key) ?? []).filter((t) => now - t < 60 * 60 * 1000);
  const blocked = hits.length >= 5 || (hits.length > 0 && now - hits[hits.length - 1] < 60 * 1000);
  if (!blocked) {
    hits.push(now);
    requestLog.set(key, hits);
  }
  return blocked;
}

export async function issueToken(
  db: Db,
  userId: number,
  kind: "otp" | "reset" | "mfa",
  rawToken: string,
  ttlMinutes: number,
): Promise<void> {
  // One live token per (user, kind): issuing a new one invalidates priors.
  await db.run("DELETE FROM auth_tokens WHERE user_id = ? AND kind = ?", [userId, kind]);
  await db.run(
    `INSERT INTO auth_tokens (user_id, kind, token_hash, expires_at)
     VALUES (?, ?, ?, to_char(now() at time zone 'utc' + make_interval(mins => ?), 'YYYY-MM-DD HH24:MI:SS'))`,
    [userId, kind, sha256(rawToken), ttlMinutes],
  );
}

export interface TokenRow {
  id: number;
  user_id: number;
  attempts: number;
}

export async function findLiveToken(
  db: Db,
  userId: number,
  kind: "otp" | "reset" | "mfa",
): Promise<TokenRow | undefined> {
  return (await db.get(
    `SELECT id, user_id, attempts FROM auth_tokens
      WHERE user_id = ? AND kind = ? AND used_at IS NULL
        AND expires_at > ${NOW_UTC}
      ORDER BY id DESC LIMIT 1`,
    [userId, kind],
  )) as TokenRow | undefined;
}

export async function tokenMatches(
  db: Db,
  tokenId: number,
  rawToken: string,
): Promise<boolean> {
  const row = (await db.get(
    "SELECT token_hash FROM auth_tokens WHERE id = ?",
    [tokenId],
  )) as { token_hash: string } | undefined;
  if (!row) return false;
  const a = Buffer.from(row.token_hash, "hex");
  const b = Buffer.from(sha256(rawToken), "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export async function findLiveResetByToken(
  db: Db,
  rawToken: string,
): Promise<{ id: number; user_id: number } | undefined> {
  return (await db.get(
    `SELECT id, user_id FROM auth_tokens
      WHERE kind = 'reset' AND token_hash = ? AND used_at IS NULL
        AND expires_at > ${NOW_UTC}
      LIMIT 1`,
    [sha256(rawToken)],
  )) as { id: number; user_id: number } | undefined;
}

// Atomically consume a live reset token: the conditional UPDATE ... RETURNING
// marks it used and returns the row in one statement, so under concurrent
// confirm requests exactly ONE caller wins (single-use guarantee).
export async function consumeLiveResetByToken(
  db: Db,
  rawToken: string,
): Promise<{ id: number; user_id: number } | undefined> {
  return (await db.get(
    `UPDATE auth_tokens SET used_at = ${NOW_UTC}
      WHERE kind = 'reset' AND token_hash = ? AND used_at IS NULL
        AND expires_at > ${NOW_UTC}
      RETURNING id, user_id`,
    [sha256(rawToken)],
  )) as { id: number; user_id: number } | undefined;
}

export async function consumeToken(db: Db, tokenId: number): Promise<void> {
  await db.run(`UPDATE auth_tokens SET used_at = ${NOW_UTC} WHERE id = ?`, [tokenId]);
}

export async function sendMfaVerificationEmail(opts: {
  to: string;
  tenantId: number;
  tenantName: string;
  code: string;
}): Promise<void> {
  const rendered = await renderAuthEventEmail({
    tenantId: opts.tenantId,
    event: "mfa_otp",
    recipientEmail: opts.to,
    ctx: {
      verification_code: opts.code,
      tenant_name: opts.tenantName,
      expires_minutes: OTP_TTL_MINUTES,
    },
  });
  await deliverAuthEmail({
    to: opts.to,
    tenantId: opts.tenantId,
    eventKey: "mfa_otp",
    subject: rendered.subject,
    html: rendered.html,
  });
}

export async function bumpAttempts(db: Db, tokenId: number): Promise<number> {
  const row = (await db.get(
    "UPDATE auth_tokens SET attempts = attempts + 1 WHERE id = ? RETURNING attempts",
    [tokenId],
  )) as { attempts: number };
  return row.attempts;
}

// ---------------------------------------------------------------------------
// Delivery: SMTP when configured; otherwise file-drop into email-outbox/auth/
// (same dev-transport convention as the notification pipeline).
// ---------------------------------------------------------------------------
export async function deliverAuthEmail(opts: {
  to: string;
  tenantId: number;
  eventKey: string;
  subject: string;
  html: string;
}): Promise<void> {
  const res = await sendRawEmail({ to: opts.to, tenantId: opts.tenantId, eventKey: opts.eventKey, subject: opts.subject, html: opts.html });
  if (res.sent) return;
  try {
    const dir = path.join(OUTBOX_ROOT, "auth");
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const safeTo = opts.to.replace(/[^a-zA-Z0-9@._-]/g, "_");
    const file = path.join(dir, `${stamp}_${safeTo}.html`);
    fs.writeFileSync(file, `<!-- subject: ${opts.subject} -->\n${opts.html}`, "utf8");
    logger.info({ to: opts.to, file }, "auth email file-dropped (SMTP not configured)");
  } catch (err) {
    logger.error({ err, to: opts.to }, "auth email delivery failed (smtp + file-drop)");
  }
}

export function authEmailShell(title: string, bodyHtml: string): string {
  return `<!DOCTYPE html><html><body style="font-family:Arial,Helvetica,sans-serif;background:#f4f5f7;padding:24px">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:8px;padding:32px">
    <h2 style="margin:0 0 16px;color:#030460;font-size:18px">${title}</h2>
    ${bodyHtml}
    <p style="margin-top:24px;font-size:12px;color:#6b7280">If you did not request this, you can safely ignore this email.</p>
  </div>
  <p style="text-align:center;font-size:11px;color:#9ca3af;margin-top:16px">Sciagen CMS</p>
</body></html>`;
}
