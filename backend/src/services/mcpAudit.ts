// Append-only audit trail for MCP tool calls (mcp_audit_log — see migration
// 035). Never throws: a logging failure must not take down a tool call.
import type { TenantDb } from "../db/pg/tenantDb.js";
import { logger } from "../lib/logger.js";

export async function recordMcpCall(
  tdb: TenantDb,
  opts: {
    apiKeyId: number | null;
    toolName: string;
    request: unknown;
    status: "success" | "error";
    errorMessage?: string;
    durationMs: number;
  },
): Promise<void> {
  try {
    await tdb.run(
      `INSERT INTO mcp_audit_log (api_key_id, tool_name, request_json, response_status, error_message, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        opts.apiKeyId,
        opts.toolName,
        JSON.stringify(opts.request ?? {}),
        opts.status,
        opts.errorMessage ?? null,
        opts.durationMs,
      ],
    );
  } catch (err) {
    logger.error({ err, tool: opts.toolName }, "mcp_audit_log write failed");
  }
}

export interface McpAuditRow {
  id: number;
  api_key_id: number | null;
  tool_name: string;
  response_status: "success" | "error";
  error_message: string | null;
  duration_ms: number | null;
  created_at: string;
}

export async function listMcpAuditLog(
  tdb: TenantDb,
  opts: { limit?: number; before?: number } = {},
): Promise<McpAuditRow[]> {
  const limit = Math.min(opts.limit ?? 50, 200);
  if (opts.before != null) {
    return tdb.all<McpAuditRow>(
      `SELECT id, api_key_id, tool_name, response_status, error_message, duration_ms, created_at
         FROM mcp_audit_log WHERE id < ? ORDER BY id DESC LIMIT ?`,
      [opts.before, limit],
    );
  }
  return tdb.all<McpAuditRow>(
    `SELECT id, api_key_id, tool_name, response_status, error_message, duration_ms, created_at
       FROM mcp_audit_log ORDER BY id DESC LIMIT ?`,
    [limit],
  );
}
