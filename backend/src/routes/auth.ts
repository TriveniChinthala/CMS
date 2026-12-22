import { getAgentCapabilities } from "../services/agentStudio/permissions.js";
import { Router, type IRouter, type Request, type Response } from "express";
import bcrypt from "bcryptjs";
import { rejectIfStaleUserSession } from "../middleware/auth";
import { db } from "../db/pg/index";
import { getTenantDb } from "../db/pg/tenantDb";
import { getContentTypeScopeForUser } from "../services/document";
import { writeAudit } from "../services/audit.js";
import { logActivity } from "../services/analytics/activity-logger.js";
import { tenantLogsForMe } from "../services/logAccess";
import {
  verifySessionPassword,
  clearPasswordVerificationAttempts,
} from "../services/passwordVerification";
import {
  OTP_TTL_MINUTES,
  RESET_TTL_MINUTES,
  MAX_OTP_ATTEMPTS,
  generateOtpCode,
  generateResetToken,
  throttleAuthEmail,
  issueToken,
  findLiveToken,
  tokenMatches,
  consumeLiveResetByToken,
  consumeToken,
  bumpAttempts,
  deliverAuthEmail,
  authEmailShell,
  sendMfaVerificationEmail,
} from "../services/authTokens";
import { appOrigin } from "../services/notifications";
import { normaliseLanguage } from "../services/uiLanguage";
import { DEFAULT_MAX_UPLOAD_MB } from "../services/assetStorage";
import { crmFunctionsForTenant, getCrmOAuthSettings, isAnyCrmOAuthReady, withCrmMenuItems } from "../services/crmOAuth";
import { getTenantAnthropicSettings, isTenantAnthropicConfigured } from "../services/tenantAnthropic";
import { hasCrmEmailApproverPermission } from "../services/crmEmailApprover";
import {
  ALL_MFA_METHODS,
  beginMfaPending,
  challengeMethods,
  clientIp,
  decideAdminMfa,
  decideUserMfa,
  encryptTotpSecret,
  ensureMfaSettings,
  enrolledAdminMethods,
  generateTotpSecret,
  hashSecurityText,
  isMethodAllowed,
  issueAdminOtp,
  parseMfaMethod,
  recordKnownNetworkSkip,
  registerAdminIp,
  registerIp,
  totpOtpauthUrl,
  upsertAdminMethod,
  upsertMethod,
  validateSecurityText,
  verifyAdminMethod,
  verifyTotp,
  verifyEnrolledMethod,
  type MfaMethod,
} from "../services/mfa";

// Remember-me: extend this session's cookie from the 24h default to 30 days.
const REMEMBER_ME_MAX_AGE = 30 * 24 * 60 * 60 * 1000;

const router: IRouter = Router();

interface Tenant {
  id: number;
  name: string;
  slug: string;
  status: string;
}

interface User {
  id: number;
  tenant_id: number;
  email: string;
  password_hash: string;
  name: string;
  status: string;
  password_changed_at: string | null;
}

interface SuperAdmin {
  id: number;
  email: string;
  password_hash: string;
  name: string;
}

function parseLoginBody(
  body: unknown,
): { email: string; password: string; tenantSlug?: string; admin?: boolean; remember?: boolean } | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  if (typeof b.email !== "string" || !b.email) return null;
  if (typeof b.password !== "string" || !b.password) return null;
  if (b.tenantSlug !== undefined && typeof b.tenantSlug !== "string") return null;
  return {
    email: b.email.trim().toLowerCase(),
    password: b.password,
    tenantSlug: typeof b.tenantSlug === "string" && b.tenantSlug.trim() ? b.tenantSlug.trim() : undefined,
    admin: b.admin === true,
    remember: b.remember === true,
  };
}

// Resolve an email (+ optional tenant slug) to exactly one active tenant user.
// Mirrors the slug-less login resolution. Returns:
//  - { user }               when exactly one active-tenant match exists
//  - { ambiguous: true }    when the email exists in several active tenants and
//                           no slug was given to disambiguate
//  - {}                     when there is no match (callers answer generically)
async function resolveUserByEmail(
  email: string,
  tenantSlug?: string,
): Promise<{ user?: User & { tenant_slug: string; tenant_name: string; sso_enforced: boolean }; ambiguous?: boolean }> {
  const rows = (await db.all(
    `SELECT u.id, u.tenant_id, u.email, u.password_hash, u.name, u.status, u.password_changed_at,
              t.slug AS tenant_slug, t.name AS tenant_name,
              CASE
              WHEN EXISTS (
                SELECT 1
                FROM tenant_sso_settings s
                WHERE s.tenant_id = t.id
                  AND s.enabled = 1
                  AND s.enforce = 1
                  AND COALESCE(s.issuer_url, '') <> ''
                  AND COALESCE(s.client_id, '') <> ''
                  AND COALESCE(s.client_secret_enc, '') <> ''
              )
              THEN 1
              ELSE 0
            END AS sso_enforced
        FROM users u JOIN tenants t ON t.id = u.tenant_id
        WHERE u.email = '${email}' AND t.status = 'active'`
  )) as Array<User & { tenant_slug: string; tenant_name: string; sso_enforced: number }>;
  const candidates = tenantSlug ? rows.filter((r) => r.tenant_slug === tenantSlug) : rows;
  if (candidates.length === 0) return {};
  if (candidates.length > 1) return { ambiguous: true };
  const u = candidates[0];
  return { user: { ...u, sso_enforced: u.sso_enforced === 1 } };
}

function establishUserSession(
  req: Request,
  user: User,
  tenantId: number,
  remember: boolean,
): Promise<void> {
  return new Promise<void>((resolve, reject) =>
    req.session.regenerate((e) => {
      if (e) { reject(e); return; }
      req.session.userId = user.id;
      req.session.tenantId = tenantId;
      req.session.userType = "user";
      req.session.passwordChangedAt = user.password_changed_at ?? undefined;
      if (remember) req.session.cookie.maxAge = REMEMBER_ME_MAX_AGE;
      resolve();
    }),
  );
}

async function loginResponsePayload(userId: number, tenantId: number) {
  const user = (await db.get(
    `SELECT id, email, name, display_name, avatar_path, timezone,
              default_landing, ui_language, email_notifications_enabled
         FROM users WHERE id = ?`,
    [userId],
  )) as {
    id: number; email: string; name: string; display_name: string | null;
    avatar_path: string | null; timezone: string; default_landing: string;
    ui_language: string; email_notifications_enabled: number;
  };
  const tenant = (await db.get("SELECT id, name, slug FROM tenants WHERE id = ?", [tenantId])) as {
    id: number;
    name: string;
    slug: string;
  };
  return {
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      display_name: user.display_name,
      effective_display_name: user.display_name?.trim() || user.name,
      avatar_path: user.avatar_path,
      timezone: user.timezone,
      default_landing: user.default_landing,
      ui_language: normaliseLanguage(user.ui_language),
      email_notifications_enabled: user.email_notifications_enabled === 1,
    },
    tenant,
  };
}

async function completeTenantLogin(
  req: Request,
  user: User,
  tenant: Tenant,
  remember: boolean,
  email: string,
): Promise<Record<string, unknown>> {
  await db.run("UPDATE users SET last_login_at = ? WHERE id = ?", [
    new Date().toISOString(),
    user.id,
  ]);
  await establishUserSession(req, user, tenant.id, remember);
  await auditLogin(req, "success", {
    actorId: user.id, actorType: "user", email, tenantSlug: tenant.slug, tenantId: tenant.id,
  });
  // Mission Control activity feed (Innovation Feature 6). Fire-and-forget: a
  // feed write must never be able to fail a login.
  void logActivity(db, {
    tenantId: tenant.id,
    eventType: "user_logged_in",
    actorUserId: user.id,
    eventData: { email },
  });
  return loginResponsePayload(user.id, tenant.id);
}

/** Returns a payload when MFA intercepts login; null means proceed to a full session. */
async function mfaIntercept(
  req: Request,
  user: User,
  tenant: Tenant,
  remember: boolean,
): Promise<Record<string, unknown> | null> {
  const ip = clientIp(req);
  const decision = await decideUserMfa(db, tenant.id, user.id, ip);
  if (decision.kind === "skip") return null;
  await beginMfaPending(req, {
    actor: "user",
    userId: user.id,
    tenantId: tenant.id,
    remember,
    ip,
    email: user.email,
    tenantSlug: tenant.slug,
    purpose: decision.purpose,
  });
  await writeAudit(db, {
    actorId: user.id, actorType: "user", action: "auth.mfa_challenged",
    tenantId: tenant.id,
    module: "auth",
    targetType: "user", targetId: user.id,
    after: { reason: decision.payload.reason, ip, tenant_id: tenant.id },
    ipAddress: ip, userAgent: req.get("user-agent") ?? null,
  });
  return { ...decision.payload, email: user.email };
}

function pendingOr401(req: Request, res: Response) {
  const pending = req.session.mfaPending;
  if (!pending) {
    res.status(401).json({ error: "mfa_not_pending" });
    return null;
  }
  return pending;
}

/** Re-evaluate tenant MFA policy so an admin method change mid-login becomes setup. */
async function syncTenantMfaPending(req: Request): Promise<void> {
  const pending = req.session.mfaPending;
  if (!pending || pending.actor === "admin") return;
  const decision = await decideUserMfa(db, pending.tenantId, pending.userId, pending.ip);
  if (decision.kind === "challenge" && pending.purpose !== decision.purpose) {
    pending.purpose = decision.purpose;
    req.session.mfaPending = pending;
  }
}

// Fix 5: audit login outcomes. Failures never include the password and are
// written best-effort (an audit hiccup must not turn a 401 into a 500 on the
// unauthenticated path).
async function auditLogin(
  req: Request,
  outcome: "success" | "failure",
  detail: {
    actorId?: number | null;
    actorType: "user" | "admin" | "anonymous";
    email: string;
    tenantSlug?: string;
    tenantId?: number;
    reason?: string;
  },
): Promise<void> {
  try {
    let tenantId = detail.tenantId ?? null;
    if (!tenantId && detail.tenantSlug) {
      const t = (await db.get("SELECT id FROM tenants WHERE slug = ?", [detail.tenantSlug])) as { id: number } | undefined;
      tenantId = t?.id ?? null;
    }
    await writeAudit(db, {
      actorId: detail.actorId ?? null,
      actorType: detail.actorType,
      action: outcome === "success" ? "auth.login_success" : "auth.login_failure",
      module: "auth",
      entityType: "user",
      entityLabel: detail.email,
      targetType: "user",
      targetId: detail.actorId ?? null,
      tenantId,
      after: {
        email: detail.email,
        tenant_slug: detail.tenantSlug ?? null,
        tenant_id: tenantId,
        reason: detail.reason ?? null,
      },
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
      httpMethod: "POST",
      httpPath: (req.originalUrl || req.path || "/api/auth/login").split("?")[0],
      httpStatus: outcome === "success" ? 200 : 401,
      result: outcome === "success" ? "success" : "failed",
      errorMessage: outcome === "failure" ? (detail.reason ?? "login failed") : null,
      source: "ui",
    });
  } catch (err) {
    req.log.error({ err }, "login audit write failed");
  }
}

router.post("/auth/login", async (req: Request, res: Response) => {
  const parsed = parseLoginBody(req.body);
  if (!parsed) {
    res.status(400).json({ error: "invalid_input" });
    return;
  }

  const { email, password, admin, remember } = parsed;
  let { tenantSlug } = parsed;

  try {
    // Slug-less tenant login: the email is treated as the lookup key. If the
    // email maps to exactly one active tenant, resolve the slug automatically;
    // if it exists in several tenants, ask the client for the slug; otherwise
    // fall through to the super-admin branch (legacy no-slug behaviour).
    // The admin login page sends { admin: true } to skip tenant resolution so
    // a super-admin whose email also exists as a tenant user is never
    // misrouted.
    if (!tenantSlug && !admin) {
      const matches = (await db.all(
        `SELECT t.slug, u.password_hash FROM users u
             JOIN tenants t ON t.id = u.tenant_id
            WHERE u.email = ? AND t.status = 'active'`,
        [email],
      )) as { slug: string; password_hash: string }[];
      if (matches.length === 1) {
        tenantSlug = matches[0].slug;
      } else if (matches.length > 1) {
        // Anti-enumeration: never reveal that an email exists in multiple
        // tenants to an unauthenticated caller. The ambiguity is disclosed
        // only AFTER the caller proves knowledge of the password — until
        // then every failure is the same generic invalid_credentials.
        const validSlugs: string[] = [];
        for (const m of matches) {
          if (await bcrypt.compare(password, m.password_hash)) validSlugs.push(m.slug);
        }
        if (validSlugs.length === 0) {
          await auditLogin(req, "failure", { actorType: "anonymous", email, reason: "invalid_password" });
          res.status(401).json({ error: "invalid_credentials" });
          return;
        }
        if (validSlugs.length > 1) {
          await auditLogin(req, "failure", { actorType: "anonymous", email, reason: "tenant_ambiguous" });
          res.status(409).json({ error: "tenant_ambiguous" });
          return;
        }
        tenantSlug = validSlugs[0];
      }
    }

    if (tenantSlug) {
      const tenant = (await db.get("SELECT id, name, slug, status FROM tenants WHERE slug = ?", [
        tenantSlug,
      ])) as Tenant | undefined;

      if (!tenant || tenant.status !== "active") {
        await auditLogin(req, "failure", { actorType: "anonymous", email, tenantSlug, reason: "tenant_not_found_or_inactive" });
        res.status(401).json({ error: "invalid_credentials" });
        return;
      }

      // Enforce-SSO: when the tenant mandates SSO, password login is refused
      // server-side (the login page also hides the form, but the API is the
      // authoritative gate).
      const sso = (await db.get(
        `SELECT enabled, enforce, issuer_url, client_id, client_secret_enc
           FROM tenant_sso_settings WHERE tenant_id = ?`,
        [tenant.id],
      )) as
        | { enabled: number; enforce: number; issuer_url: string; client_id: string; client_secret_enc: string }
        | undefined;
      if (
        sso && sso.enabled === 1 && sso.enforce === 1 &&
        sso.issuer_url && sso.client_id && sso.client_secret_enc
      ) {
        await auditLogin(req, "failure", { actorType: "anonymous", email, tenantSlug, tenantId: tenant.id, reason: "sso_enforced" });
        res.status(403).json({ error: "sso_enforced", tenantSlug: tenant.slug });
        return;
      }

      const user = (await db.get(
        `SELECT id, tenant_id, email, password_hash, name, status, password_changed_at,
                  display_name, avatar_path, timezone, default_landing, email_notifications_enabled
             FROM users WHERE tenant_id = ? AND email = ?`,
        [tenant.id, email],
      )) as
          | (User & {
              display_name: string | null;
              avatar_path: string | null;
              timezone: string;
              default_landing: string;
              email_notifications_enabled: number;
            })
          | undefined;

      if (!user) {
        await auditLogin(req, "failure", { actorType: "anonymous", email, tenantSlug, tenantId: tenant.id, reason: "user_not_found" });
        res.status(401).json({ error: "invalid_credentials" });
        return;
      }

      const valid = await bcrypt.compare(password, user.password_hash);
      if (!valid) {
        await auditLogin(req, "failure", { actorId: user.id, actorType: "user", email, tenantSlug, tenantId: tenant.id, reason: "invalid_password" });
        res.status(401).json({ error: "invalid_credentials" });
        return;
      }

      if (user.status !== "active") {
        await auditLogin(req, "failure", { actorId: user.id, actorType: "user", email, tenantSlug, tenantId: tenant.id, reason: "account_disabled" });
        res.status(401).json({ error: "Account disabled. Contact your administrator." });
        return;
      }

      const mfa = await mfaIntercept(req, user, tenant, remember === true);
      if (mfa) {
        res.json(mfa);
        return;
      }

      await recordKnownNetworkSkip(db, tenant.id, user.id);
      res.json(await completeTenantLogin(req, user, tenant, remember === true, email));
    } else {
      const admin = (await db.get(
        "SELECT id, email, password_hash, name FROM super_admins WHERE email = ?",
        [email],
      )) as SuperAdmin | undefined;

      if (!admin) {
        await auditLogin(req, "failure", { actorType: "anonymous", email, reason: "admin_not_found" });
        res.status(401).json({ error: "invalid_credentials" });
        return;
      }

      const valid = await bcrypt.compare(password, admin.password_hash);
      if (!valid) {
        await auditLogin(req, "failure", { actorId: admin.id, actorType: "admin", email, reason: "invalid_password" });
        res.status(401).json({ error: "invalid_credentials" });
        return;
      }

      await new Promise<void>((resolve, reject) =>
        req.session.regenerate((e) => (e ? reject(e) : resolve())),
      );

      req.session.adminId = admin.id;
      req.session.userType = "admin";

      await auditLogin(req, "success", { actorId: admin.id, actorType: "admin", email });

      res.json({
        user: { id: admin.id, email: admin.email, name: admin.name },
        tenant: null,
      });
    }
  } catch (err) {
    req.log.error({ err }, "Login error");
    res.status(500).json({ error: "server_error" });
  }
});

// ---------------------------------------------------------------------------
// Email-OTP login (passwordless) + password reset.
// Anti-enumeration: request endpoints always answer { ok: true } whether or
// not the email exists — except tenant_ambiguous, where the client must supply
// the organisation slug to proceed (same disclosure as password login).
// ---------------------------------------------------------------------------

router.post("/auth/otp/request", async (req: Request, res: Response) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
  const tenantSlug =
    typeof b.tenantSlug === "string" && b.tenantSlug.trim() ? b.tenantSlug.trim() : undefined;
  if (!email) { res.status(400).json({ error: "invalid_input" }); return; }

  try {
    const { user, ambiguous } = await resolveUserByEmail(email, tenantSlug);
    if (ambiguous) { res.status(409).json({ error: "tenant_ambiguous" }); return; }
    // Silent no-send cases (all answered generically): unknown email, disabled
    // account, SSO-enforced tenant (OTP is password-equivalent), throttled.
    if (user && user.status === "active" && !user.sso_enforced && !throttleAuthEmail("otp", email)) {
      const code = generateOtpCode();
      await issueToken(db, user.id, "otp", code, OTP_TTL_MINUTES);
      await deliverAuthEmail({
        to: user.email,
        tenantId: user.tenant_id,
        eventKey: 'otp_request',
        subject: `${code} is your Sciagen CMS sign-in code`,
        html: authEmailShell(
          "Your sign-in code",
          `<p style="font-size:14px;color:#374151">Use this code to sign in to <strong>${user.tenant_name}</strong>:</p>
           <p style="font-size:32px;letter-spacing:8px;font-weight:bold;color:#030460;margin:16px 0">${code}</p>
           <p style="font-size:13px;color:#6b7280">The code expires in ${OTP_TTL_MINUTES} minutes.</p>`,
        ),
      });
      await writeAudit(db, {
        actorId: user.id, actorType: "user", action: "auth.otp_requested",
        tenantId: user.tenant_id,
        targetType: "user", targetId: user.id,
        after: { email, tenant_id: user.tenant_id },
        ipAddress: req.ip ?? null, userAgent: req.get("user-agent") ?? null,
      });
    }
    res.json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "otp request error");
    res.status(500).json({ error: "server_error" });
  }
});

router.post("/auth/otp/verify", async (req: Request, res: Response) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
  const code = typeof b.code === "string" ? b.code.trim() : "";
  const tenantSlug =
    typeof b.tenantSlug === "string" && b.tenantSlug.trim() ? b.tenantSlug.trim() : undefined;
  const remember = b.remember === true;
  if (!email || !/^\d{6}$/.test(code)) { res.status(400).json({ error: "invalid_input" }); return; }

  try {
    const { user, ambiguous } = await resolveUserByEmail(email, tenantSlug);
    if (ambiguous) { res.status(409).json({ error: "tenant_ambiguous" }); return; }
    const fail = async () => {
      await auditLogin(req, "failure", {
        actorType: user ? "user" : "anonymous",
        actorId: user?.id,
        email,
        tenantSlug: tenantSlug ?? user?.tenant_slug,
        tenantId: user?.tenant_id,
        reason: "invalid_otp",
      });
      res.status(401).json({ error: "invalid_code" });
    };
    if (!user || user.status !== "active" || user.sso_enforced) { await fail(); return; }
    const token = await findLiveToken(db, user.id, "otp");
    if (!token) { await fail(); return; }
    if (!(await tokenMatches(db, token.id, code))) {
      const attempts = await bumpAttempts(db, token.id);
      if (attempts >= MAX_OTP_ATTEMPTS) await consumeToken(db, token.id);
      await fail();
      return;
    }
    await consumeToken(db, token.id);
    await db.run("UPDATE users SET last_login_at = ? WHERE id = ?", [new Date().toISOString(), user.id]);
    await establishUserSession(req, user, user.tenant_id, remember);
    await auditLogin(req, "success", {
      actorId: user.id, actorType: "user", email,
      tenantSlug: user.tenant_slug, tenantId: user.tenant_id,
    });
    res.json(await loginResponsePayload(user.id, user.tenant_id));
  } catch (err) {
    req.log.error({ err }, "otp verify error");
    res.status(500).json({ error: "server_error" });
  }
});

router.post("/auth/password-reset/request", async (req: Request, res: Response) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
  const tenantSlug =
    typeof b.tenantSlug === "string" && b.tenantSlug.trim() ? b.tenantSlug.trim() : undefined;
  if (!email) { res.status(400).json({ error: "invalid_input" }); return; }

  try {
    const { user, ambiguous } = await resolveUserByEmail(email, tenantSlug);
    if (ambiguous) { res.status(409).json({ error: "tenant_ambiguous" }); return; }
    if (user && user.status === "active" && !user.sso_enforced && !throttleAuthEmail("reset", email)) {
      const token = generateResetToken();
      await issueToken(db, user.id, "reset", token, RESET_TTL_MINUTES);
      const link = `${appOrigin()}/reset-password?token=${token}`;
      await deliverAuthEmail({
        to: user.email,
        tenantId: user.tenant_id,
        eventKey: 'password_reset',
        subject: "Reset your Sciagen CMS password",
        html: authEmailShell(
          "Reset your password",
          `<p style="font-size:14px;color:#374151">We received a request to reset the password for your <strong>${user.tenant_name}</strong> account.</p>
           <p style="margin:24px 0"><a href="${link}" style="background:#030460;color:#ffffff;padding:12px 24px;border-radius:6px;text-decoration:none;font-size:14px">Reset Password</a></p>
           <p style="font-size:13px;color:#6b7280">This link expires in ${RESET_TTL_MINUTES} minutes. If the button doesn't work, copy this URL:<br/><span style="word-break:break-all">${link}</span></p>`,
        ),
      });
      await writeAudit(db, {
        actorId: user.id, actorType: "user", action: "auth.password_reset_requested",
        tenantId: user.tenant_id,
        module: "auth",
        targetType: "user", targetId: user.id,
        after: { email, tenant_id: user.tenant_id },
        ipAddress: req.ip ?? null, userAgent: req.get("user-agent") ?? null,
      });
    }
    res.json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "password reset request error");
    res.status(500).json({ error: "server_error" });
  }
});

router.post("/auth/password-reset/confirm", async (req: Request, res: Response) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const token = typeof b.token === "string" ? b.token.trim() : "";
  const password = typeof b.password === "string" ? b.password : "";
  if (!token || token.length < 32) { res.status(400).json({ error: "invalid_token" }); return; }
  if (password.length < 8) { res.status(400).json({ error: "password_too_short" }); return; }

  try {
    // Atomic consume-first: the conditional UPDATE marks the token used and
    // returns it in one statement, so concurrent confirms with the same token
    // can't both succeed (single-use guarantee).
    const live = await consumeLiveResetByToken(db, token);
    if (!live) { res.status(400).json({ error: "invalid_or_expired_token" }); return; }
    const hash = await bcrypt.hash(password, 10);
    const now = new Date().toISOString();
    await db.run("UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ?", [
      hash,
      now,
      live.user_id,
    ]);
    // Invalidate any other outstanding tokens for this user (both kinds).
    await db.run("DELETE FROM auth_tokens WHERE user_id = ? AND used_at IS NULL", [live.user_id]);
    const owner = (await db.get<{ tenant_id: number }>(
      "SELECT tenant_id FROM users WHERE id = ?",
      [live.user_id],
    ));
    await writeAudit(db, {
      actorId: live.user_id, actorType: "user", action: "auth.password_reset_completed",
      tenantId: owner?.tenant_id ?? null,
      module: "auth",
      targetType: "user", targetId: live.user_id, after: {},
      ipAddress: req.ip ?? null, userAgent: req.get("user-agent") ?? null,
    });
    res.json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "password reset confirm error");
    res.status(500).json({ error: "server_error" });
  }
});

// ---------------------------------------------------------------------------
// POST /auth/verify-password
// Re-verify the CURRENT session user's password without touching the session.
// Used by the transition-confirmation dialog when an eSignature is required
// (21 CFR Part 11 §11.200: identity component re-presented at signing time).
//
// Constraints:
//  - Only verifies the user already on the session (tenant scoped via tenantId);
//    cannot be used to probe other users in other tenants.
//  - In-memory rate limit of 5 attempts per session per minute.
//  - Does NOT extend the session (no touch() call, returns 401 on failure
//    without rolling the session forward).
// ---------------------------------------------------------------------------
router.post("/auth/verify-password", async (req: Request, res: Response) => {
  if (req.session?.userType !== "user" || !req.session.userId || !req.session.tenantId) {
    res.status(401).json({ error: "unauthenticated" });
    return;
  }

  const body = req.body as { password?: unknown } | null;
  const password = body && typeof body.password === "string" ? body.password : "";

  try {
    const outcome = await verifySessionPassword(
      db,
      req.session.id,
      req.session.userId,
      req.session.tenantId,
      password,
    );
    if (!outcome.ok) {
      res.status(outcome.status).json({ error: outcome.error });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "verify-password error");
    res.status(500).json({ error: "server_error" });
  }
});

// ---------------------------------------------------------------------------
// POST /auth/impersonation/exit — end a super-admin "Log in as" session and
// restore the super-admin session. Authorised solely by the presence of
// impersonatorAdminId on the current (impersonated) session; the admin row is
// re-verified so a deleted super-admin can't resurrect a session.
// ---------------------------------------------------------------------------
router.post("/auth/impersonation/exit", async (req: Request, res: Response) => {
  const adminId = req.session?.impersonatorAdminId;
  if (req.session?.userType !== "user" || !adminId) {
    res.status(403).json({ error: "not_impersonating" });
    return;
  }
  const admin = (await db.get("SELECT id FROM super_admins WHERE id = ?", [adminId])) as
    | { id: number }
    | undefined;
  if (!admin) {
    req.session.destroy(() => {
      res.status(401).json({ error: "session_revoked" });
    });
    return;
  }
  // Fix 5: capture the impersonated identity BEFORE regenerate() wipes it.
  const impersonatedUserId = req.session.userId ?? null;
  const impersonatedTenantId = req.session.tenantId ?? null;
  try {
    await new Promise<void>((resolve, reject) =>
      req.session.regenerate((e) => (e ? reject(e) : resolve())),
    );
    req.session.adminId = admin.id;
    req.session.userType = "admin";
    // Fix 5: audit the impersonation exit (attributed to the super-admin).
    await writeAudit(db, {
      actorId: admin.id,
      actorType: "admin",
      action: "impersonation.exit",
      targetType: "user",
      targetId: impersonatedUserId,
      after: { tenant_id: impersonatedTenantId },
      ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
    });
    req.log.info({ adminId: admin.id }, "super-admin impersonation ended");
    res.json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "impersonation exit error");
    res.status(500).json({ error: "server_error" });
  }
});

router.post("/auth/logout", (req: Request, res: Response) => {
  const sid = req.session?.id;
  req.session.destroy(() => {
    if (sid) clearPasswordVerificationAttempts(sid);
    res.json({ ok: true });
  });
});

router.get("/auth/me", async (req: Request, res: Response) => {
  const { userType, userId, tenantId, adminId } = req.session;

  if (!userType) {
    res.status(401).json({ error: "unauthenticated" });
    return;
  }

  if (userType === "admin") {
    const admin = (await db.get("SELECT id, email, name FROM super_admins WHERE id = ?", [
      adminId,
    ])) as Pick<SuperAdmin, "id" | "email" | "name"> | undefined;

    if (!admin) {
      res.status(401).json({ error: "unauthenticated" });
      return;
    }

    res.json({ userType: "admin", user: admin, tenant: null });
    return;
  }

  if (userType === "user") {
    // Step 22b: enforce the same stale-session check requireUser uses,
    // so this read-only endpoint can't mask a revoked session.
    if (await rejectIfStaleUserSession(req, res)) return;

    const user = (await db.get(
      `SELECT id, email, name, display_name, avatar_path, timezone,
                default_landing, ui_language, email_notifications_enabled, designer_type
           FROM users WHERE id = ?`,
      [userId],
    )) as
        | (Pick<User, "id" | "email" | "name"> & {
            display_name: string | null;
            avatar_path: string | null;
            timezone: string;
            default_landing: string;
            ui_language: string;
            email_notifications_enabled: number;
            designer_type: string | null;
          })
        | undefined;

    if (!user) {
      res.status(401).json({ error: "unauthenticated" });
      return;
    }

    const tenant = (await db.get(
      `SELECT id, name, slug, logo_path, logo_display_name,
                primary_color, secondary_color, tagline, promote_pi_claims_nav, enabled_menu_items,
                harvest_claims_enabled
           FROM tenants WHERE id = ?`,
      [tenantId],
    )) as
        | (Pick<Tenant, "id" | "name" | "slug"> & {
            logo_path: string | null;
            logo_display_name: string | null;
            primary_color: string | null;
            secondary_color: string | null;
            tagline: string | null;
            promote_pi_claims_nav: boolean;
            enabled_menu_items: string[];
            harvest_claims_enabled: boolean;
          })
        | undefined;

    const roles = (await db.all(
      `SELECT r.slug FROM user_roles ur
         JOIN roles r ON r.id = ur.role_id
         WHERE ur.user_id = ? AND ur.tenant_id = ?
         ORDER BY r.slug`,
      [userId, tenantId],
    )) as Array<{ slug: string }>;

    // Content-type scope from role content access (promotional / non_promotional /
    // both). Null means unrestricted (tenant-admin, any 'both' role, or roleless).
    // Used by the UI to gate medical-only surfaces such as PI Documents create.
    const contentTypeScope = await getContentTypeScopeForUser(
      getTenantDb(db, tenantId!),
      userId!,
    );

    // Fetch tenant settings for restrict_source_download (default: restricted=true)
    // and max_upload_mb, which the asset upload UI uses to pre-validate file
    // size and to label the accepted-formats hint.
    const tenantSettings = (await db.get(
      "SELECT restrict_source_download, max_upload_mb FROM tenant_settings WHERE tenant_id = ?",
      [tenantId],
    )) as { restrict_source_download: number; max_upload_mb: number } | undefined;
    const restrictSourceDownload = tenantSettings ? tenantSettings.restrict_source_download !== 0 : true;
    const maxUploadMb = Number(tenantSettings?.max_upload_mb) || DEFAULT_MAX_UPLOAD_MB;
    const tenantLogs = await tenantLogsForMe(tenantId!, userId!);
    // Which CRM functions the platform admin has left on: the UI hides the rest.
    const crmRow = await getCrmOAuthSettings(getTenantDb(db, tenantId!));
    const crmFunctions = crmFunctionsForTenant(crmRow);
    const crmConnected = isAnyCrmOAuthReady(crmRow);
    const harvestClaimsAvailable = tenant?.harvest_claims_enabled === true
      && isTenantAnthropicConfigured(await getTenantAnthropicSettings(tenantId!));

    res.json({
      userType: "user",
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        display_name: user.display_name,
        effective_display_name: user.display_name?.trim() || user.name,
        avatar_path: user.avatar_path,
        timezone: user.timezone,
        default_landing: user.default_landing,
        // Roadmap #68 — the client needs this on its FIRST read, before it
        // paints, or the user watches the UI flip language after load.
        ui_language: normaliseLanguage(user.ui_language),
        email_notifications_enabled: user.email_notifications_enabled === 1,
        roles: roles.map((r) => r.slug),
        designer_type: user.designer_type ?? null,
        content_type_scope: contentTypeScope,
        agent_capabilities: await getAgentCapabilities(getTenantDb(db, tenantId!), userId!),
        // The CRM Email Approver permission, for the sidebar and the CRM Email workspace.
        can_approve_crm_email: crmFunctions.email_template && (await hasCrmEmailApproverPermission(getTenantDb(db, tenantId!), userId!)),
        // Migration 182: email templates are reviewed in their review documents, never in the CRM Email workspace.
      },
      tenant: tenant
        ? {
            ...tenant,
            restrict_source_download: restrictSourceDownload,
            max_upload_mb: maxUploadMb,
            crm_functions: crmFunctions,
            crm_connected: crmConnected,
            harvest_claims_available: harvestClaimsAvailable,
            enabled_menu_items: withCrmMenuItems(tenant.enabled_menu_items, crmFunctions),
          }
        : null,
      tenant_logs: tenantLogs,
      impersonating: req.session.impersonatorAdminId ? true : undefined,
    });
    return;
  }

  res.status(401).json({ error: "unauthenticated" });
});

// ---------------------------------------------------------------------------
// IP-aware MFA (pre-auth). Session holds mfaPending only — no userId yet.
// ---------------------------------------------------------------------------

router.get("/auth/mfa/pending", async (req: Request, res: Response) => {
  const pending = req.session.mfaPending;
  if (!pending) {
    res.status(404).json({ error: "mfa_not_pending" });
    return;
  }
  if (pending.actor === "admin") {
    const decision = await decideAdminMfa(db, pending.adminId ?? pending.userId, pending.ip);
    if (decision.kind === "skip") {
      res.status(404).json({ error: "mfa_not_pending" });
      return;
    }
    res.json({ ...decision.payload, setup_required: pending.purpose === "setup", email: pending.email });
    return;
  }
  const decision = await decideUserMfa(db, pending.tenantId, pending.userId, pending.ip);
  if (decision.kind === "skip") {
    res.status(404).json({ error: "mfa_not_pending" });
    return;
  }
  if (pending.purpose !== decision.purpose) {
    pending.purpose = decision.purpose;
    req.session.mfaPending = pending;
  }
  res.json({ ...decision.payload, email: pending.email });
});

router.post("/auth/mfa/email/send", async (req: Request, res: Response) => {
  const pending = pendingOr401(req, res);
  if (!pending) return;
  const isAdmin = pending.actor === "admin";
  if (!isAdmin) {
    const settings = await ensureMfaSettings(db, pending.tenantId);
    if (!isMethodAllowed(settings, "email_otp")) {
      res.status(400).json({ error: "method_not_allowed" });
      return;
    }
  }
  if (throttleAuthEmail("mfa", pending.email)) {
    res.json({ ok: true });
    return;
  }
  const code = generateOtpCode();
  if (isAdmin) {
    await issueAdminOtp(db, pending.adminId ?? pending.userId, code);
  } else {
    await issueToken(db, pending.userId, "mfa", code, OTP_TTL_MINUTES);
  }
  const tenant = isAdmin
    ? undefined
    : ((await db.get("SELECT name FROM tenants WHERE id = ?", [pending.tenantId])) as { name: string } | undefined);
  if (isAdmin) {
    await deliverAuthEmail({
      to: pending.email,
      tenantId: 0,
      eventKey: "mfa_otp",
      subject: `${code} is your Sciagen CMS verification code`,
      html: authEmailShell(
        "Your verification code",
        `<p style="font-size:14px;color:#374151">Use this code to verify your sign-in to <strong>Sciagen CMS</strong>:</p>
         <p style="font-size:32px;letter-spacing:8px;font-weight:bold;color:#030460;margin:16px 0">${code}</p>
         <p style="font-size:13px;color:#6b7280">The code expires in ${OTP_TTL_MINUTES} minutes.</p>`,
      ),
    });
  } else {
    await sendMfaVerificationEmail({
      to: pending.email,
      tenantId: pending.tenantId,
      tenantName: tenant?.name ?? "Sciagen CMS",
      code,
    });
  }
  res.json({ ok: true });
});

router.post("/auth/mfa/totp/setup", async (req: Request, res: Response) => {
  const pending = pendingOr401(req, res);
  if (!pending) return;
  await syncTenantMfaPending(req);
  if (pending.purpose !== "setup") {
    res.status(400).json({ error: "not_setup" });
    return;
  }
  if (pending.actor !== "admin") {
    const settings = await ensureMfaSettings(db, pending.tenantId);
    if (!isMethodAllowed(settings, "totp")) {
      res.status(400).json({ error: "method_not_allowed" });
      return;
    }
  }
  const secret = generateTotpSecret();
  pending.totpSecret = secret;
  req.session.mfaPending = pending;
  res.json({ secret, otpauth_url: totpOtpauthUrl(pending.email, secret) });
});

router.post("/auth/mfa/verify", async (req: Request, res: Response) => {
  const pending = pendingOr401(req, res);
  if (!pending) return;
  const method = parseMfaMethod(req.body?.method);
  const code = typeof req.body?.code === "string" ? req.body.code : "";
  if (!method) {
    res.status(400).json({ error: "invalid_method" });
    return;
  }

  const isAdmin = pending.actor === "admin";
  try {
    if (!isAdmin) await syncTenantMfaPending(req);
    if (pending.purpose === "setup") {
      if (!isAdmin) {
        const settings = await ensureMfaSettings(db, pending.tenantId);
        if (!isMethodAllowed(settings, method)) {
          res.status(400).json({ error: "method_not_allowed" });
          return;
        }
      } else if (!ALL_MFA_METHODS.includes(method)) {
        res.status(400).json({ error: "method_not_allowed" });
        return;
      }
      const ok = await completeMfaSetup(req, pending, method, code);
      if (!ok) {
        if (!isAdmin) {
          await writeAudit(db, {
            actorId: pending.userId,
            actorType: "user",
            action: "auth.mfa_failure",
            tenantId: pending.tenantId,
            module: "auth",
            entityLabel: pending.email,
            targetType: "user",
            targetId: pending.userId,
            after: { method, ip: pending.ip, tenant_id: pending.tenantId, purpose: "setup" },
            ipAddress: pending.ip,
            userAgent: req.get("user-agent") ?? null,
            httpStatus: 401,
            result: "failed",
            errorMessage: "invalid_code",
          });
        }
        res.status(401).json({ error: "invalid_code" });
        return;
      }
    } else if (isAdmin) {
      const enrolled = await enrolledAdminMethods(db, pending.adminId ?? pending.userId);
      if (!enrolled.includes(method)) {
        res.status(400).json({ error: "method_not_allowed" });
        return;
      }
      if (!(await verifyAdminMethod(db, pending.adminId ?? pending.userId, method, code))) {
        await writeAudit(db, {
          actorId: pending.userId, actorType: "admin", action: "auth.mfa_failure",
          module: "auth",
          targetType: "super_admin", targetId: pending.userId,
          after: { method, ip: pending.ip },
          ipAddress: pending.ip, userAgent: req.get("user-agent") ?? null,
          httpStatus: 401,
          result: "failed",
          errorMessage: "invalid_code",
        });
        res.status(401).json({ error: "invalid_code" });
        return;
      }
    } else {
      const settings = await ensureMfaSettings(db, pending.tenantId);
      const methods = await challengeMethods(db, pending.tenantId, pending.userId, settings);
      if (!methods.includes(method)) {
        res.status(400).json({ error: "method_not_allowed" });
        return;
      }
      if (!(await verifyEnrolledMethod(db, pending.userId, pending.tenantId, method, code))) {
        await writeAudit(db, {
          actorId: pending.userId, actorType: "user", action: "auth.mfa_failure",
          tenantId: pending.tenantId,
          module: "auth",
          entityLabel: pending.email,
          targetType: "user", targetId: pending.userId,
          after: { method, ip: pending.ip, tenant_id: pending.tenantId },
          ipAddress: pending.ip, userAgent: req.get("user-agent") ?? null,
          httpStatus: 401,
          result: "failed",
          errorMessage: "invalid_code",
        });
        res.status(401).json({ error: "invalid_code" });
        return;
      }
    }

    if (isAdmin) {
      const admin = (await db.get(
        "SELECT id, email, name FROM super_admins WHERE id = ?",
        [pending.adminId ?? pending.userId],
      )) as SuperAdmin | undefined;
      if (!admin) {
        res.status(401).json({ error: "invalid_credentials" });
        return;
      }
      await registerAdminIp(db, {
        adminId: admin.id,
        ip: pending.ip,
        userAgent: req.get("user-agent") ?? null,
        verifiedVia: method,
      });
      await new Promise<void>((resolve, reject) =>
        req.session.regenerate((e) => (e ? reject(e) : resolve())),
      );
      req.session.adminId = admin.id;
      req.session.userType = "admin";
      await writeAudit(db, {
        actorId: admin.id, actorType: "admin", action: "auth.mfa_success",
        targetType: "super_admin", targetId: admin.id,
        after: { method, ip: pending.ip, purpose: pending.purpose },
        ipAddress: pending.ip, userAgent: req.get("user-agent") ?? null,
      });
      await auditLogin(req, "success", { actorId: admin.id, actorType: "admin", email: admin.email });
      res.json({ user: { id: admin.id, email: admin.email, name: admin.name }, tenant: null });
      return;
    }

    const settings = await ensureMfaSettings(db, pending.tenantId);
    const user = (await db.get(
      `SELECT id, tenant_id, email, password_hash, name, status, password_changed_at
         FROM users WHERE id = ? AND tenant_id = ?`,
      [pending.userId, pending.tenantId],
    )) as User | undefined;
    const tenant = (await db.get(
      "SELECT id, name, slug, status FROM tenants WHERE id = ?",
      [pending.tenantId],
    )) as Tenant | undefined;
    if (!user || user.status !== "active" || !tenant || tenant.status !== "active") {
      res.status(401).json({ error: "invalid_credentials" });
      return;
    }

    await registerIp(db, {
      tenantId: pending.tenantId,
      userId: pending.userId,
      ip: pending.ip,
      userAgent: req.get("user-agent") ?? null,
      verifiedVia: method,
      maxIps: settings.max_registered_ips,
    });
    await writeAudit(db, {
      actorId: user.id, actorType: "user", action: "auth.mfa_success",
      tenantId: pending.tenantId,
      module: "auth",
      entityLabel: user.email,
      targetType: "user", targetId: user.id,
      after: { method, ip: pending.ip, purpose: pending.purpose, tenant_id: pending.tenantId },
      ipAddress: pending.ip, userAgent: req.get("user-agent") ?? null,
    });
    res.json(await completeTenantLogin(req, user, tenant, pending.remember, pending.email));
  } catch (err) {
    req.log.error({ err }, "mfa verify error");
    res.status(500).json({ error: "server_error" });
  }
});

async function completeMfaSetup(
  req: Request,
  pending: NonNullable<Request["session"]["mfaPending"]>,
  method: MfaMethod,
  code: string,
): Promise<boolean> {
  const isAdmin = pending.actor === "admin";
  const adminId = pending.adminId ?? pending.userId;
  if (method === "email_otp") {
    const ok = isAdmin
      ? await verifyAdminMethod(db, adminId, "email_otp", code.trim())
      : await verifyEnrolledMethod(db, pending.userId, pending.tenantId, "email_otp", code.trim());
    if (!ok) return false;
    if (isAdmin) await upsertAdminMethod(db, { adminId, method: "email_otp" });
    else await upsertMethod(db, { tenantId: pending.tenantId, userId: pending.userId, method: "email_otp" });
    return true;
  }
  if (method === "totp") {
    const secret = pending.totpSecret;
    if (!secret || !verifyTotp(secret, code.trim())) return false;
    if (isAdmin) {
      await upsertAdminMethod(db, { adminId, method: "totp", secretEnc: encryptTotpSecret(secret) });
    } else {
      await upsertMethod(db, {
        tenantId: pending.tenantId,
        userId: pending.userId,
        method: "totp",
        secretEnc: encryptTotpSecret(secret),
      });
    }
    return true;
  }
  if (method === "security_text") {
    if (validateSecurityText(code)) return false;
    const hashed = await hashSecurityText(code);
    if (isAdmin) await upsertAdminMethod(db, { adminId, method: "security_text", secretEnc: hashed });
    else {
      await upsertMethod(db, {
        tenantId: pending.tenantId,
        userId: pending.userId,
        method: "security_text",
        secretEnc: hashed,
      });
    }
    return true;
  }
  return false;
}

export default router;
