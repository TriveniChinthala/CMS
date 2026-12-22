import { Router, type IRouter, type NextFunction, type Request, type Response } from "express";
import Anthropic, { APIError, APIConnectionError } from "@anthropic-ai/sdk";
import { db } from "../db/pg/index.js";
import { requireSuperAdmin } from "../middleware/auth.js";
import { writeAudit } from "../services/audit.js";
import { logger } from "../lib/logger.js";
import {
  decryptAnthropicApiKey, encryptAnthropicApiKey, getTenantAnthropicSettings,
  publicTenantAnthropic, type TenantAnthropicRow,
} from "../services/tenantAnthropic.js";

const router: IRouter = Router();
router.use(requireSuperAdmin);
const UNLOCK_TTL_MS = 10 * 60 * 1000;

function requireUnlock(req: Request, res: Response, next: NextFunction): void {
  const at = req.session.emailConfigUnlockedAt;
  if (typeof at !== "number" || Date.now() - at >= UNLOCK_TTL_MS) {
    res.status(403).json({ error: "password_required" }); return;
  }
  next();
}
async function tenantIdFor(req: Request, res: Response): Promise<number | null> {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) { res.status(400).json({ error: "invalid_tenant_id" }); return null; }
  if (!await db.get("SELECT id FROM tenants WHERE id = ?", [id])) { res.status(404).json({ error: "tenant_not_found" }); return null; }
  return id;
}
function audit(req: Request, tenantId: number, action: string, after: unknown) {
  return writeAudit(db, { actorId: req.session.adminId!, actorType: "admin", tenantId, action,
    targetType: "tenant_anthropic_settings", targetId: tenantId, after,
    ipAddress: req.ip ?? null, userAgent: req.get("user-agent") ?? null });
}

router.get("/tenants/:id/anthropic/summary", async (req, res) => {
  const tenantId = await tenantIdFor(req, res); if (!tenantId) return;
  res.json(publicTenantAnthropic(await getTenantAnthropicSettings(tenantId)));
});
router.get("/tenants/:id/anthropic", requireUnlock, async (req, res) => {
  const tenantId = await tenantIdFor(req, res); if (!tenantId) return;
  res.json(publicTenantAnthropic(await getTenantAnthropicSettings(tenantId)));
});
router.put("/tenants/:id/anthropic", requireUnlock, async (req, res) => {
  const tenantId = await tenantIdFor(req, res); if (!tenantId) return;
  const existing = await getTenantAnthropicSettings(tenantId);
  const apiKey = typeof req.body?.api_key === "string" ? req.body.api_key.trim() : "";
  const modelInput = typeof req.body?.model === "string" ? req.body.model.trim() : "";
  if (apiKey && !apiKey.startsWith("sk-ant-")) { res.status(400).json({ error: "invalid_api_key" }); return; }
  if (modelInput.length > 160) { res.status(400).json({ error: "invalid_model" }); return; }
  const now = new Date().toISOString();
  const key = apiKey ? encryptAnthropicApiKey(apiKey) : existing?.api_key_enc ?? null;
  const enabled = Boolean(req.body?.enabled) && Boolean(key) ? 1 : 0;
  const model = modelInput || existing?.model || null;
  await db.run(
    `INSERT INTO tenant_anthropic_settings (tenant_id, api_key_enc, enabled, model, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (tenant_id) DO UPDATE SET api_key_enc = EXCLUDED.api_key_enc, enabled = EXCLUDED.enabled,
       model = EXCLUDED.model, updated_at = EXCLUDED.updated_at`,
    [tenantId, key, enabled, model, now, now],
  );
  const updated = await getTenantAnthropicSettings(tenantId);
  await audit(req, tenantId, "anthropic.updated", { enabled: Boolean(enabled), has_api_key: Boolean(key), model });
  res.json(publicTenantAnthropic(updated));
});
router.post("/tenants/:id/anthropic/test", requireUnlock, async (req, res) => {
  const tenantId = await tenantIdFor(req, res); if (!tenantId) return;
  const existing = await getTenantAnthropicSettings(tenantId);
  const supplied = typeof req.body?.api_key === "string" ? req.body.api_key.trim() : "";
  let apiKey = supplied;
  try { if (!apiKey && existing?.api_key_enc) apiKey = decryptAnthropicApiKey(existing.api_key_enc); }
  catch { res.status(400).json({ error: "stored_key_invalid" }); return; }
  if (!apiKey) { res.status(400).json({ error: "incomplete_config" }); return; }
  try {
    const client = new Anthropic({ apiKey });
    await client.models.list({ limit: 1 });
    await audit(req, tenantId, "anthropic.tested", { success: true });
    res.json({ ok: true });
  } catch (err) {
    let error = "connection_failed";
    let message = "Anthropic could not complete the connection test.";
    if (err instanceof APIConnectionError) {
      error = "network_unreachable";
      message = "The CMS server cannot reach api.anthropic.com. Check its internet, proxy, firewall, and DNS settings.";
    } else if (err instanceof APIError) {
      if (err.status === 401) { error = "authentication_failed"; message = "Anthropic rejected this API key. It may be incorrect, revoked, or expired."; }
      else if (err.status === 403) { error = "permission_denied"; message = "This API key does not have permission to list Anthropic models."; }
      else if (err.status === 429) { error = "rate_limited"; message = "Anthropic rate-limited the test. Wait a moment and try again."; }
      else if (err.status === 400) { error = "request_rejected"; message = "Anthropic rejected the request. Check the account or workspace spending limits."; }
      else if ((err.status ?? 0) >= 500) { error = "provider_unavailable"; message = "Anthropic is temporarily unavailable. Try again shortly."; }
    }
    logger.warn({ err, tenantId, error }, "anthropic connection test failed");
    await audit(req, tenantId, "anthropic.tested", { success: false, error });
    res.status(422).json({ ok: false, error, message });
  }
});
export default router;
