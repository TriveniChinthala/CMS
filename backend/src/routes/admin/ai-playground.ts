// Phase 5 — AI ecosystem playground. Lets a tenant admin browse the 9 MCP
// tools (same registry an external AI client sees — mcp/toolRegistry.ts)
// and invoke one directly over a session, without needing a real API key or
// external MCP client. Calls are logged to mcp_audit_log with a null
// api_key_id, which already distinguishes them from real external calls.
import { Router, type IRouter, type Request, type Response } from "express";
import { z } from "zod";
import { db as rawDb } from "../../db/pg/index";
import { TOOLS, getToolByName, describeToolParams, McpToolError } from "../../mcp/toolRegistry";
import { makeMcpToolContext } from "../../mcp/tools";
import { recordMcpCall } from "../../services/mcpAudit";

const router: IRouter = Router();

// Tools that create or change CMS records; the Playground labels them so an
// administrator knows a test invocation writes real (tenant) data.
const WRITE_TOOLS = new Set(["save_draft_to_cms"]);

router.get("/tools", (_req: Request, res: Response) => {
  res.json({
    tools: TOOLS.map((t) => ({
      name: t.name,
      description: t.description,
      params: describeToolParams(t),
      writes: WRITE_TOOLS.has(t.name),
    })),
  });
});

router.post("/tools/:name/invoke", async (req: Request, res: Response) => {
  const tool = getToolByName(String(req.params.name));
  if (!tool) { res.status(404).json({ error: "unknown_tool" }); return; }

  const parsed = z.object(tool.inputSchema).safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "invalid_args", detail: parsed.error.flatten() });
    return;
  }

  const ctx = makeMcpToolContext(rawDb, req.tenantId!);
  const startedAt = Date.now();
  try {
    const result = await tool.run(ctx, parsed.data);
    await recordMcpCall(ctx.tdb, {
      apiKeyId: null, toolName: tool.name, request: parsed.data, status: "success", durationMs: Date.now() - startedAt,
    });
    res.json({ result });
  } catch (err) {
    const message = err instanceof McpToolError || err instanceof Error ? err.message : "tool_failed";
    await recordMcpCall(ctx.tdb, {
      apiKeyId: null, toolName: tool.name, request: parsed.data, status: "error", errorMessage: message, durationMs: Date.now() - startedAt,
    });
    res.status(400).json({ error: "tool_failed", detail: message });
  }
});

export default router;
