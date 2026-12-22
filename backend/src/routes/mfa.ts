// Authenticated MFA self-service: enroll extra methods, manage trusted IPs.
// Policy (which methods exist) is owned by tenant admin via /api/admin/mfa.

import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth";
import { db } from "../db/pg/index";
import { writeAudit } from "../services/audit";
import {
  OTP_TTL_MINUTES,
  MAX_OTP_ATTEMPTS,
  generateOtpCode,
  throttleAuthEmail,
  issueToken,
  findLiveToken,
  tokenMatches,
  consumeToken,
  bumpAttempts,
  sendMfaVerificationEmail,
} from "../services/authTokens";
import {
  allowedMethods,
  clientIp,
  encryptTotpSecret,
  ensureMfaSettings,
  enrolledMethods,
  generateTotpSecret,
  hashSecurityText,
  isMethodAllowed,
  parseMfaMethod,
  totpOtpauthUrl,
  upsertMethod,
  validateSecurityText,
  verifyTotp,
} from "../services/mfa";

const router: IRouter = Router();
router.use(requireUser);

router.get("/status", async (req: Request, res: Response) => {
  const tenantId = req.tenantId!;
  const userId = req.session.userId!;
  const settings = await ensureMfaSettings(db, tenantId);
  const enrolled = await enrolledMethods(db, tenantId, userId);
  const allowed = allowedMethods(settings);
  const recommended = allowed.filter((m) => !enrolled.includes(m));
  const ips = await db.all(
    `SELECT id, ip_address, verified_via, first_seen_at, last_seen_at
       FROM user_registered_ips
      WHERE tenant_id = ? AND user_id = ?
      ORDER BY last_seen_at DESC`,
    [tenantId, userId],
  );
  res.json({
    enabled: settings.enabled,
    allowed_methods: allowed,
    enrolled_methods: enrolled,
    recommended_methods: recommended,
    mode: allowed.length > 1 ? "multi" : "single",
    current_ip: clientIp(req),
    trusted_ips: ips,
  });
});

router.post("/email/send", async (req: Request, res: Response) => {
  const tenantId = req.tenantId!;
  const userId = req.session.userId!;
  const settings = await ensureMfaSettings(db, tenantId);
  if (!isMethodAllowed(settings, "email_otp")) {
    res.status(400).json({ error: "method_not_allowed" });
    return;
  }
  const user = (await db.get(
    "SELECT email, name FROM users WHERE id = ? AND tenant_id = ?",
    [userId, tenantId],
  )) as { email: string; name: string } | undefined;
  if (!user) {
    res.status(401).json({ error: "unauthenticated" });
    return;
  }
  if (throttleAuthEmail("mfa", user.email)) {
    res.json({ ok: true });
    return;
  }
  const code = generateOtpCode();
  await issueToken(db, userId, "mfa", code, OTP_TTL_MINUTES);
  const tenant = (await db.get("SELECT name FROM tenants WHERE id = ?", [tenantId])) as
    | { name: string }
    | undefined;
  await sendMfaVerificationEmail({
    to: user.email,
    tenantId,
    tenantName: tenant?.name ?? "Sciagen CMS",
    code,
  });
  res.json({ ok: true });
});

router.post("/email/confirm", async (req: Request, res: Response) => {
  const tenantId = req.tenantId!;
  const userId = req.session.userId!;
  const settings = await ensureMfaSettings(db, tenantId);
  if (!isMethodAllowed(settings, "email_otp")) {
    res.status(400).json({ error: "method_not_allowed" });
    return;
  }
  const code = typeof req.body?.code === "string" ? req.body.code.trim() : "";
  if (!/^\d{6}$/.test(code)) {
    res.status(400).json({ error: "invalid_input" });
    return;
  }
  const token = await findLiveToken(db, userId, "mfa");
  if (!token) {
    res.status(401).json({ error: "invalid_code" });
    return;
  }
  if (!(await tokenMatches(db, token.id, code))) {
    const attempts = await bumpAttempts(db, token.id);
    if (attempts >= MAX_OTP_ATTEMPTS) await consumeToken(db, token.id);
    res.status(401).json({ error: "invalid_code" });
    return;
  }
  await consumeToken(db, token.id);
  await upsertMethod(db, { tenantId, userId, method: "email_otp" });
  await writeAudit(db, {
    actorId: userId, actorType: "user", action: "auth.mfa_enrolled",
    tenantId,
    module: "auth",
    targetType: "user", targetId: userId,
    after: { method: "email_otp", tenant_id: tenantId },
    ipAddress: req.ip ?? null, userAgent: req.get("user-agent") ?? null,
  });
  res.json({ ok: true, method: "email_otp" });
});

router.post("/totp/setup", async (req: Request, res: Response) => {
  const tenantId = req.tenantId!;
  const userId = req.session.userId!;
  const settings = await ensureMfaSettings(db, tenantId);
  if (!isMethodAllowed(settings, "totp")) {
    res.status(400).json({ error: "method_not_allowed" });
    return;
  }
  const user = (await db.get(
    "SELECT email FROM users WHERE id = ? AND tenant_id = ?",
    [userId, tenantId],
  )) as { email: string } | undefined;
  if (!user) {
    res.status(401).json({ error: "unauthenticated" });
    return;
  }
  const secret = generateTotpSecret();
  req.session.totpSetupSecret = secret;
  res.json({
    secret,
    otpauth_url: totpOtpauthUrl(user.email, secret),
  });
});

router.post("/totp/confirm", async (req: Request, res: Response) => {
  const tenantId = req.tenantId!;
  const userId = req.session.userId!;
  const settings = await ensureMfaSettings(db, tenantId);
  if (!isMethodAllowed(settings, "totp")) {
    res.status(400).json({ error: "method_not_allowed" });
    return;
  }
  const code = typeof req.body?.code === "string" ? req.body.code.trim() : "";
  const secret = req.session.totpSetupSecret;
  if (!secret || !verifyTotp(secret, code)) {
    res.status(401).json({ error: "invalid_code" });
    return;
  }
  await upsertMethod(db, {
    tenantId, userId, method: "totp", secretEnc: encryptTotpSecret(secret),
  });
  delete req.session.totpSetupSecret;
  await writeAudit(db, {
    actorId: userId, actorType: "user", action: "auth.mfa_enrolled",
    tenantId,
    module: "auth",
    targetType: "user", targetId: userId,
    after: { method: "totp", tenant_id: tenantId },
    ipAddress: req.ip ?? null, userAgent: req.get("user-agent") ?? null,
  });
  res.json({ ok: true, method: "totp" });
});

router.post("/security-text", async (req: Request, res: Response) => {
  const tenantId = req.tenantId!;
  const userId = req.session.userId!;
  const settings = await ensureMfaSettings(db, tenantId);
  if (!isMethodAllowed(settings, "security_text")) {
    res.status(400).json({ error: "method_not_allowed" });
    return;
  }
  const text = typeof req.body?.text === "string" ? req.body.text : "";
  const invalid = validateSecurityText(text);
  if (invalid) {
    res.status(400).json({ error: invalid });
    return;
  }
  await upsertMethod(db, {
    tenantId, userId, method: "security_text", secretEnc: await hashSecurityText(text),
  });
  await writeAudit(db, {
    actorId: userId, actorType: "user", action: "auth.mfa_enrolled",
    tenantId,
    module: "auth",
    targetType: "user", targetId: userId,
    after: { method: "security_text", tenant_id: tenantId },
    ipAddress: req.ip ?? null, userAgent: req.get("user-agent") ?? null,
  });
  res.json({ ok: true, method: "security_text" });
});

router.delete("/trusted-ips/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  await db.run(
    "DELETE FROM user_registered_ips WHERE id = ? AND tenant_id = ? AND user_id = ?",
    [id, req.tenantId!, req.session.userId!],
  );
  res.json({ ok: true });
});

router.delete("/methods/:method", async (req: Request, res: Response) => {
  const method = parseMfaMethod(req.params.method);
  if (!method) {
    res.status(400).json({ error: "invalid_method" });
    return;
  }
  const tenantId = req.tenantId!;
  const userId = req.session.userId!;
  const settings = await ensureMfaSettings(db, tenantId);
  const enrolled = await enrolledMethods(db, tenantId, userId);
  if (settings.enabled && enrolled.length <= 1 && enrolled.includes(method)) {
    res.status(400).json({ error: "last_method" });
    return;
  }
  await db.run(
    "DELETE FROM user_mfa_methods WHERE tenant_id = ? AND user_id = ? AND method = ?",
    [tenantId, userId, method],
  );
  res.json({ ok: true });
});

export default router;

