// ---------------------------------------------------------------------------
// Roadmap #38 — AI ecosystem connectors.
//
// Serves ready-to-paste client configuration for this tenant's MCP server.
// Mounted at /api/admin/mcp-connectors behind requireTenantAdmin (see
// routes/admin/index.ts), alongside the mcp-keys CRUD it builds on.
//
// Two verbs, deliberately split by side effect:
//
//   GET  /            — renders every config against a PLACEHOLDER key. Safe to
//                       browse, poll, or screenshot; mints nothing.
//   POST /            — mints a real MCP key (same services/mcpKeys.ts path the
//                       Settings > AI Connections screen uses) and renders the
//                       same configs with that key already substituted, plus
//                       the raw key once.
//
// Rendering the real key on GET was the obvious alternative and is not
// possible: mcpKeys.ts stores only a SHA-256 hash, so no endpoint can ever
// reproduce an existing key's plaintext. Minting on GET was the other option
// and was rejected — a GET that creates a credential every time an admin opens
// the screen would litter the tenant with live keys.
// ---------------------------------------------------------------------------
import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index";
import { writeAudit } from "../../services/audit";
import { createApiKey } from "../../services/mcpKeys";
import {
  buildConnectorConfigs,
  buildConnectionDocs,
  sanitizeServerName,
  normalizeBaseUrl,
  API_KEY_PLACEHOLDER,
} from "../../services/mcpConnectors";

const router: IRouter = Router();

/**
 * Public origin of this deployment.
 *
 * app.ts sets `trust proxy`, so req.protocol already reflects
 * X-Forwarded-Proto behind the load balancer and req.get("host") the
 * externally-visible host. That is the same thing routes/sso.ts derives its
 * redirect URIs from, so a config generated here points at the same origin an
 * SSO round-trip would.
 */
function publicBaseUrl(req: Request): string {
  return normalizeBaseUrl(`${req.protocol}://${req.get("host") ?? "localhost"}`);
}

/**
 * @openapi
 * components:
 *   schemas:
 *     McpConnectorConfigs:
 *       type: object
 *       required: [endpointUrl, serverName, authHeaderName, authScheme, claudeDesktop, cursor, vscode, chatgpt]
 *       properties:
 *         endpointUrl:
 *           type: string
 *           description: Absolute URL of this tenant's MCP Streamable HTTP endpoint.
 *         serverName:
 *           type: string
 *           description: Identifier the client lists the server under.
 *         authHeaderName:
 *           type: string
 *           description: Always "Authorization".
 *         authScheme:
 *           type: string
 *           description: Always "Bearer".
 *         claudeDesktop:
 *           type: object
 *           description: claude_desktop_config.json content (mcp-remote stdio bridge).
 *         cursor:
 *           type: object
 *           description: .cursor/mcp.json content (native remote).
 *         vscode:
 *           type: object
 *           description: .vscode/mcp.json content (native remote, `servers` key).
 *         chatgpt:
 *           type: object
 *           required: [supported, reason]
 *           properties:
 *             supported:
 *               type: boolean
 *             reason:
 *               type: string
 *             openApiUrl:
 *               type: string
 *               nullable: true
 */

/**
 * @openapi
 * /admin/mcp-connectors:
 *   get:
 *     tags: [adminMcpConnectors]
 *     summary: Connector configs rendered with a placeholder key
 *     description: >-
 *       Client configuration for Claude Desktop, Cursor and VS Code pointing at this
 *       tenant's MCP endpoint, using a placeholder in place of an API key. Mints
 *       nothing. Tenant Admin only.
 *     parameters:
 *       - in: query
 *         name: serverName
 *         schema: { type: string }
 *         description: Identifier the client lists the server under. Defaults to "sciagen-cms".
 *     responses:
 *       '200':
 *         description: The configs, plus a generated markdown walkthrough.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 configs:
 *                   $ref: '#/components/schemas/McpConnectorConfigs'
 *                 docs: { type: string }
 *                 usesPlaceholderKey: { type: boolean }
 */
router.get("/", (req: Request, res: Response) => {
  const input = {
    baseUrl: publicBaseUrl(req),
    apiKey: API_KEY_PLACEHOLDER,
    serverName: sanitizeServerName(
      typeof req.query.serverName === "string" ? req.query.serverName : undefined,
    ),
  };
  res.json({
    configs: buildConnectorConfigs(input),
    docs: buildConnectionDocs(input),
    usesPlaceholderKey: true,
  });
});

/**
 * @openapi
 * /admin/mcp-connectors:
 *   post:
 *     tags: [adminMcpConnectors]
 *     summary: Mint a key and render the connector configs around it
 *     description: >-
 *       Creates a new MCP API key for this tenant and returns the Claude Desktop,
 *       Cursor and VS Code configs with that key already substituted, so an admin can
 *       paste them without hand-editing. The raw key is returned exactly once — it is
 *       stored only as a SHA-256 hash. Tenant Admin only.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name]
 *             properties:
 *               name:
 *                 type: string
 *                 description: Label for the key, 1-120 characters.
 *               serverName:
 *                 type: string
 *     responses:
 *       '201':
 *         description: The new key and the configs containing it.
 *       '400':
 *         description: invalid_name
 */
router.post("/", async (req: Request, res: Response) => {
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  if (!name || name.length > 120) { res.status(400).json({ error: "invalid_name" }); return; }

  const { row, rawKey } = await createApiKey(req.tenantDb!, { name, createdBy: req.session.userId! });
  await writeAudit(rawDb, {
    actorId: req.session.userId!,
    actorType: "user",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    // Distinct from mcp_api_key.created so the audit trail shows which keys
    // were minted by the connector flow rather than the plain key screen.
    action: "mcp_connector.key_created",
    targetType: "mcp_api_keys",
    targetId: row.id,
    after: { tenant_id: req.tenantId, name, key_prefix: row.key_prefix },
  });

  const input = {
    baseUrl: publicBaseUrl(req),
    apiKey: rawKey,
    serverName: sanitizeServerName(
      typeof req.body?.serverName === "string" ? req.body.serverName : undefined,
    ),
  };
  res.status(201).json({
    key: row,
    rawKey,
    configs: buildConnectorConfigs(input),
    docs: buildConnectionDocs(input),
    usesPlaceholderKey: false,
  });
});

export default router;
