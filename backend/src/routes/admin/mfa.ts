// Tenant-admin MFA policy (mounted at /api/admin/mfa with requireTenantAdmin).

import { Router, type IRouter, type NextFunction, type Request, type Response } from "express";
import { db } from "../../db/pg/index";
import { writeAudit } from "../../services/audit";
import { ensureMfaSettings, saveMfaSettings, allowedMethods, parseLoginCountLimit, parseBoundedInt, resetUserDailyLogins, resetTenantDailyLogins } from "../../services/mfa";
import { verifySessionPassword } from "../../services/passwordVerification";

const router: IRouter = Router();

const UNLOCK_TTL_MS = 10 * 60 * 1000;

function isMfaSettingsUnlocked(req: Request): boolean {
  const at = req.session.mfaSettingsUnlockedAt;
  return typeof at === "number" && Date.now() - at < UNLOCK_TTL_MS;
}

function requireMfaUnlock(req: Request, res: Response, next: NextFunction): void {
  if (!isMfaSettingsUnlocked(req)) {
    res.status(403).json({ error: "password_required" });
    return;
  }
  next();
}

function toPublic(s: Awaited<ReturnType<typeof ensureMfaSettings>>) {
  return {
    enabled: s.enabled,
    allow_email_otp: s.allow_email_otp,
    allow_authenticator_app: s.allow_authenticator_app,
    allow_security_text: s.allow_security_text,
    max_registered_ips: s.max_registered_ips,
    login_count_mfa_enabled: s.login_count_mfa_enabled,
    login_count_mfa_limit: s.login_count_mfa_limit,
    mode: allowedMethods(s).length > 1 ? "multi" : "single",
    updated_at: s.updated_at,
  };
}

router.post("/unlock", async (req: Request, res: Response) => {
  if (!req.session.userId || !req.session.tenantId) {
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
    req.session.mfaSettingsUnlockedAt = Date.now();
    res.json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "mfa settings unlock error");
    res.status(500).json({ error: "server_error" });
  }
});

router.get("/", requireMfaUnlock, async (req: Request, res: Response) => {
  res.json(toPublic(await ensureMfaSettings(db, req.tenantId!)));
});

router.put("/", requireMfaUnlock, async (req: Request, res: Response) => {
  const tenantId = req.tenantId!;
  const body = req.body as Record<string, unknown>;
  const existing = await ensureMfaSettings(db, tenantId);

  const bool = (v: unknown, fallback: boolean) =>
    v === undefined ? fallback : Boolean(v);

  const next = {
    enabled: bool(body.enabled, existing.enabled),
    allow_email_otp: bool(body.allow_email_otp, existing.allow_email_otp),
    allow_authenticator_app: bool(body.allow_authenticator_app, existing.allow_authenticator_app),
    allow_security_text: bool(body.allow_security_text, existing.allow_security_text),
    max_registered_ips: existing.max_registered_ips,
    login_count_mfa_enabled: bool(body.login_count_mfa_enabled, existing.login_count_mfa_enabled),
    login_count_mfa_limit: parseLoginCountLimit(body.login_count_mfa_limit, existing.login_count_mfa_limit),
  };

  if (typeof body.max_registered_ips !== "undefined") {
    next.max_registered_ips = parseBoundedInt(body.max_registered_ips, existing.max_registered_ips);
  }

  if (next.max_registered_ips < 1 || next.max_registered_ips > 50) {
    res.status(400).json({ error: "invalid_max_ips" });
    return;
  }

  if (next.login_count_mfa_limit < 1 || next.login_count_mfa_limit > 50) {
    res.status(400).json({ error: "invalid_login_count" });
    return;
  }

  const methodsOn =
    (next.allow_email_otp ? 1 : 0) +
    (next.allow_authenticator_app ? 1 : 0) +
    (next.allow_security_text ? 1 : 0);

  if (next.enabled && methodsOn === 0) {
    res.status(400).json({ error: "enable_requires_method" });
    return;
  }

  if (next.login_count_mfa_enabled && !next.enabled) {
    res.status(400).json({ error: "login_count_requires_mfa" });
    return;
  }

  const saved = await saveMfaSettings(db, tenantId, next);
  await resetTenantDailyLogins(db, tenantId);
  await writeAudit(db, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action: "admin.mfa_settings_updated",
    targetType: "tenant_mfa_settings",
    targetId: tenantId,
    after: next,
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  });
  res.json(toPublic(saved));
});

// Clear a user's enrolled methods + trusted IPs (admin recovery).
router.post("/users/:id/reset", async (req: Request, res: Response) => {
  const tenantId = req.tenantId!;
  const userId = Number(req.params.id);
  if (!Number.isInteger(userId) || userId < 1) {
    res.status(400).json({ error: "invalid_user" });
    return;
  }
  const tdb = req.tenantDb!;
  const user = await tdb.get<{ id: number }>("SELECT id FROM users WHERE id = ?", [userId]);
  if (!user) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  await tdb.run("DELETE FROM user_mfa_methods WHERE user_id = ?", [userId]);
  await tdb.run("DELETE FROM user_registered_ips WHERE user_id = ?", [userId]);
  await resetUserDailyLogins(db, tenantId, userId);
  await writeAudit(db, {
    actorId: req.session.userId ?? null,
    actorType: "user",
    action: "admin.mfa_reset",
    targetType: "user",
    targetId: userId,
    after: { tenant_id: tenantId },
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  });
  res.json({ ok: true });
});

export default router;
