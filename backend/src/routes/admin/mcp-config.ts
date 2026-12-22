// Tenant-admin MCP server configuration + audit log viewer. Mounted at
// /api/admin/mcp-config behind requireTenantAdmin (see routes/admin/index.ts).
import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index";
import { writeAudit } from "../../services/audit";
import { getMcpConfig, updateMcpConfig } from "../../services/mcpConfig";
import { listMcpAuditLog } from "../../services/mcpAudit";

const router: IRouter = Router();

router.get("/", async (req: Request, res: Response) => {
  res.json(await getMcpConfig(rawDb, req.tenantId!));
});

router.put("/", async (req: Request, res: Response) => {
  const body = req.body ?? {};
  const patch: { enabled?: boolean; rateLimitPerMin?: number; allowedTools?: string[] } = {};
  if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);
  if (body.rate_limit_per_min !== undefined) {
    const n = Number(body.rate_limit_per_min);
    if (!Number.isInteger(n) || n < 1 || n > 1000) { res.status(400).json({ error: "invalid_rate_limit" }); return; }
    patch.rateLimitPerMin = n;
  }
  if (body.allowed_tools !== undefined) {
    if (!Array.isArray(body.allowed_tools) || !body.allowed_tools.every((t: unknown) => typeof t === "string")) {
      res.status(400).json({ error: "invalid_allowed_tools" }); return;
    }
    patch.allowedTools = body.allowed_tools;
  }
  const before = await getMcpConfig(rawDb, req.tenantId!);
  const after = await updateMcpConfig(rawDb, req.tenantId!, patch);
  await writeAudit(rawDb, {
    actorId: req.session.userId!,
    actorType: "user",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    action: "mcp_config.updated",
    targetType: "mcp_server_config",
    targetId: req.tenantId!,
    before,
    after,
  });
  res.json(after);
});

router.get("/audit-log", async (req: Request, res: Response) => {
  const limit = req.query.limit ? Number(req.query.limit) : undefined;
  const before = req.query.before ? Number(req.query.before) : undefined;
  res.json({ events: await listMcpAuditLog(req.tenantDb!, { limit, before }) });
});

export default router;
