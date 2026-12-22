// AI Features 2 and 3 — per-document AI Pre-Review endpoints.
//
// Mounted at root, BEFORE documentsRouter (see routes/index.ts) so it claims
// /documents/:id/ai-precheck/* first.
//
// Every model-calling route degrades rather than 500s when there is no
// ANTHROPIC_API_KEY: the run is still recorded, the deterministic terminology
// findings are still produced, and the response carries
// summary.ai_unavailable = true so the panel can show
// "AI features require API key configuration".
import { Router, type IRouter, type Request, type Response } from "express";
import { requireUser } from "../middleware/auth";
import { db as rawDb } from "../db/pg/index";
import { writeAudit } from "../services/audit";
import { canRead, getUserRoleIds, type DocumentRow } from "../services/document";
import { isAiAvailable } from "../services/aiClient";
import { runSpellingGrammarCheck } from "../services/ai/spelling-grammar-agent";
import { runPhraseSafetyCheck, getSafetySummary } from "../services/ai/phrase-safety-agent";
import {
  listRuns,
  getRun,
  getFinding,
  listFindings,
  latestRun,
  updateFindingStatus,
  attachRuleToFinding,
  FINDING_STATUSES,
  type FindingStatus,
  type PrecheckRunType,
} from "../services/ai/precheck-store";
import {
  createTerminologyRule,
  DuplicateTermError,
  TERM_TYPES,
  TERM_SEVERITIES,
  type TermType,
  type TermSeverity,
} from "../services/terminologyRules";

const router: IRouter = Router();
router.use(requireUser);

async function loadDocOrFail(req: Request, res: Response): Promise<DocumentRow | null> {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return null; }
  const doc = await req.tenantDb!.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [id]);
  if (!doc) { res.status(404).json({ error: "not_found" }); return null; }
  const roleIds = await getUserRoleIds(req.tenantDb!, req.session.userId!);
  if (!(await canRead(req.tenantDb!, roleIds, doc, req.session.userId!))) {
    res.status(403).json({ error: "forbidden" });
    return null;
  }
  return doc;
}

router.get("/documents/:id/ai-precheck/status", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const [sg, ps] = await Promise.all([
    latestRun(req.tenantDb!, doc.id, "spelling_grammar"),
    latestRun(req.tenantDb!, doc.id, "phrase_safety"),
  ]);
  res.json({
    ai_available: isAiAvailable(),
    latest: { spelling_grammar: sg ?? null, phrase_safety: ps ?? null },
  });
});

router.post("/documents/:id/ai-precheck/spelling-grammar", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const result = await runSpellingGrammarCheck(rawDb, req.tenantId!, doc.id, req.session.userId!, {
    triggeredBy: "manual",
    includeAssets: req.body?.include_assets !== false,
  });
  await writeAudit(rawDb, {
    actorId: req.session.userId!, actorType: "user", ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    action: "ai_precheck.spelling_grammar", targetType: "documents", targetId: doc.id,
    after: { tenant_id: req.tenantId, run_id: result.run_id, ...result.summary },
  });
  res.json(result);
});

router.post("/documents/:id/ai-precheck/phrase-safety", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const result = await runPhraseSafetyCheck(rawDb, req.tenantId!, doc.id, req.session.userId!, {
    triggeredBy: "manual",
    includeAssets: req.body?.include_assets !== false,
  });
  await writeAudit(rawDb, {
    actorId: req.session.userId!, actorType: "user", ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    action: "ai_precheck.phrase_safety", targetType: "documents", targetId: doc.id,
    after: { tenant_id: req.tenantId, run_id: result.run_id, ...result.summary },
  });
  res.json(result);
});

/**
 * The AI's advisory safety picture, returned TOGETHER with the live state of
 * the real enforced Fair Balance gate (services/fairBalance.ts). See
 * getSafetySummary — the two are deliberately never served separately.
 */
router.get("/documents/:id/ai-precheck/safety-summary", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  res.json(await getSafetySummary(req.tenantDb!, doc.id));
});

// Both agents in sequence. Deliberately sequential, not parallel: they share
// the same document-text gathering and asset extraction, and running them
// together also doubles the concurrent model load for no user-visible gain.
router.post("/documents/:id/ai-precheck/full", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const includeAssets = req.body?.include_assets !== false;
  const spellingGrammar = await runSpellingGrammarCheck(
    rawDb, req.tenantId!, doc.id, req.session.userId!, { triggeredBy: "manual", includeAssets },
  );
  const phraseSafety = await runPhraseSafetyCheck(
    rawDb, req.tenantId!, doc.id, req.session.userId!, { triggeredBy: "manual", includeAssets },
  );
  await writeAudit(rawDb, {
    actorId: req.session.userId!, actorType: "user", ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    action: "ai_precheck.full", targetType: "documents", targetId: doc.id,
    after: {
      tenant_id: req.tenantId,
      spelling_grammar_run_id: spellingGrammar.run_id,
      phrase_safety_run_id: phraseSafety.run_id,
      total_findings: spellingGrammar.summary.total_findings + phraseSafety.summary.total_findings,
    },
  });
  res.json({
    spelling_grammar: spellingGrammar,
    phrase_safety: phraseSafety,
    ai_available: isAiAvailable(),
    total_findings: spellingGrammar.summary.total_findings + phraseSafety.summary.total_findings,
  });
});

router.get("/documents/:id/ai-precheck/runs", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const runType = typeof req.query.run_type === "string" ? req.query.run_type : undefined;
  if (runType && runType !== "spelling_grammar" && runType !== "phrase_safety") {
    res.status(400).json({ error: "invalid_run_type" }); return;
  }
  const limit = Number(req.query.limit);
  res.json({
    runs: await listRuns(req.tenantDb!, doc.id, {
      runType: runType as PrecheckRunType | undefined,
      limit: Number.isFinite(limit) ? limit : undefined,
    }),
  });
});

router.get("/documents/:id/ai-precheck/runs/:runId", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const runId = Number(req.params.runId);
  if (!Number.isFinite(runId)) { res.status(400).json({ error: "invalid_run_id" }); return; }
  const run = await getRun(req.tenantDb!, runId);
  if (!run || run.document_id !== doc.id) { res.status(404).json({ error: "not_found" }); return; }
  res.json({ run, findings: await listFindings(req.tenantDb!, doc.id, { runId }) });
});

router.get("/documents/:id/ai-precheck/findings", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const q = req.query;
  const runId = Number(q.run_id);
  res.json({
    findings: await listFindings(req.tenantDb!, doc.id, {
      runId: Number.isFinite(runId) ? runId : undefined,
      findingType: typeof q.finding_type === "string" ? q.finding_type : undefined,
      severity: typeof q.severity === "string" ? q.severity : undefined,
      status: typeof q.status === "string" ? q.status : undefined,
    }),
  });
});

router.patch("/documents/:id/ai-precheck/findings/:findingId", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const findingId = Number(req.params.findingId);
  if (!Number.isFinite(findingId)) { res.status(400).json({ error: "invalid_finding_id" }); return; }
  const status = typeof req.body?.status === "string" ? req.body.status : "";
  if (!(FINDING_STATUSES as readonly string[]).includes(status)) {
    res.status(400).json({ error: "invalid_status" }); return;
  }
  const updated = await updateFindingStatus(
    req.tenantDb!, doc.id, findingId, status as FindingStatus, req.session.userId!,
  );
  if (!updated) { res.status(404).json({ error: "not_found" }); return; }
  res.json(updated);
});

/**
 * "Teach the AI" from a finding: turn what the agent flagged (or what it got
 * wrong) into a real terminology rule, and link the finding to it.
 *
 * The common case is the inverse of the obvious one: a reviewer marks a
 * flagged word as an ALLOWED term because the agent was wrong, which stops it
 * being flagged again on every future run.
 */
router.post("/documents/:id/ai-precheck/findings/:findingId/create-rule", async (req: Request, res: Response) => {
  const doc = await loadDocOrFail(req, res); if (!doc) return;
  const findingId = Number(req.params.findingId);
  if (!Number.isFinite(findingId)) { res.status(400).json({ error: "invalid_finding_id" }); return; }
  const finding = await getFinding(req.tenantDb!, findingId);
  if (!finding || finding.document_id !== doc.id) { res.status(404).json({ error: "not_found" }); return; }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const term = typeof body.term === "string" && body.term.trim()
    ? body.term.trim()
    : finding.original_text.trim();
  if (!term || term.length > 200) { res.status(400).json({ error: "invalid_term" }); return; }

  const termTypeRaw = typeof body.term_type === "string" ? body.term_type.trim().toLowerCase() : "allowed";
  if (!(TERM_TYPES as readonly string[]).includes(termTypeRaw)) {
    res.status(400).json({ error: "invalid_term_type" }); return;
  }
  const severityRaw = typeof body.severity === "string" ? body.severity.trim().toLowerCase() : "info";
  if (!(TERM_SEVERITIES as readonly string[]).includes(severityRaw)) {
    res.status(400).json({ error: "invalid_severity" }); return;
  }
  // Default scope is the document's own brand/country — the narrowest useful
  // scope. `scope_wide: true` opts into a tenant-wide rule.
  const wide = body.scope_wide === true;

  try {
    const rule = await createTerminologyRule(
      req.tenantDb!,
      {
        term,
        termType: termTypeRaw as TermType,
        preferredAlternative: typeof body.preferred_alternative === "string" ? body.preferred_alternative.trim() || null : null,
        category: typeof body.category === "string" ? body.category.trim() || null : null,
        reason: typeof body.reason === "string" ? body.reason.trim() || null : `Taught from an AI pre-review finding on ${doc.document_number}.`,
        severity: severityRaw as TermSeverity,
        scopeBrandId: wide ? null : doc.brand_id,
        scopeCountryCode: wide ? null : doc.target_country,
      },
      req.session.userId!,
    );
    await attachRuleToFinding(req.tenantDb!, findingId, rule.id);
    await writeAudit(rawDb, {
      actorId: req.session.userId!, actorType: "user", ipAddress: req.ip ?? null,
      userAgent: req.get("user-agent") ?? null,
      action: "terminology_rule.created_from_finding", targetType: "terminology_rules", targetId: rule.id,
      after: { tenant_id: req.tenantId, document_id: doc.id, finding_id: findingId, term: rule.term, term_type: rule.term_type },
    });
    res.status(201).json({ rule, finding: await getFinding(req.tenantDb!, findingId) });
  } catch (err) {
    if (err instanceof DuplicateTermError) {
      await attachRuleToFinding(req.tenantDb!, findingId, err.existingId);
      res.status(409).json({ error: "term_exists", existing_id: err.existingId });
      return;
    }
    throw err;
  }
});

export default router;
