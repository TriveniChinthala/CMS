/**
 * Integration catalog status (F20). Mounted at /api/admin/integrations behind
 * requireTenantAdmin.
 *
 * ---------------------------------------------------------------------------
 * ONLY THINGS THAT ACTUALLY EXIST
 * ---------------------------------------------------------------------------
 * Every entry here corresponds to a surface that is genuinely built and
 * configurable in this application, and every status is read from the tenant's
 * REAL configuration rows rather than being hardcoded to "available". The
 * original brief for this feature listed a hypothetical manufacturing
 * integration; it is absent, because this is a screen a real administrator uses
 * to decide what to ask for, and an entry for something that does not exist
 * would generate a support request nobody can fulfil.
 *
 * ---------------------------------------------------------------------------
 * NO SECRETS LEAVE THIS ENDPOINT
 * ---------------------------------------------------------------------------
 * Several of these tables hold encrypted client secrets and bearer tokens. This
 * endpoint reports only WHETHER a thing is configured and, where it is useful, a
 * count — never a client id, a URL that could carry a token, or any ciphertext.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { isAiAvailable } from "../../services/aiClient.js";

const router: IRouter = Router();

export interface IntegrationStatus {
  key: string;
  status: "configured" | "available" | "unavailable";
  detail: string | null;
  count?: number;
}

router.get("/status", async (req: Request, res: Response) => {
  const tdb = req.tenantDb!;

  // Each lookup is wrapped: a missing optional table on an older database must
  // not take down the whole catalog screen.
  const safe = async <T>(fn: () => Promise<T>, fallback: T): Promise<T> => {
    try { return await fn(); } catch { return fallback; }
  };

  const crm = await safe(
    () => tdb.get<{ enabled: boolean; has_secret: boolean; distribution: boolean }>(
      `SELECT enabled, (client_secret_enc IS NOT NULL AND client_secret_enc <> '') AS has_secret,
              (distribution_enabled <> 0) AS distribution
         FROM tenant_crm_oauth_settings LIMIT 1`,
    ),
    undefined,
  );

  const mcpKeys = await safe(
    () => tdb.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM mcp_api_keys WHERE revoked_at IS NULL",
    ),
    undefined,
  );

  const mcpServer = await safe(
    () => tdb.get<{ enabled: boolean }>("SELECT enabled FROM mcp_server_config LIMIT 1"),
    undefined,
  );

  const webhooks = await safe(
    () => tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM webhooks WHERE is_active = true"),
    undefined,
  );

  const canva = await safe(
    () => tdb.get<{ enabled: boolean }>("SELECT enabled FROM tenant_canva_settings LIMIT 1"),
    undefined,
  );

  const channels = await safe(
    () => tdb.get<{ n: number }>("SELECT COUNT(*) AS n FROM publishing_channels"),
    undefined,
  );

  // Listed only when the platform admin has CRM Distribution on for this tenant.
  const crmStatus: IntegrationStatus[] = crm?.distribution
    ? [{
        key: "crm",
        status: crm.enabled && crm.has_secret ? "configured" : "available",
        detail: crm.enabled && crm.has_secret
          ? "Connected — approved material can be pushed to your CRM."
          : "Not connected yet.",
      }]
    : [];

  const statuses: IntegrationStatus[] = [
    ...crmStatus,
    {
      key: "mcp",
      status: mcpServer?.enabled ? "configured" : "available",
      detail: mcpServer?.enabled
        ? "The MCP server is enabled for this organisation."
        : "The MCP server is not enabled for this organisation.",
    },
    {
      key: "api_keys",
      status: Number(mcpKeys?.n ?? 0) > 0 ? "configured" : "available",
      detail: Number(mcpKeys?.n ?? 0) > 0
        ? `${mcpKeys!.n} active key${Number(mcpKeys!.n) === 1 ? "" : "s"}.`
        : "No API keys have been issued.",
      count: Number(mcpKeys?.n ?? 0),
    },
    {
      key: "webhooks",
      status: Number(webhooks?.n ?? 0) > 0 ? "configured" : "available",
      detail: Number(webhooks?.n ?? 0) > 0
        ? `${webhooks!.n} active webhook${Number(webhooks!.n) === 1 ? "" : "s"}.`
        : "No webhooks are configured.",
      count: Number(webhooks?.n ?? 0),
    },
    {
      key: "canva",
      status: canva?.enabled ? "configured" : "available",
      detail: canva?.enabled
        ? "Connected — designers can open and save Canva designs."
        : "Not connected yet.",
    },
    {
      key: "publishing",
      status: Number(channels?.n ?? 0) > 0 ? "configured" : "available",
      detail: Number(channels?.n ?? 0) > 0
        ? `${channels!.n} channel${Number(channels!.n) === 1 ? "" : "s"} configured.`
        : "No publishing channels are configured.",
      count: Number(channels?.n ?? 0),
    },
    {
      key: "ai",
      // Server-wide, not per tenant: the model key is deployment configuration.
      status: isAiAvailable() ? "configured" : "unavailable",
      detail: isAiAvailable()
        ? "An AI model is configured for this deployment."
        : "No AI model is configured for this deployment. AI features report themselves unavailable rather than failing.",
    },
    {
      key: "api_docs",
      status: "configured",
      detail: "The full OpenAPI specification is served from this deployment.",
    },
  ];

  res.json({ integrations: statuses });
});

export default router;
