// MCP (Model Context Protocol) endpoint — lets an external AI client (e.g.
// Claude Desktop) call the 9 tools in mcp/tools.ts over Streamable HTTP,
// authenticated by API key (see mcp/auth.ts) rather than a browser session.
//
// Stateless mode: a fresh McpServer + transport is built per request (no
// sessionIdGenerator, no in-memory session store) — simplest fit for a
// stock Express app that already runs behind a normal load balancer, and
// avoids the multi-instance session-affinity problem the codebase already
// solved for express-session via connect-pg-simple (see migration 032).
import { Router, type IRouter, type Request, type Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { db } from "../db/pg/index.js";
import { requireMcpApiKey } from "../mcp/auth.js";
import { buildMcpServer } from "../mcp/server.js";
import { logger } from "../lib/logger.js";

const router: IRouter = Router();

router.post("/mcp", requireMcpApiKey, async (req: Request, res: Response) => {
  try {
    const server = await buildMcpServer(db, req.tenantId!, req.mcpApiKeyId ?? null);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    logger.error({ err }, "mcp request failed");
    if (!res.headersSent) {
      res.status(500).json({ error: "mcp_internal_error" });
    }
  }
});

export default router;
