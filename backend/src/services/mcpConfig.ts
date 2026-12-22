// Per-tenant MCP server switch (mcp_server_config — migration 035). One row
// per tenant, created lazily on first read. Uses the raw db handle + explicit
// tenantId, same convention as tenant_mfa_settings in mfa.ts (a single-row-
// per-tenant config table keyed directly by tenant_id, not routed through
// the tenantDb auto-scoping wrapper).
import type { Db } from "../db/pg/index.js";

export interface McpServerConfig {
  tenant_id: number;
  enabled: boolean;
  rate_limit_per_min: number;
  allowed_tools: string[];
}

interface McpServerConfigRow {
  tenant_id: number;
  enabled: number;
  rate_limit_per_min: number;
  allowed_tools: string[];
}

function toConfig(row: McpServerConfigRow): McpServerConfig {
  return {
    tenant_id: row.tenant_id,
    enabled: row.enabled === 1,
    rate_limit_per_min: row.rate_limit_per_min,
    allowed_tools: row.allowed_tools,
  };
}

export async function getMcpConfig(db: Db, tenantId: number): Promise<McpServerConfig> {
  await db.run(
    "INSERT INTO mcp_server_config (tenant_id) VALUES (?) ON CONFLICT DO NOTHING",
    [tenantId],
  );
  const row = (await db.get(
    "SELECT tenant_id, enabled, rate_limit_per_min, allowed_tools FROM mcp_server_config WHERE tenant_id = ?",
    [tenantId],
  )) as McpServerConfigRow;
  return toConfig(row);
}

export async function updateMcpConfig(
  db: Db,
  tenantId: number,
  patch: { enabled?: boolean; rateLimitPerMin?: number; allowedTools?: string[] },
): Promise<McpServerConfig> {
  await getMcpConfig(db, tenantId); // ensure the row exists
  const row = (await db.get(
    `UPDATE mcp_server_config SET
       enabled = COALESCE(?, enabled),
       rate_limit_per_min = COALESCE(?, rate_limit_per_min),
       allowed_tools = COALESCE(?, allowed_tools),
       updated_at = now()
     WHERE tenant_id = ?
     RETURNING tenant_id, enabled, rate_limit_per_min, allowed_tools`,
    [
      patch.enabled == null ? null : patch.enabled ? 1 : 0,
      patch.rateLimitPerMin ?? null,
      patch.allowedTools ? JSON.stringify(patch.allowedTools) : null,
      tenantId,
    ],
  )) as McpServerConfigRow;
  return toConfig(row);
}

// In-memory sliding-window rate limiter, keyed by api key id. Matches the
// scale/scope of the existing throttleAuthEmail limiter in authTokens.ts —
// good enough for a single-process deployment; a multi-instance deployment
// would need this backed by a shared store, same caveat as that limiter.
const callLog = new Map<number, number[]>();

export function checkMcpRateLimit(apiKeyId: number, limitPerMin: number): boolean {
  const now = Date.now();
  const hits = (callLog.get(apiKeyId) ?? []).filter((t) => now - t < 60_000);
  if (hits.length >= limitPerMin) {
    callLog.set(apiKeyId, hits);
    return false;
  }
  hits.push(now);
  callLog.set(apiKeyId, hits);
  return true;
}
