// Super Admin — per-tenant email configuration.
// Mounted at /api/platform (requireSuperAdmin on this router).
//
// POST   /email-config/unlock                         — step-up password
// GET    /tenants/:id/email-config/summary            — safe status (no unlock)
// GET    /tenants/:id/email-config                    — full config (no secrets)
// PUT    /tenants/:id/email-config                    — shared fields + provider
// PUT    /tenants/:id/email-config/ses
// PUT    /tenants/:id/email-config/smtp
// PUT    /tenants/:id/email-config/microsoft-graph
// POST   /tenants/:id/email-config/ses/test
// POST   /tenants/:id/email-config/smtp/test
// POST   /tenants/:id/email-config/microsoft-graph/test
//
// Credential fields are write-only: GET never returns values; empty PUT keeps
// the stored secret/key. Unlock TTL matches Login Security (10 minutes).

import {
  Router,
  type IRouter,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import { db as rawDb } from "../db/pg/index";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb";
import { requireSuperAdmin } from "../middleware/auth";
import { writeAudit } from "../services/audit";
import { verifySuperAdminPassword } from "../services/passwordVerification";
import {
  getTenantEmailSettings,
  getSesSettings,
  getSmtpSettings,
  getMsGraphSettings,
  isSesComplete,
  isSmtpComplete,
  isMsGraphComplete,
  toPublicSes,
  toPublicSmtp,
  toPublicMsGraph,
  encryptSesSecret,
  decryptSesSecret,
  encryptSmtpPassword,
  decryptSmtpPassword,
  encryptMsGraphSecret,
  decryptMsGraphSecret,
  testSesConnection,
  testSmtpConnection,
  testMsGraphConnection,
  type EmailProvider,
} from "../services/emailConfig";

const router: IRouter = Router();
router.use(requireSuperAdmin);

const UNLOCK_TTL_MS = 10 * 60 * 1000;

const AWS_REGIONS = [
  "us-east-1", "us-east-2", "us-west-1", "us-west-2",
  "af-south-1",
  "ap-east-1", "ap-south-1", "ap-south-2", "ap-southeast-1",
  "ap-southeast-2", "ap-southeast-3", "ap-southeast-4",
  "ap-northeast-1", "ap-northeast-2", "ap-northeast-3",
  "ca-central-1", "ca-west-1",
  "eu-central-1", "eu-central-2", "eu-west-1", "eu-west-2", "eu-west-3",
  "eu-north-1", "eu-south-1", "eu-south-2",
  "il-central-1", "me-central-1", "me-south-1", "sa-east-1",
] as const;

function isValidEmail(v: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
}

function isEmailConfigUnlocked(req: Request): boolean {
  const at = req.session.emailConfigUnlockedAt;
  return typeof at === "number" && Date.now() - at < UNLOCK_TTL_MS;
}

function requireEmailConfigUnlock(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (!isEmailConfigUnlocked(req)) {
    res.status(403).json({ error: "password_required" });
    return;
  }
  next();
}

async function resolveTenant(
  req: Request,
  res: Response,
): Promise<{ tenantId: number; tdb: TenantDb } | null> {
  const tenantId = Number(req.params.id);
  if (!Number.isInteger(tenantId) || tenantId <= 0) {
    res.status(400).json({ error: "invalid_tenant_id" });
    return null;
  }
  const row = (await rawDb.get("SELECT id FROM tenants WHERE id = ?", [
    tenantId,
  ])) as { id: number } | undefined;
  if (!row) {
    res.status(404).json({ error: "tenant_not_found" });
    return null;
  }
  return { tenantId, tdb: getTenantDb(rawDb, tenantId) };
}

async function configPayload(tdb: TenantDb) {
  const [settings, sesRow, smtpRow, graphRow] = await Promise.all([
    getTenantEmailSettings(tdb),
    getSesSettings(tdb),
    getSmtpSettings(tdb),
    getMsGraphSettings(tdb),
  ]);
  return {
    email_provider: settings.email_provider,
    mail_from: settings.mail_from ?? "",
    support_request_email: settings.support_request_email ?? "",
    ses: toPublicSes(sesRow),
    smtp: toPublicSmtp(smtpRow),
    microsoft_graph: toPublicMsGraph(graphRow),
    ses_complete: isSesComplete(sesRow),
    smtp_complete: isSmtpComplete(smtpRow),
    microsoft_graph_complete: isMsGraphComplete(graphRow),
    regions: AWS_REGIONS,
  };
}

function auditMeta(req: Request, tenantId: number) {
  return {
    actorId: req.session.adminId!,
    actorType: "admin" as const,
    tenantId,
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  };
}

// ---------------------------------------------------------------------------
// POST /email-config/unlock
// ---------------------------------------------------------------------------
router.post("/email-config/unlock", async (req: Request, res: Response) => {
  if (!req.session.adminId) {
    res.status(401).json({ error: "unauthenticated" });
    return;
  }
  const body = req.body as { password?: unknown } | null;
  const password = body && typeof body.password === "string" ? body.password : "";
  try {
    const outcome = await verifySuperAdminPassword(
      rawDb,
      req.session.id,
      req.session.adminId,
      password,
    );
    if (!outcome.ok) {
      res.status(outcome.status).json({ error: outcome.error });
      return;
    }
    req.session.emailConfigUnlockedAt = Date.now();
    res.json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "platform email-config unlock error");
    res.status(500).json({ error: "server_error" });
  }
});

// ---------------------------------------------------------------------------
// GET /tenants/:id/email-config/summary — no secrets, no unlock
// ---------------------------------------------------------------------------
router.get(
  "/tenants/:id/email-config/summary",
  async (req: Request, res: Response) => {
    const scope = await resolveTenant(req, res);
    if (!scope) return;
    const { tdb } = scope;
    const [settings, sesRow, smtpRow, graphRow] = await Promise.all([
      getTenantEmailSettings(tdb),
      getSesSettings(tdb),
      getSmtpSettings(tdb),
      getMsGraphSettings(tdb),
    ]);
    res.json({
      email_provider: settings.email_provider,
      mail_from: settings.mail_from ?? "",
      ses_complete: isSesComplete(sesRow),
      smtp_complete: isSmtpComplete(smtpRow),
      microsoft_graph_complete: isMsGraphComplete(graphRow),
    });
  },
);

// ---------------------------------------------------------------------------
// GET /tenants/:id/email-config
// ---------------------------------------------------------------------------
router.get(
  "/tenants/:id/email-config",
  requireEmailConfigUnlock,
  async (req: Request, res: Response) => {
    const scope = await resolveTenant(req, res);
    if (!scope) return;
    res.json(await configPayload(scope.tdb));
  },
);

// ---------------------------------------------------------------------------
// PUT /tenants/:id/email-config — shared fields and/or provider switch
// ---------------------------------------------------------------------------
router.put(
  "/tenants/:id/email-config",
  requireEmailConfigUnlock,
  async (req: Request, res: Response) => {
    const scope = await resolveTenant(req, res);
    if (!scope) return;
    const { tenantId, tdb } = scope;
    const body = req.body as Record<string, unknown>;
    const now = new Date().toISOString();

    await tdb.run(
      "INSERT INTO tenant_settings (restrict_source_download) VALUES (1) ON CONFLICT DO NOTHING",
      [],
    );

    const sets: string[] = ["updated_at = ?"];
    const params: unknown[] = [now];

    if (body.mail_from !== undefined) {
      const mf = typeof body.mail_from === "string" ? body.mail_from.trim() : "";
      if (mf && !isValidEmail(mf)) {
        res.status(400).json({ error: "invalid_mail_from" });
        return;
      }
      sets.push("mail_from = ?");
      params.push(mf || null);
    }

    if (body.support_request_email !== undefined) {
      const sr =
        typeof body.support_request_email === "string"
          ? body.support_request_email.trim()
          : "";
      if (sr && !isValidEmail(sr)) {
        res.status(400).json({ error: "invalid_support_request_email" });
        return;
      }
      sets.push("support_request_email = ?");
      params.push(sr || null);
    }

    if (body.email_provider !== undefined) {
      const provider = body.email_provider as EmailProvider;
      if (!["none", "ses", "smtp", "microsoft_graph"].includes(provider)) {
        res.status(400).json({ error: "invalid_email_provider" });
        return;
      }
      if (provider === "ses") {
        const sesRow = await getSesSettings(tdb);
        if (!isSesComplete(sesRow)) {
          res.status(400).json({ error: "ses_config_incomplete_or_not_enabled" });
          return;
        }
      }
      if (provider === "smtp") {
        const smtpRow = await getSmtpSettings(tdb);
        if (!isSmtpComplete(smtpRow)) {
          res.status(400).json({ error: "smtp_config_incomplete_or_not_enabled" });
          return;
        }
      }
      if (provider === "microsoft_graph") {
        const graphRow = await getMsGraphSettings(tdb);
        if (!isMsGraphComplete(graphRow)) {
          res.status(400).json({
            error: "microsoft_graph_config_incomplete_or_not_enabled",
          });
          return;
        }
      }
      sets.push("email_provider = ?");
      params.push(provider);
    }

    if (sets.length <= 1) {
      res.status(400).json({ error: "no_fields" });
      return;
    }

    await tdb.run(`UPDATE tenant_settings SET ${sets.join(", ")}`, params);

    await writeAudit(rawDb, {
      ...auditMeta(req, tenantId),
      action: "email_config.updated",
      targetType: "tenant_settings",
      targetId: tenantId,
      after: {
        tenant_id: tenantId,
        email_provider: body.email_provider,
        mail_from: body.mail_from,
      },
    });

    res.json({ ok: true, ...(await configPayload(tdb)) });
  },
);

// ---------------------------------------------------------------------------
// PUT /tenants/:id/email-config/ses
// ---------------------------------------------------------------------------
router.put(
  "/tenants/:id/email-config/ses",
  requireEmailConfigUnlock,
  async (req: Request, res: Response) => {
    const scope = await resolveTenant(req, res);
    if (!scope) return;
    const { tenantId, tdb } = scope;
    const body = req.body as Record<string, unknown>;
    const now = new Date().toISOString();

    const region = typeof body.region === "string" ? body.region.trim() : "";
    const accessKeyRaw =
      typeof body.access_key_id === "string" ? body.access_key_id.trim() : "";
    const secretRaw =
      typeof body.secret_access_key === "string"
        ? body.secret_access_key.trim()
        : "";
    const enabled = Boolean(body.enabled);

    if (region && !(AWS_REGIONS as readonly string[]).includes(region)) {
      res.status(400).json({ error: "invalid_region" });
      return;
    }

    const existing = await getSesSettings(tdb);
    const accessKeyId = accessKeyRaw || existing?.access_key_id || "";
    const encSecret = secretRaw
      ? encryptSesSecret(secretRaw)
      : (existing?.secret_access_key_enc ?? null);

    const rowEnabled =
      enabled && Boolean(region) && Boolean(accessKeyId) && Boolean(encSecret)
        ? 1
        : 0;

    await rawDb.run(
      `INSERT INTO tenant_email_ses_settings
         (tenant_id, region, access_key_id, secret_access_key_enc, enabled, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id) DO UPDATE SET
         region                = EXCLUDED.region,
         access_key_id         = EXCLUDED.access_key_id,
         secret_access_key_enc = EXCLUDED.secret_access_key_enc,
         enabled               = EXCLUDED.enabled,
         updated_at            = EXCLUDED.updated_at`,
      [tenantId, region || null, accessKeyId || null, encSecret, rowEnabled, now],
    );

    await writeAudit(rawDb, {
      ...auditMeta(req, tenantId),
      action: "email_config.ses_updated",
      targetType: "tenant_email_ses_settings",
      targetId: tenantId,
      after: { tenant_id: tenantId, region, has_access_key_id: Boolean(accessKeyId), enabled: rowEnabled },
    });

    const updated = await getSesSettings(tdb);
    res.json({
      ok: true,
      ses: toPublicSes(updated),
      ses_complete: isSesComplete(updated),
    });
  },
);

// ---------------------------------------------------------------------------
// PUT /tenants/:id/email-config/smtp
// ---------------------------------------------------------------------------
router.put(
  "/tenants/:id/email-config/smtp",
  requireEmailConfigUnlock,
  async (req: Request, res: Response) => {
    const scope = await resolveTenant(req, res);
    if (!scope) return;
    const { tenantId, tdb } = scope;
    const body = req.body as Record<string, unknown>;
    const now = new Date().toISOString();

    const host = typeof body.host === "string" ? body.host.trim() : "";
    const port =
      typeof body.port === "number" && body.port > 0
        ? Math.floor(body.port)
        : null;
    const secure = Boolean(body.secure);
    const usernameRaw =
      typeof body.username === "string" ? body.username.trim() : "";
    const passwordRaw =
      typeof body.password === "string" ? body.password.trim() : "";
    const enabled = Boolean(body.enabled);

    const existing = await getSmtpSettings(tdb);
    const username = usernameRaw || existing?.username || "";
    const encPassword = passwordRaw
      ? encryptSmtpPassword(passwordRaw)
      : (existing?.password_enc ?? null);

    const rowEnabled =
      enabled && Boolean(host) && Boolean(username) && Boolean(encPassword)
        ? 1
        : 0;

    await rawDb.run(
      `INSERT INTO tenant_email_smtp_settings
         (tenant_id, host, port, secure, username, password_enc, enabled, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id) DO UPDATE SET
         host         = EXCLUDED.host,
         port         = EXCLUDED.port,
         secure       = EXCLUDED.secure,
         username     = EXCLUDED.username,
         password_enc = EXCLUDED.password_enc,
         enabled      = EXCLUDED.enabled,
         updated_at   = EXCLUDED.updated_at`,
      [
        tenantId,
        host || null,
        port,
        secure ? 1 : 0,
        username || null,
        encPassword,
        rowEnabled,
        now,
      ],
    );

    await writeAudit(rawDb, {
      ...auditMeta(req, tenantId),
      action: "email_config.smtp_updated",
      targetType: "tenant_email_smtp_settings",
      targetId: tenantId,
      after: { tenant_id: tenantId, host, port, secure, has_username: Boolean(username), enabled: rowEnabled },
    });

    const updated = await getSmtpSettings(tdb);
    res.json({
      ok: true,
      smtp: toPublicSmtp(updated),
      smtp_complete: isSmtpComplete(updated),
    });
  },
);

// ---------------------------------------------------------------------------
// POST /tenants/:id/email-config/ses/test
// ---------------------------------------------------------------------------
router.post(
  "/tenants/:id/email-config/ses/test",
  requireEmailConfigUnlock,
  async (req: Request, res: Response) => {
    const scope = await resolveTenant(req, res);
    if (!scope) return;
    const { tdb } = scope;
    const body = req.body as Record<string, unknown>;

    const region = typeof body.region === "string" ? body.region.trim() : "";
    let accessKeyId =
      typeof body.access_key_id === "string" ? body.access_key_id.trim() : "";
    let secretKey =
      typeof body.secret_access_key === "string"
        ? body.secret_access_key.trim()
        : "";

    const existing = await getSesSettings(tdb);
    if (!accessKeyId) accessKeyId = existing?.access_key_id ?? "";
    if (!secretKey && existing?.secret_access_key_enc) {
      try {
        secretKey = decryptSesSecret(existing.secret_access_key_enc);
      } catch {
        res.status(400).json({ error: "incomplete_config" });
        return;
      }
    }

    if (!region || !accessKeyId || !secretKey) {
      res.status(400).json({ error: "incomplete_config" });
      return;
    }

    const result = await testSesConnection({
      region,
      accessKeyId,
      secretAccessKey: secretKey,
    });
    res.json(result);
  },
);

// ---------------------------------------------------------------------------
// POST /tenants/:id/email-config/smtp/test
// ---------------------------------------------------------------------------
router.post(
  "/tenants/:id/email-config/smtp/test",
  requireEmailConfigUnlock,
  async (req: Request, res: Response) => {
    const scope = await resolveTenant(req, res);
    if (!scope) return;
    const { tdb } = scope;
    const body = req.body as Record<string, unknown>;

    const host = typeof body.host === "string" ? body.host.trim() : "";
    const port =
      typeof body.port === "number" && body.port > 0
        ? Math.floor(body.port)
        : 587;
    const secure = Boolean(body.secure);
    let username =
      typeof body.username === "string" ? body.username.trim() : "";
    let password =
      typeof body.password === "string" ? body.password.trim() : "";

    const existing = await getSmtpSettings(tdb);
    if (!username) username = existing?.username ?? "";
    if (!password && existing?.password_enc) {
      try {
        password = decryptSmtpPassword(existing.password_enc);
      } catch {
        res.status(400).json({ error: "incomplete_config" });
        return;
      }
    }

    if (!host || !username || !password) {
      res.status(400).json({ error: "incomplete_config" });
      return;
    }

    const result = await testSmtpConnection({
      host,
      port,
      secure,
      username,
      password,
    });
    res.json(result);
  },
);

// ---------------------------------------------------------------------------
// PUT /tenants/:id/email-config/microsoft-graph
// ---------------------------------------------------------------------------
router.put(
  "/tenants/:id/email-config/microsoft-graph",
  requireEmailConfigUnlock,
  async (req: Request, res: Response) => {
    const scope = await resolveTenant(req, res);
    if (!scope) return;
    const { tenantId, tdb } = scope;
    const body = req.body as Record<string, unknown>;
    const now = new Date().toISOString();

    const azureRaw =
      typeof body.azure_tenant_id === "string" ? body.azure_tenant_id.trim() : "";
    const clientIdRaw =
      typeof body.client_id === "string" ? body.client_id.trim() : "";
    const secretRaw =
      typeof body.client_secret === "string" ? body.client_secret.trim() : "";
    const enabled = Boolean(body.enabled);

    const existing = await getMsGraphSettings(tdb);
    const azureTenantId = azureRaw || existing?.azure_tenant_id || "";
    const clientId = clientIdRaw || existing?.client_id || "";
    const encSecret = secretRaw
      ? encryptMsGraphSecret(secretRaw)
      : (existing?.client_secret_enc ?? null);

    const rowEnabled =
      enabled && Boolean(azureTenantId) && Boolean(clientId) && Boolean(encSecret)
        ? 1
        : 0;

    await rawDb.run(
      `INSERT INTO tenant_email_ms_graph_settings
         (tenant_id, azure_tenant_id, client_id, client_secret_enc, enabled, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id) DO UPDATE SET
         azure_tenant_id   = EXCLUDED.azure_tenant_id,
         client_id         = EXCLUDED.client_id,
         client_secret_enc = EXCLUDED.client_secret_enc,
         enabled           = EXCLUDED.enabled,
         updated_at        = EXCLUDED.updated_at`,
      [
        tenantId,
        azureTenantId || null,
        clientId || null,
        encSecret,
        rowEnabled,
        now,
      ],
    );

    await writeAudit(rawDb, {
      ...auditMeta(req, tenantId),
      action: "email_config.microsoft_graph_updated",
      targetType: "tenant_email_ms_graph_settings",
      targetId: tenantId,
      after: {
        tenant_id: tenantId,
        has_azure_tenant_id: Boolean(azureTenantId),
        has_client_id: Boolean(clientId),
        enabled: rowEnabled,
      },
    });

    const updated = await getMsGraphSettings(tdb);
    res.json({
      ok: true,
      microsoft_graph: toPublicMsGraph(updated),
      microsoft_graph_complete: isMsGraphComplete(updated),
    });
  },
);

// ---------------------------------------------------------------------------
// POST /tenants/:id/email-config/microsoft-graph/test
// ---------------------------------------------------------------------------
router.post(
  "/tenants/:id/email-config/microsoft-graph/test",
  requireEmailConfigUnlock,
  async (req: Request, res: Response) => {
    const scope = await resolveTenant(req, res);
    if (!scope) return;
    const { tdb } = scope;
    const body = req.body as Record<string, unknown>;

    let azureTenantId =
      typeof body.azure_tenant_id === "string" ? body.azure_tenant_id.trim() : "";
    let clientId =
      typeof body.client_id === "string" ? body.client_id.trim() : "";
    let clientSecret =
      typeof body.client_secret === "string" ? body.client_secret.trim() : "";

    const existing = await getMsGraphSettings(tdb);
    if (!azureTenantId) azureTenantId = existing?.azure_tenant_id ?? "";
    if (!clientId) clientId = existing?.client_id ?? "";
    if (!clientSecret && existing?.client_secret_enc) {
      try {
        clientSecret = decryptMsGraphSecret(existing.client_secret_enc);
      } catch {
        res.status(400).json({ error: "incomplete_config" });
        return;
      }
    }

    if (!azureTenantId || !clientId || !clientSecret) {
      res.status(400).json({ error: "incomplete_config" });
      return;
    }

    const result = await testMsGraphConnection({
      azureTenantId,
      clientId,
      clientSecret,
    });
    res.json(result);
  },
);

export default router;
