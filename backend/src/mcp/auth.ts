// API-key auth for the MCP HTTP endpoint (POST /api/mcp). Deliberately
// separate from middleware/auth.ts's requireUser: MCP clients (Claude
// Desktop, etc.) authenticate with a per-tenant API key (see
// services/mcpKeys.ts), not a browser session/cookie.
import type { Request, Response, NextFunction } from "express";
import { db } from "../db/pg/index.js";
import { resolveApiKey, hasMcpScope } from "../services/mcpKeys.js";
import { getMcpConfig, checkMcpRateLimit } from "../services/mcpConfig.js";

export async function requireMcpApiKey(req: Request, res: Response, next: NextFunction): Promise<void> {
  const header = req.header("authorization") ?? "";
  const rawKey = header.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : "";
  if (!rawKey) {
    res.status(401).json({ error: "missing_api_key", detail: "Authorization: Bearer <mcp key> is required." });
    return;
  }
  const resolved = await resolveApiKey(db, rawKey);
  if (!resolved) {
    res.status(401).json({ error: "invalid_api_key" });
    return;
  }
  // A key minted only for another purpose (e.g. Pre-MLR context) must not
  // reach the MCP tools, which include writes such as save_draft_to_cms.
  if (!hasMcpScope(resolved.scopes)) {
    res.status(403).json({ error: "insufficient_scope", detail: "This key is not authorised for the MCP server." });
    return;
  }
  const config = await getMcpConfig(db, resolved.tenantId);
  if (!config.enabled) {
    res.status(403).json({ error: "mcp_disabled", detail: "The MCP server is not enabled for this tenant." });
    return;
  }
  if (!checkMcpRateLimit(resolved.keyId, config.rate_limit_per_min)) {
    res.status(429).json({ error: "rate_limited", detail: `Limit is ${config.rate_limit_per_min} calls/min.` });
    return;
  }
  req.tenantId = resolved.tenantId;
  req.mcpApiKeyId = resolved.keyId;
  next();
}
