// Pre-MLR AI review: the customer-authored context for one product, as the
// single payload handed to the checklist agents.
//
// Two ways in, same URL and same payload:
//
//   * a tenant admin's session. Admin only, because the payload is a bulk read
//     that includes every submitted brief and the brand guidelines, which only
//     a tenant admin can read across authors today.
//   * Authorization: Bearer <key>, for the agents. The key must carry the
//     pre_mlr:context scope by name; the "*" scope of an MCP key does not
//     grant it.
import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { requireUser } from "../middleware/auth.js";
import { requireTenantAdmin } from "../middleware/requireTenantAdmin.js";
import { writeAudit, type AuditEntry } from "../services/audit.js";
import { checkMcpRateLimit, getMcpConfig } from "../services/mcpConfig.js";
import { hasKeyScope, KEY_SCOPE_PRE_MLR_CONTEXT, resolveApiKey } from "../services/mcpKeys.js";
import { buildPreMlrContext } from "../services/preMlrContext.js";

const CONTEXT_PATH = "/brands/:brandId/context";

type Caller = Pick<AuditEntry, "actorId" | "actorType" | "source"> & { apiKeyId?: number };

async function sendContext(req: Request, res: Response, tdb: TenantDb, tenantId: number, caller: Caller) {
  const brandId = Number(req.params.brandId);
  if (!Number.isInteger(brandId) || brandId <= 0) {
    res.status(400).json({ error: "invalid_brand_id" });
    return;
  }

  const context = await buildPreMlrContext(tdb, brandId);
  if (!context) {
    res.status(404).json({ error: "brand_not_found" });
    return;
  }

  const { apiKeyId, ...actor } = caller;
  await writeAudit(rawDb, {
    ...actor,
    action: "pre_mlr.context_read",
    targetType: "brands",
    targetId: brandId,
    tenantId,
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    after: { ...context.counts, ...(apiKeyId != null ? { api_key_id: apiKeyId } : {}) },
  });

  res.json(context);
}

// ---------------------------------------------------------------------------
// API-key access. Mounted early in routes/index.ts, before the routers whose
// router-wide requireUser would answer a session-less request with 401. A
// request with no bearer header falls through to the session route below.
// ---------------------------------------------------------------------------
export const preMlrApiKeyRouter: IRouter = Router();

preMlrApiKeyRouter.get(`/pre-mlr${CONTEXT_PATH}`, async (req: Request, res: Response, next) => {
  const header = req.header("authorization") ?? "";
  if (!header.startsWith("Bearer ")) {
    next();
    return;
  }
  const resolved = await resolveApiKey(rawDb, header.slice("Bearer ".length).trim());
  if (!resolved) {
    res.status(401).json({ error: "invalid_api_key" });
    return;
  }
  if (!hasKeyScope(resolved.scopes, KEY_SCOPE_PRE_MLR_CONTEXT)) {
    res.status(403).json({ error: "insufficient_scope", detail: `This key needs the ${KEY_SCOPE_PRE_MLR_CONTEXT} scope.` });
    return;
  }
  const config = await getMcpConfig(rawDb, resolved.tenantId);
  if (!checkMcpRateLimit(resolved.keyId, config.rate_limit_per_min)) {
    res.status(429).json({ error: "rate_limited", detail: `Limit is ${config.rate_limit_per_min} calls/min.` });
    return;
  }

  req.tenantId = resolved.tenantId;
  await sendContext(req, res, getTenantDb(rawDb, resolved.tenantId), resolved.tenantId, {
    actorId: null,
    actorType: "integration",
    source: "integration",
    apiKeyId: resolved.keyId,
  });
});

// ---------------------------------------------------------------------------
// Session access, mounted at /pre-mlr.
// ---------------------------------------------------------------------------
const router: IRouter = Router();
router.use(requireUser, requireTenantAdmin);

router.get(CONTEXT_PATH, async (req: Request, res: Response) => {
  await sendContext(req, res, req.tenantDb!, req.tenantId!, {
    actorId: req.session.userId!,
    actorType: "user",
  });
});

export default router;
