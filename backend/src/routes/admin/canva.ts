// Tenant-admin Canva configuration (mounted at /api/admin/canva behind
// requireTenantAdmin). Roadmap #50.
//
// The admin registers the TENANT's Canva Developer app here: its client id,
// client secret and the redirect URL that app is configured with. That is the
// whole of the tenant-level configuration — no tokens are minted at this layer,
// because Canva Connect has no server-to-server grant. Each user then consents
// individually through /api/canva/connect (routes/canva.ts).
//
// Secret handling follows the same rules as routes/admin/storage.ts and
// routes/platformCrmOAuth.ts: the client secret is WRITE-ONLY (GET returns only
// `has_client_secret`), an empty value on PUT keeps the stored secret rather
// than clearing it, and the audit row records whether a secret was rotated,
// never the secret.

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index";
import { writeAudit } from "../../services/audit";
import { buildBaseUrl } from "../../services/sso";
import {
  CANVA_CALLBACK_PATH,
  CANVA_SCOPES,
  encryptCanvaSecret,
  getCanvaSettings,
  isCanvaConfigComplete,
  toPublicCanvaSettings,
} from "../../services/canva";

const router: IRouter = Router();

// GET /api/admin/canva
router.get("/", async (req: Request, res: Response) => {
  const row = await getCanvaSettings(req.tenantDb!);
  res.json({
    canva: toPublicCanvaSettings(row),
    // What to paste into the Canva Developer Portal's "Redirect URLs" box. Not
    // enforced — a deployment behind a different public hostname than the one
    // this request arrived on can legitimately need a different value — but
    // having it on screen removes the commonest setup mistake.
    suggested_redirect_uri: `${buildBaseUrl(req.protocol, req.get("host") ?? "")}${CANVA_CALLBACK_PATH}`,
    scopes: [...CANVA_SCOPES],
  });
});

// PUT /api/admin/canva — upsert the tenant's Canva app credentials.
router.put("/", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;

  const clientId = typeof body.client_id === "string" ? body.client_id.trim() : "";
  const redirectUri = typeof body.redirect_uri === "string" ? body.redirect_uri.trim() : "";
  const defaultTemplate =
    typeof body.default_brand_template_id === "string" && body.default_brand_template_id.trim() !== ""
      ? body.default_brand_template_id.trim()
      : null;
  // Empty / absent means "keep whatever is stored", matching every other
  // credential surface in this codebase.
  const secret =
    typeof body.client_secret === "string" && body.client_secret.length > 0
      ? body.client_secret
      : undefined;
  const wantEnabled = Boolean(body.enabled);

  if (redirectUri !== "" && !isValidRedirectUri(redirectUri)) {
    res.status(400).json({ error: "invalid_redirect_uri" });
    return;
  }

  const existing = await getCanvaSettings(req.tenantDb!);
  const secretEnc = secret ? encryptCanvaSecret(secret) : existing?.client_secret_enc ?? null;

  // A half-configured integration must never sit in the `enabled` state: users
  // would be offered a "Connect Canva" button that can only fail at Canva's own
  // authorize screen, which is a much worse error than "not configured yet".
  const complete = Boolean(clientId && secretEnc && redirectUri);
  if (wantEnabled && !complete) {
    res.status(400).json({ error: "incomplete_config" });
    return;
  }
  const enabled = wantEnabled && complete ? 1 : 0;

  const now = new Date().toISOString();
  if (existing) {
    await req.tenantDb!.run(
      `UPDATE tenant_canva_settings
          SET client_id = ?, client_secret_enc = ?, redirect_uri = ?,
              default_brand_template_id = ?, enabled = ?, updated_at = ?`,
      [clientId, secretEnc, redirectUri, defaultTemplate, enabled, now],
    );
  } else {
    await req.tenantDb!.run(
      `INSERT INTO tenant_canva_settings
         (client_id, client_secret_enc, redirect_uri, default_brand_template_id, enabled, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [clientId, secretEnc, redirectUri, defaultTemplate, enabled, now],
    );
  }

  const updated = await getCanvaSettings(req.tenantDb!);
  await writeAudit(rawDb, {
    actorId: req.session.userId!,
    actorType: "user",
    action: "canva.settings_updated",
    targetType: "tenant_canva_settings",
    targetId: req.tenantId!,
    after: {
      tenant_id: req.tenantId,
      client_id: clientId,
      redirect_uri: redirectUri,
      default_brand_template_id: defaultTemplate,
      enabled,
      complete: isCanvaConfigComplete(updated),
      // Booleans only — the secret itself is never written to the audit log.
      has_client_secret: Boolean(secretEnc),
      client_secret_rotated: Boolean(secret),
    },
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  });

  res.json({ canva: toPublicCanvaSettings(updated) });
});

// DELETE /api/admin/canva — remove the tenant's Canva app entirely.
//
// Every user connection is dropped with it: those tokens were minted by THIS
// client id and stop working the moment it is gone, so leaving the rows behind
// would present users with a connection that silently cannot be refreshed.
router.delete("/", async (req: Request, res: Response) => {
  const existing = await getCanvaSettings(req.tenantDb!);
  if (!existing) {
    res.status(404).json({ error: "not_configured" });
    return;
  }

  // No WHERE clause by design: the tenantDb wrapper injects `tenant_id = <id>`
  // on every DELETE against a registered table, so these are scoped to this
  // tenant and fail closed if the table were ever missed from
  // TENANT_SCOPED_TABLES.
  const droppedConnections = await req.tenantDb!.run(
    "DELETE FROM user_canva_connections",
    [],
  );
  await req.tenantDb!.run("DELETE FROM canva_oauth_states", []);
  await req.tenantDb!.run("DELETE FROM tenant_canva_settings", []);

  await writeAudit(rawDb, {
    actorId: req.session.userId!,
    actorType: "user",
    action: "canva.settings_deleted",
    targetType: "tenant_canva_settings",
    targetId: req.tenantId!,
    before: {
      tenant_id: req.tenantId,
      client_id: existing.client_id,
      redirect_uri: existing.redirect_uri,
    },
    after: { user_connections_revoked: droppedConnections.changes ?? 0 },
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  });

  res.json({
    ok: true,
    user_connections_revoked: droppedConnections.changes ?? 0,
    canva: toPublicCanvaSettings(null),
  });
});

/**
 * Canva rejects a redirect URL it was not configured with, so the only
 * validation worth doing here is the one that catches a typo before the user
 * meets that error: it must parse, and it must be https — except on localhost,
 * which Canva permits for development and which cannot serve https in this
 * repo's dev setup.
 */
function isValidRedirectUri(value: string): boolean {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return false;
  }
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1");
}

export default router;
