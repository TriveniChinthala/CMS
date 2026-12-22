// IP-aware MFA: tenant policy, enrolled methods, trusted IPs, TOTP.
// Pre-auth login uses the raw db handle with explicit tenant_id. Authenticated
// routes use TenantDb (same SQL — tenant predicate is injected).

import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import type { Request } from "express";
import type { Db } from "../db/pg/index";
import { encryptSecret, decryptSecret } from "./sso";
import {
  MAX_OTP_ATTEMPTS,
  OTP_TTL_MINUTES,
  bumpAttempts,
  consumeToken,
  findLiveToken,
  sha256,
  tokenMatches,
} from "./authTokens";

export type MfaMethod = "email_otp" | "totp" | "security_text";

export interface MfaSettings {
  enabled: boolean;
  allow_email_otp: boolean;
  allow_authenticator_app: boolean;
  allow_security_text: boolean;
  max_registered_ips: number;
  login_count_mfa_enabled: boolean;
  login_count_mfa_limit: number;
  updated_at: string | null;
}

interface MfaSettingsRow {
  enabled: number;
  allow_email_otp: number;
  allow_authenticator_app: number;
  allow_security_text: number;
  max_registered_ips: number;
  login_count_mfa_enabled: number;
  login_count_mfa_limit: number;
  updated_at: string | null;
}

const METHOD_FLAGS: Record<MfaMethod, keyof Pick<MfaSettings, "allow_email_otp" | "allow_authenticator_app" | "allow_security_text">> = {
  email_otp: "allow_email_otp",
  totp: "allow_authenticator_app",
  security_text: "allow_security_text",
};

export const MFA_METHOD_LABELS: Record<MfaMethod, string> = {
  email_otp: "Email OTP",
  totp: "Authenticator app",
  security_text: "Secret text",
};

export const SECURITY_TEXT_MIN = 8;
export const SECURITY_TEXT_MAX = 128;
const BCRYPT_COST = 10;
const TOTP_PERIOD = 30;
const TOTP_DIGITS = 6;
const TOTP_WINDOW = 1;
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function normalizeClientIp(raw: string): string {
  let ip = (raw ?? "").trim().toLowerCase();
  if (!ip) return "unknown";
  // Proxies may pass a list; the leftmost hop is the original client when
  // the chain is already trusted. clientIp() prefers Express req.ip.
  if (ip.includes(",")) ip = ip.split(",")[0]!.trim();
  // Link-local IPv6 zone id (fe80::1%eth0)
  const zone = ip.indexOf("%");
  if (zone !== -1) ip = ip.slice(0, zone);
  // "[::1]:port" or "[2001:db8::1]"
  const bracket = /^\[([^\]]+)\](?::\d+)?$/.exec(ip);
  if (bracket) ip = bracket[1]!;
  // "203.0.113.10:12345" — IPv6 has more than one colon, so skip those.
  if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(ip)) ip = ip.replace(/:\d+$/, "");
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  if (ip === "::1" || ip === "https://example.net/id/garnet") return "127.0.0.1";
  return ip || "unknown";
}

/**
 * Addresses we cannot attribute to a real client. Loopback is trustworthy
 * per user — user_registered_ips is keyed by user_id, so one account on
 * localhost does not skip MFA for anyone else.
 */
export function isUntrustworthyIp(ip: string): boolean {
  const n = normalizeClientIp(ip);
  return n === "unknown" || n === "0.0.0.0" || n === "::";
}

export function clientIp(req: Request): string {
  const forwarded = req.headers["x-forwarded-for"];
  const forwardedOne = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  const raw = (req.ip ?? req.socket?.remoteAddress ?? forwardedOne ?? "unknown").toString();
  return normalizeClientIp(raw);
}

function flagOn(v: unknown, defaultOn = false): boolean {
  if (v === undefined || v === null) return defaultOn;
  return v === true || v === 1 || v === "1";
}

/** Login Security numeric fields (limit, max IPs) — ignore booleans/strings that are not 1–50. */
export function parseBoundedInt(raw: unknown, fallback: number, min = 1, max = 50): number {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (typeof raw === "boolean") return fallback;
  const n = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

export function parseLoginCountLimit(raw: unknown, fallback = 5): number {
  return parseBoundedInt(raw, fallback, 1, 50);
}

function rowToSettings(row: MfaSettingsRow | undefined): MfaSettings {
  return {
    enabled: flagOn(row?.enabled),
    allow_email_otp: flagOn(row?.allow_email_otp, true),
    allow_authenticator_app: flagOn(row?.allow_authenticator_app),
    allow_security_text: flagOn(row?.allow_security_text),
    max_registered_ips: parseBoundedInt(row?.max_registered_ips, 10),
    login_count_mfa_enabled: flagOn(row?.login_count_mfa_enabled),
    login_count_mfa_limit: parseLoginCountLimit(row?.login_count_mfa_limit, 5),
    updated_at: row?.updated_at ?? null,
  };
}

export async function ensureMfaSettings(db: Db, tenantId: number): Promise<MfaSettings> {
  await db.run(
    `INSERT INTO tenant_mfa_settings (tenant_id) VALUES (?) ON CONFLICT DO NOTHING`,
    [tenantId],
  );
  const row = (await db.get(
    `SELECT enabled, allow_email_otp, allow_authenticator_app, allow_security_text,
            max_registered_ips, login_count_mfa_enabled, login_count_mfa_limit, updated_at
       FROM tenant_mfa_settings WHERE tenant_id = ?`,
    [tenantId],
  )) as MfaSettingsRow | undefined;
  return rowToSettings(row);
}

export async function saveMfaSettings(
  db: Db,
  tenantId: number,
  next: Omit<MfaSettings, "updated_at">,
): Promise<MfaSettings> {
  const now = new Date().toISOString();
  await db.run(
    `INSERT INTO tenant_mfa_settings
       (tenant_id, enabled, allow_email_otp, allow_authenticator_app, allow_security_text,
        max_registered_ips, login_count_mfa_enabled, login_count_mfa_limit, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (tenant_id) DO UPDATE SET
       enabled = excluded.enabled,
       allow_email_otp = excluded.allow_email_otp,
       allow_authenticator_app = excluded.allow_authenticator_app,
       allow_security_text = excluded.allow_security_text,
       max_registered_ips = excluded.max_registered_ips,
       login_count_mfa_enabled = excluded.login_count_mfa_enabled,
       login_count_mfa_limit = excluded.login_count_mfa_limit,
       updated_at = excluded.updated_at`,
    [
      tenantId,
      next.enabled ? 1 : 0,
      next.allow_email_otp ? 1 : 0,
      next.allow_authenticator_app ? 1 : 0,
      next.allow_security_text ? 1 : 0,
      next.max_registered_ips,
      next.login_count_mfa_enabled ? 1 : 0,
      next.login_count_mfa_limit,
      now,
    ],
  );
  return ensureMfaSettings(db, tenantId);
}

export function allowedMethods(settings: MfaSettings): MfaMethod[] {
  const out: MfaMethod[] = [];
  if (settings.allow_email_otp) out.push("email_otp");
  if (settings.allow_authenticator_app) out.push("totp");
  if (settings.allow_security_text) out.push("security_text");
  return out;
}

export function isMethodAllowed(settings: MfaSettings, method: MfaMethod): boolean {
  return settings[METHOD_FLAGS[method]] === true;
}

export async function enrolledMethods(
  db: Db,
  tenantId: number,
  userId: number,
): Promise<MfaMethod[]> {
  const rows = (await db.all(
    `SELECT method FROM user_mfa_methods
      WHERE tenant_id = ? AND user_id = ? AND enabled = 1 AND verified_at IS NOT NULL`,
    [tenantId, userId],
  )) as { method: MfaMethod }[];
  return rows.map((r) => r.method);
}

/** Enrolled methods that are still allowed by current tenant policy. */
export function overlappingMethods(enrolled: MfaMethod[], allowed: MfaMethod[]): MfaMethod[] {
  const allow = new Set(allowed);
  return enrolled.filter((m) => allow.has(m));
}

export async function challengeMethods(
  db: Db,
  tenantId: number,
  userId: number,
  settings: MfaSettings,
): Promise<MfaMethod[]> {
  const enrolled = await enrolledMethods(db, tenantId, userId);
  return overlappingMethods(enrolled, allowedMethods(settings));
}

/**
 * Core login rule (no DB):
 *  1. MFA off, or on with no allowed methods → skip
 *  2. No overlap between enrolled and allowed → setup (trusted IP included)
 *  3. Overlap + trusted IP + not over daily login limit → skip
 *  4. Overlap + new IP (or daily login limit reached) → challenge with overlapping methods only
 */
export function decideMfaFromState(opts: {
  enabled: boolean;
  allowed: MfaMethod[];
  enrolled: MfaMethod[];
  trustedIp: boolean;
  forceChallenge?: boolean;
}): { kind: "skip" } | { kind: "challenge"; purpose: "setup" | "challenge"; methods: MfaMethod[] } {
  if (!opts.enabled) return { kind: "skip" };
  const usable = overlappingMethods(opts.enrolled, opts.allowed);
  if (usable.length === 0) {
    if (opts.allowed.length === 0) return { kind: "skip" };
    return { kind: "challenge", purpose: "setup", methods: opts.allowed };
  }
  if (opts.trustedIp && !opts.forceChallenge) return { kind: "skip" };
  return { kind: "challenge", purpose: "challenge", methods: usable };
}

export function utcLoginDate(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/**
 * True when this known-network skip would be number (limit + 1) or later today
 * for that one user. Counts are never shared across users or the tenant.
 * `todaysCount` is this user's known-network MFA skips already completed today.
 * Example: limit 5 → that user skips on counts 0–4; count 5+ requires MFA.
 */
export function loginCountRequiresMfa(todaysCount: number, limit: number): boolean {
  const n = parseBoundedInt(todaysCount, 0, 0, Number.MAX_SAFE_INTEGER);
  const cap = parseLoginCountLimit(limit, 5);
  return n >= cap;
}

/** This user's known-network MFA skips so far today (UTC). Other users are ignored. */
export async function todaysLoginCount(
  db: Db,
  tenantId: number,
  userId: number,
  day = utcLoginDate(),
): Promise<number> {
  const row = (await db.get(
    `SELECT login_count FROM user_daily_logins
      WHERE tenant_id = ? AND user_id = ? AND login_date = ?`,
    [tenantId, userId, day],
  )) as { login_count: number } | undefined;
  return parseBoundedInt(row?.login_count, 0, 0, Number.MAX_SAFE_INTEGER);
}

export async function incrementDailyLogin(
  db: Db,
  tenantId: number,
  userId: number,
  day = utcLoginDate(),
): Promise<void> {
  await db.run(
    `INSERT INTO user_daily_logins (tenant_id, user_id, login_date, login_count)
     VALUES (?, ?, ?, 1)
     ON CONFLICT (tenant_id, user_id, login_date)
     DO UPDATE SET login_count = user_daily_logins.login_count + 1`,
    [tenantId, userId, day],
  );
}

/** Drop one user's skip counts (admin MFA reset). Does not touch other users. */
export async function resetUserDailyLogins(
  db: Db,
  tenantId: number,
  userId: number,
): Promise<void> {
  await db.run("DELETE FROM user_daily_logins WHERE tenant_id = ? AND user_id = ?", [
    tenantId,
    userId,
  ]);
}

/** Saving the daily-limit policy starts a fresh per-user skip count (does not share one counter). */
export async function resetTenantDailyLogins(db: Db, tenantId: number): Promise<void> {
  await db.run("DELETE FROM user_daily_logins WHERE tenant_id = ?", [tenantId]);
}

/** Count this user's known-network MFA skip toward their own daily limit. */
export async function recordKnownNetworkSkip(
  db: Db,
  tenantId: number,
  userId: number,
): Promise<void> {
  const settings = await ensureMfaSettings(db, tenantId);
  if (!settings.enabled || !settings.login_count_mfa_enabled) return;
  await incrementDailyLogin(db, tenantId, userId);
}

export async function isTrustedIp(
  db: Db,
  tenantId: number,
  userId: number,
  ip: string,
): Promise<boolean> {
  const n = normalizeClientIp(ip);
  if (isUntrustworthyIp(n)) return false;
  const row = await db.get(
    `SELECT id FROM user_registered_ips
      WHERE tenant_id = ? AND user_id = ? AND ip_address = ?`,
    [tenantId, userId, n],
  );
  return Boolean(row);
}

export async function touchTrustedIp(
  db: Db,
  tenantId: number,
  userId: number,
  ip: string,
): Promise<void> {
  const n = normalizeClientIp(ip);
  if (isUntrustworthyIp(n)) return;
  await db.run(
    `UPDATE user_registered_ips SET last_seen_at = ?
      WHERE tenant_id = ? AND user_id = ? AND ip_address = ?`,
    [new Date().toISOString(), tenantId, userId, n],
  );
}

export async function registerIp(
  db: Db,
  opts: {
    tenantId: number;
    userId: number;
    ip: string;
    userAgent: string | null;
    verifiedVia: MfaMethod | "first_setup";
    maxIps: number;
  },
): Promise<void> {
  const ip = normalizeClientIp(opts.ip);
  if (isUntrustworthyIp(ip)) return;
  const now = new Date().toISOString();
  const existing = await db.get(
    `SELECT id FROM user_registered_ips
      WHERE tenant_id = ? AND user_id = ? AND ip_address = ?`,
    [opts.tenantId, opts.userId, ip],
  );
  if (existing) {
    await db.run(
      `UPDATE user_registered_ips
          SET last_seen_at = ?, user_agent = COALESCE(?, user_agent), verified_via = ?
        WHERE tenant_id = ? AND user_id = ? AND ip_address = ?`,
      [now, opts.userAgent, opts.verifiedVia, opts.tenantId, opts.userId, ip],
    );
    return;
  }

  const countRow = (await db.get(
    `SELECT COUNT(*) AS n FROM user_registered_ips WHERE tenant_id = ? AND user_id = ?`,
    [opts.tenantId, opts.userId],
  )) as { n: number | string };
  const n = Number(countRow.n) || 0;
  if (n >= opts.maxIps) {
    await db.run(
      `DELETE FROM user_registered_ips
        WHERE id = (
          SELECT id FROM user_registered_ips
           WHERE tenant_id = ? AND user_id = ?
           ORDER BY last_seen_at ASC, id ASC
           LIMIT 1
        )`,
      [opts.tenantId, opts.userId],
    );
  }

  await db.run(
    `INSERT INTO user_registered_ips
       (tenant_id, user_id, ip_address, user_agent, verified_via, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [opts.tenantId, opts.userId, ip, opts.userAgent, opts.verifiedVia, now, now],
  );
}

export async function upsertMethod(
  db: Db,
  opts: {
    tenantId: number;
    userId: number;
    method: MfaMethod;
    secretEnc?: string | null;
  },
): Promise<void> {
  const now = new Date().toISOString();
  await db.run(
    `INSERT INTO user_mfa_methods (tenant_id, user_id, method, secret_enc, enabled, verified_at, created_at)
     VALUES (?, ?, ?, ?, 1, ?, ?)
     ON CONFLICT (tenant_id, user_id, method) DO UPDATE SET
       secret_enc = excluded.secret_enc,
       enabled = 1,
       verified_at = excluded.verified_at`,
    [opts.tenantId, opts.userId, opts.method, opts.secretEnc ?? null, now, now],
  );
}

export async function getMethodRow(
  db: Db,
  tenantId: number,
  userId: number,
  method: MfaMethod,
): Promise<{ secret_enc: string | null; verified_at: string | null } | undefined> {
  return (await db.get(
    `SELECT secret_enc, verified_at FROM user_mfa_methods
      WHERE tenant_id = ? AND user_id = ? AND method = ? AND enabled = 1`,
    [tenantId, userId, method],
  )) as { secret_enc: string | null; verified_at: string | null } | undefined;
}

export async function hashSecurityText(text: string): Promise<string> {
  return bcrypt.hash(text, BCRYPT_COST);
}

export async function verifySecurityText(hash: string, text: string): Promise<boolean> {
  return bcrypt.compare(text, hash);
}

export function validateSecurityText(text: string): string | null {
  if (text.length < SECURITY_TEXT_MIN) return "too_short";
  if (text.length > SECURITY_TEXT_MAX) return "too_long";
  return null;
}

// ---------------------------------------------------------------------------
// TOTP (RFC 6238, SHA-1, 30s, 6 digits) — no extra dependency.
// ---------------------------------------------------------------------------

function base32Encode(bytes: Buffer): string {
  let bits = "";
  for (const b of bytes) bits += b.toString(2).padStart(8, "0");
  let out = "";
  for (let i = 0; i + 5 <= bits.length; i += 5) {
    out += BASE32_ALPHABET[parseInt(bits.slice(i, i + 5), 2)];
  }
  return out;
}

function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/=+$/g, "").replace(/\s+/g, "");
  let bits = "";
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) continue;
    bits += idx.toString(2).padStart(5, "0");
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.slice(i, i + 8), 2));
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret(): string {
  return base32Encode(crypto.randomBytes(20));
}

export function totpOtpauthUrl(email: string, secret: string, issuer = "Sciagen CMS"): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(email)}`;
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: "SHA1",
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

function hotp(secret: Buffer, counter: number): string {
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const hmac = crypto.createHmac("sha1", secret).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const bin =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  const code = bin % 10 ** TOTP_DIGITS;
  return String(code).padStart(TOTP_DIGITS, "0");
}

export function totpNow(secretBase32: string): string {
  const key = base32Decode(secretBase32);
  const counter = Math.floor(Date.now() / 1000 / TOTP_PERIOD);
  return hotp(key, counter);
}

export function verifyTotp(secretBase32: string, code: string): boolean {
  if (!/^\d{6}$/.test(code)) return false;
  const key = base32Decode(secretBase32);
  const counter = Math.floor(Date.now() / 1000 / TOTP_PERIOD);
  const expected = Buffer.from(code);
  for (let i = -TOTP_WINDOW; i <= TOTP_WINDOW; i++) {
    const candidate = Buffer.from(hotp(key, counter + i));
    if (candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected)) {
      return true;
    }
  }
  return false;
}

export function encryptTotpSecret(plain: string): string {
  return encryptSecret(plain);
}

export function decryptTotpSecret(stored: string): string {
  return decryptSecret(stored);
}

export function parseMfaMethod(value: unknown): MfaMethod | null {
  if (value === "email_otp" || value === "totp" || value === "security_text") return value;
  return null;
}

export const ALL_MFA_METHODS: MfaMethod[] = ["email_otp", "totp", "security_text"];

export interface MfaChallengePayload {
  mfa_required: true;
  setup_required: boolean;
  methods: MfaMethod[];
  allowed_methods: MfaMethod[];
  enrolled_methods: MfaMethod[];
  mode: "single" | "multi";
  actor: "user" | "admin";
  reason: "setup" | "new_ip" | "login_count";
}

export type MfaDecision =
  | { kind: "skip" }
  | { kind: "challenge"; purpose: "setup" | "challenge"; payload: MfaChallengePayload };

export async function decideUserMfa(
  db: Db,
  tenantId: number,
  userId: number,
  ip: string,
): Promise<MfaDecision> {
  const settings = await ensureMfaSettings(db, tenantId);
  const enrolled = await enrolledMethods(db, tenantId, userId);
  const allowed = allowedMethods(settings);
  const trustedIp = await isTrustedIp(db, tenantId, userId, ip);
  let forceChallenge = false;
  // Login Security limit is the policy for every user; the skip count is this
  // user only (user_daily_logins keyed by tenant_id + user_id + UTC date).
  const limit = parseLoginCountLimit(settings.login_count_mfa_limit, 5);
  if (settings.enabled && settings.login_count_mfa_enabled && trustedIp) {
    const n = await todaysLoginCount(db, tenantId, userId);
    forceChallenge = loginCountRequiresMfa(n, limit);
  }
  const decision = decideMfaFromState({
    enabled: settings.enabled,
    allowed,
    enrolled,
    trustedIp,
    forceChallenge,
  });
  if (decision.kind === "skip") {
    if (trustedIp && settings.enabled) await touchTrustedIp(db, tenantId, userId, ip);
    return { kind: "skip" };
  }
  const reason: MfaChallengePayload["reason"] =
    decision.purpose === "setup" ? "setup" : forceChallenge && trustedIp ? "login_count" : "new_ip";
  return {
    kind: "challenge",
    purpose: decision.purpose,
    payload: {
      mfa_required: true,
      setup_required: decision.purpose === "setup",
      methods: decision.methods,
      allowed_methods: allowed,
      enrolled_methods: enrolled,
      mode: decision.methods.length > 1 ? "multi" : "single",
      actor: "user",
      reason,
    },
  };
}

export async function decideAdminMfa(_db: Db, _adminId: number, _ip: string): Promise<MfaDecision> {
  // Platform super-admins are not subject to tenant Login Security MFA.
  return { kind: "skip" };
}

export async function enrolledAdminMethods(db: Db, adminId: number): Promise<MfaMethod[]> {
  const rows = (await db.all(
    `SELECT method FROM super_admin_mfa_methods
      WHERE admin_id = ? AND enabled = 1 AND verified_at IS NOT NULL`,
    [adminId],
  )) as { method: MfaMethod }[];
  return rows.map((r) => r.method);
}

export async function isTrustedAdminIp(db: Db, adminId: number, ip: string): Promise<boolean> {
  if (isUntrustworthyIp(ip)) return false;
  const row = await db.get(
    `SELECT id FROM super_admin_registered_ips WHERE admin_id = ? AND ip_address = ?`,
    [adminId, ip],
  );
  return Boolean(row);
}

export async function touchTrustedAdminIp(db: Db, adminId: number, ip: string): Promise<void> {
  await db.run(
    `UPDATE super_admin_registered_ips SET last_seen_at = ? WHERE admin_id = ? AND ip_address = ?`,
    [new Date().toISOString(), adminId, ip],
  );
}

export async function registerAdminIp(
  db: Db,
  opts: { adminId: number; ip: string; userAgent: string | null; verifiedVia: MfaMethod | "first_setup" },
): Promise<void> {
  if (isUntrustworthyIp(opts.ip)) return;
  const now = new Date().toISOString();
  const existing = await db.get(
    `SELECT id FROM super_admin_registered_ips WHERE admin_id = ? AND ip_address = ?`,
    [opts.adminId, opts.ip],
  );
  if (existing) {
    await db.run(
      `UPDATE super_admin_registered_ips
          SET last_seen_at = ?, user_agent = COALESCE(?, user_agent), verified_via = ?
        WHERE admin_id = ? AND ip_address = ?`,
      [now, opts.userAgent, opts.verifiedVia, opts.adminId, opts.ip],
    );
    return;
  }
  await db.run(
    `INSERT INTO super_admin_registered_ips
       (admin_id, ip_address, user_agent, verified_via, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [opts.adminId, opts.ip, opts.userAgent, opts.verifiedVia, now, now],
  );
}

export async function upsertAdminMethod(
  db: Db,
  opts: { adminId: number; method: MfaMethod; secretEnc?: string | null },
): Promise<void> {
  const now = new Date().toISOString();
  await db.run(
    `INSERT INTO super_admin_mfa_methods (admin_id, method, secret_enc, enabled, verified_at, created_at)
     VALUES (?, ?, ?, 1, ?, ?)
     ON CONFLICT (admin_id, method) DO UPDATE SET
       secret_enc = excluded.secret_enc,
       enabled = 1,
       verified_at = excluded.verified_at`,
    [opts.adminId, opts.method, opts.secretEnc ?? null, now, now],
  );
}

export async function issueAdminOtp(db: Db, adminId: number, rawCode: string): Promise<void> {
  await db.run("DELETE FROM super_admin_mfa_otp WHERE admin_id = ?", [adminId]);
  await db.run(
    `INSERT INTO super_admin_mfa_otp (admin_id, token_hash, expires_at, attempts)
     VALUES (?, ?, to_char(now() at time zone 'utc' + make_interval(mins => ?), 'YYYY-MM-DD HH24:MI:SS'), 0)`,
    [adminId, sha256(rawCode), OTP_TTL_MINUTES],
  );
}

export async function verifyAdminOtp(db: Db, adminId: number, rawCode: string): Promise<boolean> {
  const row = (await db.get(
    `SELECT token_hash, attempts FROM super_admin_mfa_otp
      WHERE admin_id = ?
        AND expires_at > to_char(now() at time zone 'utc','YYYY-MM-DD HH24:MI:SS')`,
    [adminId],
  )) as { token_hash: string; attempts: number } | undefined;
  if (!row) return false;
  const a = Buffer.from(row.token_hash, "hex");
  const b = Buffer.from(sha256(rawCode), "hex");
  const match = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!match) {
    const next = row.attempts + 1;
    if (next >= MAX_OTP_ATTEMPTS) {
      await db.run("DELETE FROM super_admin_mfa_otp WHERE admin_id = ?", [adminId]);
    } else {
      await db.run("UPDATE super_admin_mfa_otp SET attempts = ? WHERE admin_id = ?", [next, adminId]);
    }
    return false;
  }
  await db.run("DELETE FROM super_admin_mfa_otp WHERE admin_id = ?", [adminId]);
  return true;
}

export async function verifyAdminMethod(
  db: Db,
  adminId: number,
  method: MfaMethod,
  codeOrText: string,
): Promise<boolean> {
  if (method === "email_otp") return verifyAdminOtp(db, adminId, codeOrText.trim());
  if (method === "totp") {
    const row = (await db.get(
      `SELECT secret_enc FROM super_admin_mfa_methods
        WHERE admin_id = ? AND method = 'totp' AND enabled = 1 AND verified_at IS NOT NULL`,
      [adminId],
    )) as { secret_enc: string | null } | undefined;
    if (!row?.secret_enc) return false;
    try {
      return verifyTotp(decryptTotpSecret(row.secret_enc), codeOrText.trim());
    } catch {
      return false;
    }
  }
  if (method === "security_text") {
    const row = (await db.get(
      `SELECT secret_enc FROM super_admin_mfa_methods
        WHERE admin_id = ? AND method = 'security_text' AND enabled = 1 AND verified_at IS NOT NULL`,
      [adminId],
    )) as { secret_enc: string | null } | undefined;
    if (!row?.secret_enc) return false;
    return verifySecurityText(row.secret_enc, codeOrText);
  }
  return false;
}

export async function verifyEnrolledMethod(
  db: Db,
  userId: number,
  tenantId: number,
  method: MfaMethod,
  codeOrText: string,
): Promise<boolean> {
  if (method === "email_otp") {
    if (!/^\d{6}$/.test(codeOrText)) return false;
    const token = await findLiveToken(db, userId, "mfa");
    if (!token) return false;
    if (!(await tokenMatches(db, token.id, codeOrText))) {
      const attempts = await bumpAttempts(db, token.id);
      if (attempts >= MAX_OTP_ATTEMPTS) await consumeToken(db, token.id);
      return false;
    }
    await consumeToken(db, token.id);
    return true;
  }
  if (method === "totp") {
    const row = await getMethodRow(db, tenantId, userId, "totp");
    if (!row?.secret_enc) return false;
    try {
      return verifyTotp(decryptTotpSecret(row.secret_enc), codeOrText);
    } catch {
      return false;
    }
  }
  if (method === "security_text") {
    const row = await getMethodRow(db, tenantId, userId, "security_text");
    if (!row?.secret_enc) return false;
    return verifySecurityText(row.secret_enc, codeOrText);
  }
  return false;
}

export function beginMfaPending(
  req: Request,
  pending: NonNullable<Request["session"]["mfaPending"]>,
): Promise<void> {
  return new Promise((resolve, reject) =>
    req.session.regenerate((e) => {
      if (e) { reject(e); return; }
      req.session.mfaPending = pending;
      resolve();
    }),
  );
}
