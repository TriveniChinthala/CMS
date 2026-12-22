// Builds one McpServer instance per request (stateless mode — see routes/mcp.ts)
// registering the 9 pharma-compliance tools (defined in toolRegistry.ts,
// shared with the Phase 5 admin playground) against a single tenant's data.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getMcpConfig } from "../services/mcpConfig.js";
import { recordMcpCall } from "../services/mcpAudit.js";
import { makeMcpToolContext } from "./tools.js";
import { TOOLS, McpToolError } from "./toolRegistry.js";
import type { Db } from "../db/pg/index.js";

export async function buildMcpServer(db: Db, tenantId: number, apiKeyId: number | null): Promise<McpServer> {
  const config = await getMcpConfig(db, tenantId);
  const allowAll = config.allowed_tools.includes("*");
  const ctx = makeMcpToolContext(db, tenantId);

  const server = new McpServer({ name: "sciagen-cms-mcp", version: "1.0.0" });

  for (const tool of TOOLS) {
    if (!allowAll && !config.allowed_tools.includes(tool.name)) continue;
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.inputSchema },
      async (args: Record<string, unknown>) => {
        const startedAt = Date.now();
        try {
          const result = await tool.run(ctx, args);
          await recordMcpCall(ctx.tdb, {
            apiKeyId, toolName: tool.name, request: args, status: "success", durationMs: Date.now() - startedAt,
          });
          return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
        } catch (err) {
          const message = err instanceof McpToolError || err instanceof Error ? err.message : "tool_failed";
          await recordMcpCall(ctx.tdb, {
            apiKeyId, toolName: tool.name, request: args, status: "error", errorMessage: message, durationMs: Date.now() - startedAt,
          });
          return { content: [{ type: "text" as const, text: JSON.stringify({ error: message }) }], isError: true };
        }
      },
    );
  }

  return server;
}
