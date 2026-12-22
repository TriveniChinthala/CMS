// Tenant-admin CRUD for regulatory_rules. Mounted at
// /api/admin/regulatory-rules behind requireTenantAdmin. Every AI/MCP
// feature reading these rules (see services/regulatoryRules.ts's header
// comment) now reflects edits here immediately — no migration needed to add
// a country or change rule text.
import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index";
import { writeAudit } from "../../services/audit";
import {
  listRegulatoryRules, getRegulatoryRule, createRegulatoryRule, updateRegulatoryRule, deleteRegulatoryRule,
  isValidRuleKey, RULE_TYPES, CHECK_METHODS,
} from "../../services/regulatoryRules";

const router: IRouter = Router();
const SEVERITIES = ["must", "should", "info"];

// Innovation Feature 4 accepts the descriptive/automation fields too. All are
// optional, so the pre-existing three-field create/update payloads still work
// unchanged.
function optionalString(v: unknown, max = 4000): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  const s = String(v).trim();
  return s.length > max ? s.slice(0, max) : s;
}

function auditCtx(req: Request) {
  return {
    actorId: req.session.userId!,
    actorType: "user" as const,
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  };
}

router.get("/", async (req: Request, res: Response) => {
  const countryCode = typeof req.query.country_code === "string" ? req.query.country_code : undefined;
  res.json({ rules: await listRegulatoryRules(req.tenantDb!, { countryCode }) });
});

router.post("/", async (req: Request, res: Response) => {
  const body = req.body ?? {};
  const countryCode = typeof body.countryCode === "string" ? body.countryCode.trim() : "";
  const ruleKey = typeof body.ruleKey === "string" ? body.ruleKey.trim() : "";
  const ruleText = typeof body.ruleText === "string" ? body.ruleText.trim() : "";
  const severity = body.severity;

  if (countryCode.length !== 3) { res.status(400).json({ error: "invalid_country_code" }); return; }
  if (!isValidRuleKey(ruleKey)) { res.status(400).json({ error: "invalid_rule_key", detail: "lowercase letters, digits, underscores; must start with a letter" }); return; }
  if (!ruleText || ruleText.length > 1000) { res.status(400).json({ error: "invalid_rule_text" }); return; }
  if (!SEVERITIES.includes(severity)) { res.status(400).json({ error: "invalid_severity" }); return; }

  const ruleType = body.ruleType === undefined ? undefined : String(body.ruleType);
  const checkMethod = body.checkMethod === undefined ? undefined : String(body.checkMethod);
  if (ruleType !== undefined && !(RULE_TYPES as readonly string[]).includes(ruleType)) {
    res.status(400).json({ error: "invalid_rule_type", allowed: RULE_TYPES }); return;
  }
  if (checkMethod !== undefined && !(CHECK_METHODS as readonly string[]).includes(checkMethod)) {
    res.status(400).json({ error: "invalid_check_method", allowed: CHECK_METHODS }); return;
  }

  try {
    const row = await createRegulatoryRule(req.tenantDb!, {
      countryCode, ruleKey, ruleText, severity,
      ruleCode: optionalString(body.ruleCode, 120),
      ruleName: optionalString(body.ruleName, 200),
      ruleDescription: optionalString(body.ruleDescription),
      ruleType, checkMethod,
      regulationReference: optionalString(body.regulationReference, 300),
      guidanceText: optionalString(body.guidanceText),
      automatedCheckConfig: body.automatedCheckConfig,
      sortOrder: Number.isFinite(Number(body.sortOrder)) ? Number(body.sortOrder) : undefined,
    });
    await writeAudit(rawDb, {
      ...auditCtx(req), action: "regulatory_rule.created", targetType: "regulatory_rules", targetId: row.id,
      after: { tenant_id: req.tenantId, ...row },
    });
    res.status(201).json(row);
  } catch (err) {
    if (err instanceof Error && (err.message === "rule_key_exists" || err.message === "rule_code_exists")) {
      res.status(409).json({ error: err.message });
      return;
    }
    throw err;
  }
});

router.put("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const body = req.body ?? {};
  const ruleText = typeof body.ruleText === "string" ? body.ruleText.trim() : undefined;
  const severity = body.severity !== undefined ? body.severity : undefined;
  if (ruleText !== undefined && (!ruleText || ruleText.length > 1000)) { res.status(400).json({ error: "invalid_rule_text" }); return; }
  if (severity !== undefined && !SEVERITIES.includes(severity)) { res.status(400).json({ error: "invalid_severity" }); return; }

  const ruleType = body.ruleType === undefined ? undefined : String(body.ruleType);
  const checkMethod = body.checkMethod === undefined ? undefined : String(body.checkMethod);
  if (ruleType !== undefined && !(RULE_TYPES as readonly string[]).includes(ruleType)) {
    res.status(400).json({ error: "invalid_rule_type", allowed: RULE_TYPES }); return;
  }
  if (checkMethod !== undefined && !(CHECK_METHODS as readonly string[]).includes(checkMethod)) {
    res.status(400).json({ error: "invalid_check_method", allowed: CHECK_METHODS }); return;
  }

  const before = await getRegulatoryRule(req.tenantDb!, id);
  if (!before) { res.status(404).json({ error: "not_found" }); return; }
  const after = await updateRegulatoryRule(req.tenantDb!, id, {
    ruleText, severity,
    ruleName: optionalString(body.ruleName, 200) ?? undefined,
    ruleDescription: optionalString(body.ruleDescription) ?? undefined,
    ruleType, checkMethod,
    regulationReference: optionalString(body.regulationReference, 300),
    guidanceText: optionalString(body.guidanceText),
    automatedCheckConfig: body.automatedCheckConfig,
    isActive: body.isActive === undefined ? undefined : (body.isActive ? 1 : 0),
    sortOrder: Number.isFinite(Number(body.sortOrder)) ? Number(body.sortOrder) : undefined,
  });
  await writeAudit(rawDb, {
    ...auditCtx(req), action: "regulatory_rule.updated", targetType: "regulatory_rules", targetId: id, before, after,
  });
  res.json(after);
});

router.delete("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const before = await getRegulatoryRule(req.tenantDb!, id);
  if (!before) { res.status(404).json({ error: "not_found" }); return; }
  await deleteRegulatoryRule(req.tenantDb!, id);
  await writeAudit(rawDb, {
    ...auditCtx(req), action: "regulatory_rule.deleted", targetType: "regulatory_rules", targetId: id, before,
  });
  res.json({ ok: true });
});

export default router;
