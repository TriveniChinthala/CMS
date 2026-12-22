// AI Feature 1 — Allowed / Prohibited Terms Management.
//
// Mounted at /api/terminology-rules. Reads and CREATE are open to any tenant
// user: the "inline teaching" flow on the document detail page (select text ->
// "Mark as Prohibited") is used by reviewers, not only by tenant admins, and
// blocking it behind the admin gate would make the feature unusable for the
// people who actually notice bad wording. Edit / delete / bulk CSV import stay
// tenant-admin-only, because those change or remove rules other people rely on.
import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth";
import { requireTenantAdmin } from "../middleware/requireTenantAdmin";
import { db as rawDb } from "../db/pg/index";
import { writeAudit } from "../services/audit";
import {
  listTerminologyRules,
  getTerminologyRule,
  createTerminologyRule,
  updateTerminologyRule,
  deleteTerminologyRule,
  importTerminologyRulesCsv,
  DuplicateTermError,
  TERM_TYPES,
  TERM_SEVERITIES,
  type TermType,
  type TermSeverity,
  type TerminologyRuleInput,
} from "../services/terminologyRules";

const router: IRouter = Router();
router.use(requireUser);

function parseBody(body: Record<string, unknown>): TerminologyRuleInput | { error: string } {
  const term = typeof body.term === "string" ? body.term.trim() : "";
  if (!term || term.length > 200) return { error: "invalid_term" };

  const termType = typeof body.term_type === "string" ? body.term_type.trim().toLowerCase() : "";
  if (!(TERM_TYPES as readonly string[]).includes(termType)) return { error: "invalid_term_type" };

  const severityRaw = typeof body.severity === "string" ? body.severity.trim().toLowerCase() : "error";
  if (!(TERM_SEVERITIES as readonly string[]).includes(severityRaw)) return { error: "invalid_severity" };

  const scopeBrandId = body.scope_brand_id == null || body.scope_brand_id === ""
    ? null
    : Number(body.scope_brand_id);
  if (scopeBrandId != null && !Number.isFinite(scopeBrandId)) return { error: "invalid_scope_brand_id" };

  const country = typeof body.scope_country_code === "string" ? body.scope_country_code.trim() : "";
  if (country.length > 3) return { error: "invalid_scope_country_code" };

  const language = typeof body.scope_language === "string" ? body.scope_language.trim() : "";
  if (language.length > 10) return { error: "invalid_scope_language" };

  const str = (v: unknown, max: number): string | null => {
    if (typeof v !== "string") return null;
    const s = v.trim();
    return s ? s.slice(0, max) : null;
  };

  return {
    term,
    termType: termType as TermType,
    preferredAlternative: str(body.preferred_alternative, 200),
    category: str(body.category, 60),
    scopeBrandId,
    scopeCountryCode: country || null,
    scopeLanguage: language || "en",
    reason: str(body.reason, 1000),
    severity: severityRaw as TermSeverity,
  };
}

router.get("/", async (req: Request, res: Response) => {
  const q = req.query;
  const num = (v: unknown): number | undefined => {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const result = await listTerminologyRules(req.tenantDb!, {
    termType: typeof q.term_type === "string" ? q.term_type : undefined,
    category: typeof q.category === "string" ? q.category : undefined,
    scopeBrandId: num(q.scope_brand_id),
    scopeCountryCode: typeof q.scope_country_code === "string" ? q.scope_country_code : undefined,
    q: typeof q.q === "string" ? q.q : undefined,
    includeInactive: q.include_inactive === "1" || q.include_inactive === "true",
    page: num(q.page),
    pageSize: num(q.page_size),
  });
  res.json(result);
});

router.get("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const rule = await getTerminologyRule(req.tenantDb!, id);
  if (!rule) { res.status(404).json({ error: "not_found" }); return; }
  res.json(rule);
});

router.post("/", async (req: Request, res: Response) => {
  const parsed = parseBody((req.body ?? {}) as Record<string, unknown>);
  if ("error" in parsed) { res.status(400).json({ error: parsed.error }); return; }
  try {
    const rule = await createTerminologyRule(req.tenantDb!, parsed, req.session.userId!);
    await writeAudit(rawDb, {
      actorId: req.session.userId!, actorType: "user", ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
      action: "terminology_rule.created", targetType: "terminology_rules", targetId: rule.id,
      after: { tenant_id: req.tenantId, term: rule.term, term_type: rule.term_type, severity: rule.severity },
    });
    res.status(201).json(rule);
  } catch (err) {
    if (err instanceof DuplicateTermError) {
      res.status(409).json({ error: "term_exists", existing_id: err.existingId });
      return;
    }
    throw err;
  }
});

router.put("/:id", requireTenantAdmin, async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const parsed = parseBody((req.body ?? {}) as Record<string, unknown>);
  if ("error" in parsed) { res.status(400).json({ error: parsed.error }); return; }
  const before = await getTerminologyRule(req.tenantDb!, id);
  if (!before) { res.status(404).json({ error: "not_found" }); return; }
  try {
    const rule = await updateTerminologyRule(req.tenantDb!, id, parsed);
    if (!rule) { res.status(404).json({ error: "not_found" }); return; }
    await writeAudit(rawDb, {
      actorId: req.session.userId!, actorType: "user", ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
      action: "terminology_rule.updated", targetType: "terminology_rules", targetId: id,
      before: { term: before.term, term_type: before.term_type, severity: before.severity },
      after: { term: rule.term, term_type: rule.term_type, severity: rule.severity },
    });
    res.json(rule);
  } catch (err) {
    if (err instanceof DuplicateTermError) {
      res.status(409).json({ error: "term_exists", existing_id: err.existingId });
      return;
    }
    throw err;
  }
});

// Soft delete — is_active = false, so historical term_scan_results still join.
router.delete("/:id", requireTenantAdmin, async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const ok = await deleteTerminologyRule(req.tenantDb!, id);
  if (!ok) { res.status(404).json({ error: "not_found" }); return; }
  await writeAudit(rawDb, {
    actorId: req.session.userId!, actorType: "user", ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    action: "terminology_rule.deactivated", targetType: "terminology_rules", targetId: id,
  });
  res.json({ ok: true });
});

/**
 * CSV import. The body is JSON `{ csv: "<file contents>" }` rather than a
 * multipart upload: the payload is a small text file, the frontend already has
 * it in memory from a FileReader, and this keeps the endpoint free of multer
 * wiring for what is ultimately a string.
 */
router.post("/import", requireTenantAdmin, async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const csv = typeof body.csv === "string" ? body.csv : "";
  if (!csv.trim()) { res.status(400).json({ error: "invalid_csv" }); return; }
  if (csv.length > 1_000_000) { res.status(400).json({ error: "csv_too_large" }); return; }

  const scopeBrandId = body.scope_brand_id == null || body.scope_brand_id === ""
    ? null
    : Number(body.scope_brand_id);
  if (scopeBrandId != null && !Number.isFinite(scopeBrandId)) {
    res.status(400).json({ error: "invalid_scope_brand_id" }); return;
  }
  const country = typeof body.scope_country_code === "string" ? body.scope_country_code.trim() : "";

  const result = await importTerminologyRulesCsv(req.tenantDb!, csv, req.session.userId!, {
    scopeBrandId,
    scopeCountryCode: country || null,
  });
  await writeAudit(rawDb, {
    actorId: req.session.userId!, actorType: "user", ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    action: "terminology_rule.imported", targetType: "terminology_rules", targetId: null,
    after: { tenant_id: req.tenantId, imported: result.imported, skipped: result.skipped.length },
  });
  res.json(result);
});

export default router;
