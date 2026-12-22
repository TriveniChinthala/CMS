/**
 * /api/admin/risk-config — tenant-admin control over the 8 compliance-risk
 * factor weights (migration 053). Mounted behind requireTenantAdmin in
 * routes/admin/index.ts.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index.js";
import { writeAudit } from "../../services/audit.js";
import {
  listRiskConfig,
  RISK_FACTOR_CODES,
  type RiskFactorCode,
} from "../../services/analytics/risk-scorer.js";

const router: IRouter = Router();

router.get("/", async (req: Request, res: Response) => {
  res.json({ factors: await listRiskConfig(req.tenantDb!) });
});

/**
 * PATCH /api/admin/risk-config
 * Body: { factors: [{ factor_code, weight?, is_active? }, ...] }
 *
 * Weights are relative, not percentages — the scorer divides by the sum of
 * active weights — so no "must total 100" validation is imposed. A factor set
 * is_active=false drops out of both numerator and denominator, which
 * re-normalises the remaining factors rather than deflating every score.
 */
router.patch("/", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { factors?: unknown };
  if (!Array.isArray(body.factors) || body.factors.length === 0) {
    res.status(400).json({ error: "factors_required" });
    return;
  }

  const valid = new Set<string>(RISK_FACTOR_CODES);
  const updates: Array<{ code: RiskFactorCode; weight?: number; isActive?: boolean }> = [];
  for (const raw of body.factors) {
    const f = (raw ?? {}) as { factor_code?: unknown; weight?: unknown; is_active?: unknown };
    const code = String(f.factor_code ?? "");
    if (!valid.has(code)) {
      res.status(400).json({ error: "unknown_factor_code", factor_code: code });
      return;
    }
    const entry: { code: RiskFactorCode; weight?: number; isActive?: boolean } = {
      code: code as RiskFactorCode,
    };
    if (f.weight !== undefined) {
      const w = Number(f.weight);
      if (!Number.isFinite(w) || w < 0 || w > 100) {
        res.status(400).json({ error: "invalid_weight", factor_code: code });
        return;
      }
      entry.weight = w;
    }
    if (f.is_active !== undefined) entry.isActive = Boolean(f.is_active);
    updates.push(entry);
  }

  const before = await listRiskConfig(req.tenantDb!);
  for (const u of updates) {
    // `? IS NULL` with a genuinely null bound value throws "could not determine
    // data type of parameter" on this driver, so the SQL is branched in JS
    // rather than leaning on COALESCE(?, col) for the optional fields.
    const sets: string[] = [];
    const params: unknown[] = [];
    if (u.weight !== undefined) { sets.push("weight = ?"); params.push(u.weight); }
    if (u.isActive !== undefined) { sets.push("is_active = ?"); params.push(u.isActive); }
    if (sets.length === 0) continue;
    params.push(u.code);
    await req.tenantDb!.run(
      `UPDATE risk_score_config SET ${sets.join(", ")} WHERE factor_code = ?`,
      params,
    );
  }
  const after = await listRiskConfig(req.tenantDb!);

  void writeAudit(rawDb, {
    actorId: req.session.userId!,
    actorType: "user",
    action: "admin.risk_config_update",
    tenantId: req.tenantId,
    module: "admin",
    entityType: "risk_score_config",
    entityId: String(req.tenantId),
    entityLabel: "Compliance risk score weights",
    before: { factors: before },
    after: { factors: after },
    reason: "risk factor weights updated",
    source: "ui",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  }).catch(() => undefined);

  res.json({ factors: after });
});

export default router;
