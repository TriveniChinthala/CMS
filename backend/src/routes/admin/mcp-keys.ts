// Tenant-admin API-key management for the MCP server. Mounted at
// /api/admin/mcp-keys behind requireTenantAdmin (see routes/admin/index.ts).
// The raw key is only ever returned from POST / — never again afterward.
import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index";
import { writeAudit } from "../../services/audit";
import {
  createApiKey, listApiKeys, revokeApiKey, parseKeyScopes, KNOWN_KEY_SCOPES,
} from "../../services/mcpKeys";

const router: IRouter = Router();

function auditCtx(req: Request) {
  return {
    actorId: req.session.userId!,
    actorType: "user" as const,
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  };
}

router.get("/", async (req: Request, res: Response) => {
  // Salesforce send keys are managed by the platform administrator, not the tenant.
  const keys = await listApiKeys(req.tenantDb!);
  res.json({ keys: keys.filter((k) => !(k.scopes ?? []).includes("crm:send-email")) });
});

router.post("/", async (req: Request, res: Response) => {
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  if (!name || name.length > 120) { res.status(400).json({ error: "invalid_name" }); return; }
  const scopes = parseKeyScopes(req.body?.scopes, KNOWN_KEY_SCOPES);
  if (!scopes) {
    res.status(400).json({ error: "invalid_scopes", allowed: KNOWN_KEY_SCOPES });
    return;
  }
  const { row, rawKey } = await createApiKey(req.tenantDb!, { name, createdBy: req.session.userId!, scopes });
  await writeAudit(rawDb, {
    ...auditCtx(req),
    action: "mcp_api_key.created",
    targetType: "mcp_api_keys",
    targetId: row.id,
    after: { tenant_id: req.tenantId, name, key_prefix: row.key_prefix, scopes },
  });
  // rawKey is shown exactly once — the client must persist it now.
  res.status(201).json({ ...row, rawKey });
});

router.delete("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const target = (await listApiKeys(req.tenantDb!)).find((k) => k.id === id);
  if (target && (target.scopes ?? []).includes("crm:send-email")) {
    res.status(403).json({ error: "scope_reserved", detail: "CRM send-email keys are managed by the platform administrator." });
    return;
  }
  const revoked = await revokeApiKey(req.tenantDb!, id);
  if (!revoked) { res.status(404).json({ error: "not_found" }); return; }
  await writeAudit(rawDb, {
    ...auditCtx(req),
    action: "mcp_api_key.revoked",
    targetType: "mcp_api_keys",
    targetId: id,
  });
  res.json({ ok: true });
});

export default router;
