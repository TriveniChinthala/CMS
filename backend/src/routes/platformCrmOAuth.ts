// Super Admin — per-tenant Salesforce CRM OAuth (CMS-221).
// Mounted at /api/platform (requireSuperAdmin on this router).
//
// GET    /integrations                         — tenants + CRM status flags
// GET    /tenants/:id/crm-oauth/summary        — safe status (no unlock)
// GET    /tenants/:id/crm-oauth                — full config, no secrets
// PUT    /tenants/:id/crm-oauth
// POST   /tenants/:id/crm-oauth/test
//
// Credential fields are write-only. GET/PUT/test reuse the email-config
// step-up (emailConfigUnlockedAt, 10 minutes).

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
import {
  getCrmEmailConnectionOverview,
  getCrmEmailConnectionState,
  setCrmEmailConnectionEnabled,
  listCrmConnectionEvents,
  listCrmSendKeys,
  MAX_ACTIVE_SEND_KEYS,
  SEND_KEY_SCOPE,
} from "../services/crmEmailConnection";
import { resolvePublicBaseUrl, CRM_EMAIL_LOG_PATH, buildCrmConnectionInfo } from "../services/crmConnectionInfo";
import { createApiKey, revokeApiKey } from "../services/mcpKeys";
import { createUnsubscribeKey } from "../services/crmEmailUnsubscribe";
import {
  encryptCrmSecret,
  getCrmOAuthSettings,
  isCrmFunctionEnabled,
  crmFunctionsForTenant,
  isRichTemplatesEnabled,
  isHtmlImportEnabled,
  isInlineDocumentLinksEnabled,
  isSalesforcePreviewLinksEnabled,
  hasStoredCrmSecret,
  isCrmOAuthComplete,
  isHttpsUrl,
  parseEndpointsJson,
  testCrmOAuthConnection,
  toPublicCrmOAuth,
  tryDecryptCrmSecret,
  type CrmClientAuth,
  type CrmOAuthRow,
} from "../services/crmOAuth";

const router: IRouter = Router();
router.use(requireSuperAdmin);

const UNLOCK_TTL_MS = 10 * 60 * 1000;

function isUnlocked(req: Request): boolean {
  const at = req.session.emailConfigUnlockedAt;
  return typeof at === "number" && Date.now() - at < UNLOCK_TTL_MS;
}

function requireUnlock(req: Request, res: Response, next: NextFunction): void {
  if (!isUnlocked(req)) {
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

function auditMeta(req: Request, tenantId: number) {
  return {
    actorId: req.session.adminId!,
    actorType: "admin" as const,
    tenantId,
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  };
}

function asClientAuth(v: unknown): CrmClientAuth {
  return v === "body" ? "body" : "basic";
}

// ---------------------------------------------------------------------------
// GET /integrations
// ---------------------------------------------------------------------------
router.get("/integrations", async (_req: Request, res: Response) => {
  const rows = (await rawDb.all(
    `SELECT
       t.id, t.name, t.display_name, t.slug, t.status,
       c.token_name, c.enabled, c.updated_at,
       c.access_token_url, c.client_id, c.client_secret_enc, c.api_url,
       a.api_key_enc AS anthropic_api_key_enc, a.enabled AS anthropic_enabled,
       a.model AS anthropic_model, a.updated_at AS anthropic_updated_at
     FROM tenants t
     LEFT JOIN tenant_crm_oauth_settings c ON c.tenant_id = t.id
     LEFT JOIN tenant_anthropic_settings a ON a.tenant_id = t.id
     ORDER BY LOWER(COALESCE(t.display_name, t.name)) ASC`,
    [],
  )) as Array<{
    id: number;
    name: string;
    display_name: string | null;
    slug: string;
    status: string;
    token_name: string | null;
    enabled: number | null;
    updated_at: string | null;
    access_token_url: string | null;
    client_id: string | null;
    client_secret_enc: string | null;
    api_url: string | null;
    anthropic_api_key_enc: string | null;
    anthropic_enabled: number | null;
    anthropic_model: string | null;
    anthropic_updated_at: string | null;
  }>;

  res.json({
    tenants: rows.map((r) => {
      const complete = Boolean(
        r.access_token_url?.trim() &&
          r.client_id?.trim() &&
          hasStoredCrmSecret(r.client_secret_enc) &&
          r.api_url?.trim(),
      );
      return {
        id: r.id,
        name: r.name,
        display_name: r.display_name,
        slug: r.slug,
        status: r.status,
        crm: {
          token_name: r.token_name || "Salesforce",
          enabled: r.enabled === 1,
          complete,
          updated_at: r.updated_at,
        },
        anthropic: {
          enabled: r.anthropic_enabled === 1,
          complete: r.anthropic_enabled === 1 && Boolean(r.anthropic_api_key_enc?.trim()),
          has_api_key: Boolean(r.anthropic_api_key_enc?.trim()),
          model: r.anthropic_model || null,
          updated_at: r.anthropic_updated_at,
        },
      };
    }),
  });
});

// ---------------------------------------------------------------------------
// GET /tenants/:id/crm-oauth/summary — no secrets, no unlock
// ---------------------------------------------------------------------------
router.get(
  "/tenants/:id/crm-oauth/summary",
  async (req: Request, res: Response) => {
    const scope = await resolveTenant(req, res);
    if (!scope) return;
    const row = await getCrmOAuthSettings(scope.tdb);
    res.json({
      token_name: row?.token_name || "Salesforce",
      enabled: row?.enabled === 1,
      complete: isCrmOAuthComplete(row),
      updated_at: row?.updated_at ?? null,
    });
  },
);

// ---------------------------------------------------------------------------
// GET /tenants/:id/crm-oauth
// ---------------------------------------------------------------------------
router.get(
  "/tenants/:id/crm-oauth",
  requireUnlock,
  async (req: Request, res: Response) => {
    const scope = await resolveTenant(req, res);
    if (!scope) return;
    const row = await getCrmOAuthSettings(scope.tdb);
    res.json(toPublicCrmOAuth(row));
  },
);

// ---------------------------------------------------------------------------
// PUT /tenants/:id/crm-oauth
// ---------------------------------------------------------------------------
router.put(
  "/tenants/:id/crm-oauth",
  requireUnlock,
  async (req: Request, res: Response) => {
    const scope = await resolveTenant(req, res);
    if (!scope) return;
    const { tenantId, tdb } = scope;
    const body = req.body as Record<string, unknown>;
    const now = new Date().toISOString();
    const existing = await getCrmOAuthSettings(tdb);

    const tokenName =
      typeof body.token_name === "string" && body.token_name.trim()
        ? body.token_name.trim().slice(0, 120)
        : (existing?.token_name || "Salesforce");
    const accessTokenUrl =
      typeof body.access_token_url === "string"
        ? body.access_token_url.trim()
        : (existing?.access_token_url ?? "");
    const apiUrl =
      typeof body.api_url === "string"
        ? body.api_url.trim()
        : (existing?.api_url ?? "");
    const emailApiUrl =
      typeof body.email_api_url === "string"
        ? body.email_api_url.trim()
        : (existing?.email_api_url ?? "");
    let endpointsJson = existing?.endpoints_json ?? "{}";
    const rawEndpoints =
      body.endpoints && typeof body.endpoints === "object" && !Array.isArray(body.endpoints)
        ? (body.endpoints as Record<string, unknown>)
        : typeof body.endpoints_json === "string"
          ? body.endpoints_json
          : null;
    if (rawEndpoints !== null) {
      try {
        endpointsJson = JSON.stringify(parseEndpointsJson(rawEndpoints));
      } catch (e) {
        res.status(400).json({ error: "invalid_endpoints", detail: (e as Error).message });
        return;
      }
    }
    const clientIdRaw =
      typeof body.client_id === "string" ? body.client_id.trim() : "";
    const secretRaw =
      typeof body.client_secret === "string" ? body.client_secret.trim() : "";
    const scopeStr =
      typeof body.scope === "string" ? body.scope.trim() : (existing?.scope ?? "");
    const clientAuth = asClientAuth(
      body.client_auth !== undefined ? body.client_auth : existing?.client_auth,
    );
    const wantEnabled = Boolean(body.enabled);
    const fnBody = body.functions && typeof body.functions === "object" && !Array.isArray(body.functions)
      ? (body.functions as Record<string, unknown>)
      : {};
    const fnFlag = (k: "distribution" | "email_template"): number =>
      typeof fnBody[k] === "boolean" ? (fnBody[k] ? 1 : 0) : (isCrmFunctionEnabled(existing, k) ? 1 : 0);
    const distributionEnabled = fnFlag("distribution");
    const emailTemplateEnabled = fnFlag("email_template");
    const inlineLinksEnabled = typeof body.inline_document_links_enabled === "boolean" ? (body.inline_document_links_enabled ? 1 : 0) : (isInlineDocumentLinksEnabled(existing) ? 1 : 0);
    const previewLinksEnabled = typeof body.salesforce_preview_links_enabled === "boolean" ? (body.salesforce_preview_links_enabled ? 1 : 0) : (isSalesforcePreviewLinksEnabled(existing) ? 1 : 0);
    const htmlImportEnabled = typeof body.html_import_enabled === "boolean" ? (body.html_import_enabled ? 1 : 0) : (isHtmlImportEnabled(existing) ? 1 : 0);
    const richTemplatesEnabled = typeof body.rich_templates_enabled === "boolean" ? (body.rich_templates_enabled ? 1 : 0) : (isRichTemplatesEnabled(existing) ? 1 : 0);

    if (accessTokenUrl && !isHttpsUrl(accessTokenUrl)) {
      res.status(400).json({ error: "invalid_access_token_url" });
      return;
    }
    if (apiUrl && !isHttpsUrl(apiUrl)) {
      res.status(400).json({ error: "invalid_api_url" });
      return;
    }
    if (emailApiUrl && !isHttpsUrl(emailApiUrl)) {
      res.status(400).json({ error: "invalid_email_api_url" });
      return;
    }

    // Blank credential fields mean "keep stored". Never write empty Client ID /
    // Secret on Enable/Disable-only saves — that was wiping Salesforce keys.
    const clientId = clientIdRaw || existing?.client_id?.trim() || "";
    const rotateSecret = Boolean(secretRaw);
    const encSecret = rotateSecret ? encryptCrmSecret(secretRaw) : null;
    const keptSecret = rotateSecret
      ? encSecret
      : (existing?.client_secret_enc ?? null);

    const draft: CrmOAuthRow = {
      tenant_id: tenantId,
      token_name: tokenName,
      grant_type: "client_credentials",
      access_token_url: accessTokenUrl,
      client_id: clientId,
      client_secret_enc: keptSecret,
      scope: scopeStr,
      client_auth: clientAuth,
      api_url: apiUrl,
      email_api_url: emailApiUrl,
      endpoints_json: endpointsJson,
      enabled: 0,
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };
    const complete = isCrmOAuthComplete(draft);
    const rowEnabled = wantEnabled && complete ? 1 : 0;

    await rawDb.run(
      `INSERT INTO tenant_crm_oauth_settings
         (tenant_id, token_name, grant_type, access_token_url, client_id,
          client_secret_enc, scope, client_auth, api_url, email_api_url, endpoints_json, enabled,
          distribution_enabled, email_template_enabled, rich_templates_enabled, inline_document_links_enabled, salesforce_preview_links_enabled, html_import_enabled, created_at, updated_at)
       VALUES (?, ?, 'client_credentials', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id) DO UPDATE SET
         token_name        = EXCLUDED.token_name,
         access_token_url  = EXCLUDED.access_token_url,
         client_id         = CASE
                               WHEN EXCLUDED.client_id = '' THEN tenant_crm_oauth_settings.client_id
                               ELSE EXCLUDED.client_id
                             END,
         client_secret_enc = COALESCE(EXCLUDED.client_secret_enc, tenant_crm_oauth_settings.client_secret_enc),
         scope             = EXCLUDED.scope,
         client_auth       = EXCLUDED.client_auth,
         api_url           = EXCLUDED.api_url,
         email_api_url     = EXCLUDED.email_api_url,
         endpoints_json    = EXCLUDED.endpoints_json,
         enabled           = EXCLUDED.enabled,
         distribution_enabled   = EXCLUDED.distribution_enabled,
         email_template_enabled = EXCLUDED.email_template_enabled,
         rich_templates_enabled = EXCLUDED.rich_templates_enabled,
         inline_document_links_enabled = EXCLUDED.inline_document_links_enabled,
         salesforce_preview_links_enabled = EXCLUDED.salesforce_preview_links_enabled,
         html_import_enabled = EXCLUDED.html_import_enabled,
         updated_at        = EXCLUDED.updated_at`,
      [
        tenantId,
        tokenName,
        accessTokenUrl,
        clientIdRaw,
        encSecret,
        scopeStr,
        clientAuth,
        apiUrl,
        emailApiUrl,
        endpointsJson,
        rowEnabled,
        distributionEnabled,
        emailTemplateEnabled,
        richTemplatesEnabled,
        inlineLinksEnabled,
        previewLinksEnabled,
        htmlImportEnabled,
        now,
        now,
      ],
    );

    await writeAudit(rawDb, {
      ...auditMeta(req, tenantId),
      action: "crm_oauth.updated",
      targetType: "tenant_crm_oauth_settings",
      targetId: tenantId,
      after: {
        tenant_id: tenantId,
        token_name: tokenName,
        has_client_id: Boolean(clientId),
        has_client_secret: Boolean(rotateSecret ? encSecret : keptSecret),
        client_auth: clientAuth,
        api_url: apiUrl,
        email_api_url: emailApiUrl,
        endpoints: JSON.parse(endpointsJson) as Record<string, string>,
        enabled: rowEnabled,
        functions: { distribution: Boolean(distributionEnabled), email_template: Boolean(emailTemplateEnabled) },
        rich_templates_enabled: Boolean(richTemplatesEnabled),
        inline_document_links_enabled: Boolean(inlineLinksEnabled),
        salesforce_preview_links_enabled: Boolean(previewLinksEnabled),
        html_import_enabled: Boolean(htmlImportEnabled),
        complete,
      },
    });

    const updated = await getCrmOAuthSettings(tdb);
    // A function that came back for the tenant (its switch, or the connection's Enabled switch, turned on):
    // the statuses that waited while it was off, or were given up on, are delivered afresh.
    const before = crmFunctionsForTenant(existing);
    const after = crmFunctionsForTenant(updated);
    const retryAt = now.replace("T", " ").slice(0, 19);
    for (const [fn, table] of [["email_template", "crm_email_status_outbox"], ["distribution", "crm_content_status_outbox"]] as const) {
      if (!after[fn] || before[fn]) continue;
      await tdb.run(
        `UPDATE ${table} SET state = 'pending', next_attempt_at = ?, created_at = ?, alerted_at = NULL
          WHERE tenant_id = ? AND state IN ('pending', 'failed')`,
        [retryAt, retryAt, tenantId],
      );
    }
    res.json(toPublicCrmOAuth(updated));
  },
);

// ---------------------------------------------------------------------------
// POST /tenants/:id/crm-oauth/test
// ---------------------------------------------------------------------------
router.post(
  "/tenants/:id/crm-oauth/test",
  requireUnlock,
  async (req: Request, res: Response) => {
    const scope = await resolveTenant(req, res);
    if (!scope) return;
    const { tdb } = scope;
    const body = req.body as Record<string, unknown>;
    const existing = await getCrmOAuthSettings(tdb);

    let accessTokenUrl =
      typeof body.access_token_url === "string" ? body.access_token_url.trim() : "";
    let clientId =
      typeof body.client_id === "string" ? body.client_id.trim() : "";
    let clientSecret =
      typeof body.client_secret === "string" ? body.client_secret.trim() : "";
    const clientAuth = asClientAuth(
      body.client_auth !== undefined ? body.client_auth : existing?.client_auth,
    );
    const scopeStr =
      typeof body.scope === "string" ? body.scope.trim() : (existing?.scope ?? "");

    if (!accessTokenUrl) accessTokenUrl = existing?.access_token_url?.trim() ?? "";
    if (!clientId) clientId = existing?.client_id?.trim() ?? "";
    if (!clientSecret) {
      if (hasStoredCrmSecret(existing?.client_secret_enc)) {
        const stored = tryDecryptCrmSecret(existing?.client_secret_enc);
        if (!stored) {
          res.status(400).json({ error: "stored_secret_invalid" });
          return;
        }
        clientSecret = stored;
      }
    }

    if (!accessTokenUrl || !clientId || !clientSecret) {
      res.status(400).json({ error: "incomplete_config" });
      return;
    }
    if (!isHttpsUrl(accessTokenUrl)) {
      res.status(400).json({ error: "invalid_access_token_url" });
      return;
    }

    const result = await testCrmOAuthConnection({
      accessTokenUrl,
      clientId,
      clientSecret,
      clientAuth,
      scope: scopeStr,
    });
    res.json(result);
  },
);

// ---------------------------------------------------------------------------
// GET /tenants/:id/crm-email-connection
// State of the Salesforce -> CMS "send email" connection (derived from the
// calls received) plus the publishing side, for the platform tenant page.
// ---------------------------------------------------------------------------
router.get("/tenants/:id/crm-email-connection", async (req: Request, res: Response) => {
  const scope = await resolveTenant(req, res);
  if (!scope) return;
  const { tenantId, tdb } = scope;
  const [overview, oauth] = await Promise.all([
    getCrmEmailConnectionOverview(tdb, tenantId),
    getCrmOAuthSettings(tdb),
  ]);
  const sample = await tdb.get<{ cms_document_id: string | null }>(
    `SELECT cms_document_id FROM crm_email_template_lifecycle
      WHERE tenant_id = ? AND crm_status = 'published' AND cms_document_id IS NOT NULL
      ORDER BY id DESC LIMIT 1`,
    [tenantId],
  );
  const baseUrl = resolvePublicBaseUrl(req);
  res.json({
    ...overview,
    baseUrl,
    logPath: CRM_EMAIL_LOG_PATH,
    // Setup details for the Salesforce admin (Named Credential, header, sample request, responses).
    connection: buildCrmConnectionInfo(baseUrl, { sampleCmsDocumentId: sample?.cms_document_id ?? undefined }),
    publishing: {
      configured: isCrmOAuthComplete(oauth),
      enabled: oauth?.enabled === 1,
      ...overview.publishing,
    },
  });
});

// ---------------------------------------------------------------------------
// GET /tenants/:id/crm-email-connection/events?limit&offset&outcome&kind
// Connection history (every authenticated send/ping), newest first.
// ---------------------------------------------------------------------------
router.get("/tenants/:id/crm-email-connection/events", async (req: Request, res: Response) => {
  const scope = await resolveTenant(req, res);
  if (!scope) return;
  const q = req.query as Record<string, string | undefined>;
  const outcome = q.outcome === "success" || q.outcome === "errors" ? q.outcome : "all";
  const kind = q.kind === "ping" || q.kind === "send" || q.kind === "log" ? q.kind : "all";
  res.json(
    await listCrmConnectionEvents(scope.tdb, scope.tenantId, {
      limit: Number(q.limit) || 25,
      offset: Number(q.offset) || 0,
      outcome,
      kind,
    }),
  );
});

// ---------------------------------------------------------------------------
// POST /tenants/:id/crm-email-connection/keys  { name }
// Issues a Salesforce send key (scope 'crm:send-email'). Only the platform
// administrator can: tenant admins cannot create, see or revoke these keys.
// The raw key is returned ONCE.
// ---------------------------------------------------------------------------
router.post("/tenants/:id/crm-email-connection/keys", async (req: Request, res: Response) => {
  const scope = await resolveTenant(req, res);
  if (!scope) return;
  const { tenantId, tdb } = scope;
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  if (!name || name.length > 120) {
    res.status(400).json({ error: "invalid_name" });
    return;
  }
  const active = (await listCrmSendKeys(tdb, tenantId)).filter((k) => !k.revokedAt).length;
  if (active >= MAX_ACTIVE_SEND_KEYS) {
    res.status(409).json({ error: "too_many_active_keys", detail: `At most ${MAX_ACTIVE_SEND_KEYS} active send keys per tenant. Revoke one first.` });
    return;
  }
  const { row, rawKey } = await createApiKey(tdb, { name, createdBy: null, scopes: [SEND_KEY_SCOPE] });
  await writeAudit(rawDb, {
    ...auditMeta(req, tenantId),
    action: "crm_email_connection.key_created",
    targetType: "mcp_api_keys",
    targetId: row.id,
    after: { tenant_id: tenantId, name, key_prefix: row.key_prefix, scopes: [SEND_KEY_SCOPE] },
  });
  res.status(201).json({ id: row.id, name: row.name, keyPrefix: row.key_prefix, rawKey });
});

// ---------------------------------------------------------------------------
// POST /tenants/:id/crm-email-connection/unsubscribe-key — migration 183. Creates (or rotates) the key Salesforce
// signs unsubscribe links with. Returned ONCE, with what to paste into the org's Approved Email Setting. Rotating
// breaks the unsubscribe links of emails already sent, so it needs { rotate: true } once a key exists.
// ---------------------------------------------------------------------------
router.post("/tenants/:id/crm-email-connection/unsubscribe-key", async (req: Request, res: Response) => {
  const scope = await resolveTenant(req, res);
  if (!scope) return;
  const { tenantId, tdb } = scope;
  const current = await tdb.get<{ unsubscribe_key_id: string | null }>("SELECT unsubscribe_key_id FROM tenant_crm_oauth_settings");
  if (!current) {
    res.status(409).json({ error: "crm_not_configured", detail: "Set up the Salesforce connection first." });
    return;
  }
  if (current.unsubscribe_key_id && req.body?.rotate !== true) {
    res.status(409).json({
      error: "key_exists",
      detail: "An unsubscribe key already exists. Rotating it breaks the unsubscribe links in emails already sent; send { rotate: true } to do it anyway.",
      keyId: current.unsubscribe_key_id,
    });
    return;
  }
  const { keyId, secret } = await createUnsubscribeKey(tdb);
  await writeAudit(rawDb, {
    ...auditMeta(req, tenantId),
    action: current.unsubscribe_key_id ? "crm_email_connection.unsubscribe_key_rotated" : "crm_email_connection.unsubscribe_key_created",
    targetType: "tenant_crm_oauth_settings",
    targetId: tenantId,
    after: { tenant_id: tenantId, keyId, previousKeyId: current.unsubscribe_key_id },
  });
  res.status(201).json({
    keyId,
    secret,
    salesforceSetting: {
      object: "Approved_Email_Setting__c (org default)",
      Unsubscribe_Base_Url__c: resolvePublicBaseUrl(req),
      Unsubscribe_Key_Id__c: keyId,
      Unsubscribe_Signing_Key__c: secret,
    },
  });
});

// ---------------------------------------------------------------------------
// DELETE /tenants/:id/crm-email-connection/keys/:keyId — revoke a send key.
// ---------------------------------------------------------------------------
router.delete("/tenants/:id/crm-email-connection/keys/:keyId", async (req: Request, res: Response) => {
  const scope = await resolveTenant(req, res);
  if (!scope) return;
  const { tenantId, tdb } = scope;
  const keyId = Number(req.params.keyId);
  if (!Number.isInteger(keyId) || keyId <= 0) {
    res.status(400).json({ error: "invalid_key_id" });
    return;
  }
  const key = (await listCrmSendKeys(tdb, tenantId)).find((k) => k.id === keyId);
  if (!key) {
    res.status(404).json({ error: "key_not_found" });
    return;
  }
  if (key.revokedAt) {
    res.status(409).json({ error: "already_revoked" });
    return;
  }
  await revokeApiKey(tdb, keyId);
  await writeAudit(rawDb, {
    ...auditMeta(req, tenantId),
    action: "crm_email_connection.key_revoked",
    targetType: "mcp_api_keys",
    targetId: keyId,
    after: { tenant_id: tenantId, name: key.name, key_prefix: key.keyPrefix },
  });
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// PUT /tenants/:id/crm-email-connection  { enabled: boolean, reason?: string }
// Super-admin switch for CRM email sending (audited). Disabling refuses new
// send requests immediately without touching the tenant's keys.
// ---------------------------------------------------------------------------
router.put("/tenants/:id/crm-email-connection", async (req: Request, res: Response) => {
  const scope = await resolveTenant(req, res);
  if (!scope) return;
  const { tenantId, tdb } = scope;
  const enabled = (req.body as { enabled?: unknown } | undefined)?.enabled;
  if (typeof enabled !== "boolean") {
    res.status(400).json({ error: "enabled_boolean_required" });
    return;
  }
  const reason = typeof req.body?.reason === "string" ? req.body.reason : null;
  const before = await getCrmEmailConnectionState(tdb, tenantId);
  const state = await setCrmEmailConnectionEnabled(tdb, tenantId, {
    enabled,
    actorId: req.session.userId ?? null,
    reason,
  });
  await writeAudit(rawDb, {
    ...auditMeta(req, tenantId),
    action: enabled ? "crm_email_connection.enabled" : "crm_email_connection.disabled",
    targetType: "crm_email_connections",
    targetId: tenantId,
    before: { enabled: before.enabled },
    after: { enabled: state.enabled, reason: enabled ? null : (reason ?? null) },
  });
  res.json(state);
});

// ---------------------------------------------------------------------------
// GET /tenants/:id/crm-settings
// Returns tenant CRM settings, including crm_enforce_separation_of_duties.
// ---------------------------------------------------------------------------
router.get("/tenants/:id/crm-settings", async (req: Request, res: Response) => {
  const scope = await resolveTenant(req, res);
  if (!scope) return;
  const { tdb } = scope;
  const row = await tdb.get<{ crm_enforce_separation_of_duties?: number }>(
    "SELECT crm_enforce_separation_of_duties FROM tenant_settings",
  );
  res.json({
    crm_enforce_separation_of_duties: (row?.crm_enforce_separation_of_duties ?? 1) === 1,
  });
});

// ---------------------------------------------------------------------------
// PATCH /tenants/:id/crm-settings
// Audited platform-admin route to update crm_enforce_separation_of_duties.
// ---------------------------------------------------------------------------
router.patch("/tenants/:id/crm-settings", async (req: Request, res: Response) => {
  const scope = await resolveTenant(req, res);
  if (!scope) return;
  const { tenantId, tdb } = scope;

  const raw = (req.body as any)?.crm_enforce_separation_of_duties;
  if (raw !== true && raw !== false && raw !== 1 && raw !== 0) {
    res.status(400).json({ error: "invalid_crm_enforce_separation_of_duties" });
    return;
  }

  const newValue = raw === true || raw === 1 ? 1 : 0;

  // Ensure tenant_settings row exists (using rawDb escape hatch for tenant-scoped PK)
  await rawDb.run(
    "INSERT INTO tenant_settings (tenant_id, restrict_source_download) VALUES (?, 1) ON CONFLICT DO NOTHING",
    [tenantId],
  );

  const prev = await tdb.get<{ crm_enforce_separation_of_duties?: number }>(
    "SELECT crm_enforce_separation_of_duties FROM tenant_settings",
  );
  const oldValue = prev?.crm_enforce_separation_of_duties ?? 1;

  await tdb.run(
    "UPDATE tenant_settings SET crm_enforce_separation_of_duties = ?",
    [newValue],
  );

  await writeAudit(rawDb, {
    ...auditMeta(req, tenantId),
    action: "tenant_settings.crm_separation_of_duties_updated",
    targetType: "tenant_settings",
    targetId: tenantId,
    before: { crm_enforce_separation_of_duties: oldValue },
    after: { crm_enforce_separation_of_duties: newValue },
    module: "crm_email_templates",
  });

  res.json({
    crm_enforce_separation_of_duties: newValue === 1,
  });
});

export default router;
