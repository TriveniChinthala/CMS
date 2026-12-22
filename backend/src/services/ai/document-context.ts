// ---------------------------------------------------------------------------
// The full, grounded picture of a document, assembled from the tables that
// already own each part of it. Shared by AI Feature 4 (document Q&A chat) and
// AI Feature 5 (reviewer summary), which need exactly the same context.
//
// Everything here is a REAL query against a REAL table. Nothing is stubbed and
// nothing is inferred — that is the point: the model is only allowed to answer
// from this, so anything missing here becomes a question the model must refuse
// rather than guess at.
// ---------------------------------------------------------------------------

import type { TenantDb } from "../../db/pg/tenantDb.js";
import { documentCountries } from "../analytics/risk-scorer.js";
import { loadEffectiveTerminology, scopeForDocument, type EffectiveTerminology } from "../terminologyRules.js";
import { gatherDocumentText, type DocumentText } from "./document-content.js";

export interface DocumentContext {
  document: {
    id: number;
    document_number: string;
    title: string;
    content_type: string;
    version_number: number;
    created_at: string;
    updated_at: string;
    approved_at: string | null;
    expires_at: string | null;
    needs_re_review: number;
    brand_name: string | null;
    molecule_name: string | null;
    therapy_area_name: string | null;
    document_type: string | null;
    stage_name: string;
    stage_is_review: boolean;
    countries: string[];
    /** Denormalised compliance risk score (migration 053), if computed. */
    compliance_risk_score: number | null;
    compliance_risk_breakdown: unknown;
  };
  claims: {
    id: number;
    claim_text: string;
    claim_type: string;
    approval_status: string;
    /** PI sections this claim is substantiated against (claim_pi_sections). */
    pi_sections: string[];
  }[];
  pi_sections: { section_name: string; content: string | null }[];
  regulatory_rules: {
    rule_code: string | null;
    rule_key: string;
    country_code: string;
    rule_name: string | null;
    rule_text: string;
    severity: string;
    check_status: string | null;
  }[];
  terminology: EffectiveTerminology;
  precheck_findings: {
    finding_type: string;
    severity: string;
    original_text: string;
    suggested_text: string | null;
    explanation: string | null;
    location: string | null;
    status: string;
  }[];
  mlr_checklist: {
    total_applicable: number;
    by_status: Record<string, number>;
    failed_items: { item_number: number; review_area: string; checklist_item: string; notes: string | null }[];
  };
  translations: {
    target_language_label: string;
    target_country_code: string;
    translation_status: string;
    requires_update: boolean;
  }[];
  workflow_history: {
    from_stage: string;
    to_stage: string;
    performed_by: string | null;
    performed_at: string;
    comment: string | null;
    /** An admin force-advance. A real stage move, but the stage was skipped. */
    is_emergency_bypass: boolean;
    /** True when this move went backwards in the lifecycle (a send-back). */
    is_send_back: boolean;
  }[];
  /**
   * Previous-round context for AI Feature 5's briefing.
   *
   * EXCLUSIONS, matching the convention documented in
   * services/analytics/velocity-engine.ts and already applied in insights.ts /
   * my-tasks.ts / expiry.ts:
   *   - parallel-review sub-decisions (parallel_assignment_id IS NOT NULL) are
   *     NOT stage moves at all. They are excluded everywhere: counting them
   *     produces phantom zero-length stage occupancies and a "Medical Review ->
   *     Medical Review" entry in the history a model would then narrate as a
   *     real round.
   *   - emergency-bypass transitions ARE real stage moves, so they still count
   *     as rounds and still appear in the history — but they are excluded from
   *     `average_days_in_review_stage`, because a stage an admin force-advanced
   *     was never actually reviewed and would drag the average toward zero.
   */
  review_rounds: {
    round: number;
    send_backs: { from_stage: string; to_stage: string; by: string | null; at: string; comment: string | null }[];
    average_days_in_review_stage: number | null;
    /** Occupancies dropped from the average because they ended in a bypass. */
    bypassed_occupancies: number;
  };
  annotations: {
    comment: string;
    status: string;
    page: number;
    asset_name: string;
    author: string | null;
  }[];
  text: DocumentText;
}

interface StageMove {
  from_stage: string;
  to_stage: string;
  from_order: number;
  to_order: number;
  to_is_review: number;
  performed_by: string | null;
  performed_at: string;
  comment: string | null;
  is_emergency_bypass: boolean;
}

function parseTs(value: string): number {
  // document_transitions.performed_at is stored as 'YYYY-MM-DD HH:MM:SS' UTC.
  const t = Date.parse(value.includes("T") ? value : `${value.replace(" ", "T")}Z`);
  return Number.isNaN(t) ? NaN : t;
}

/**
 * Round count, the send-backs that caused each round, and how long the document
 * actually sat in review stages.
 *
 * `moves` must already exclude parallel-review sub-decisions (the caller's
 * query does). Emergency bypasses stay in the round/send-back counts — they
 * really did move the document — but the occupancy they ENDED is dropped from
 * the duration average, because a force-advanced stage was never reviewed and
 * including it reports a review speed nobody achieved.
 */
export function summariseReviewRounds(moves: StageMove[]): DocumentContext["review_rounds"] {
  const send_backs: DocumentContext["review_rounds"]["send_backs"] = [];
  const durations: number[] = [];
  let bypassed = 0;
  // Entry timestamp of the review stage the document is currently sitting in.
  let openReviewEntry: number | null = null;

  for (const m of moves) {
    if (m.to_order < m.from_order) {
      send_backs.push({
        from_stage: m.from_stage,
        to_stage: m.to_stage,
        by: m.performed_by,
        at: m.performed_at,
        comment: m.comment,
      });
    }
    // Leaving a review stage closes an occupancy.
    if (openReviewEntry != null) {
      const exitAt = parseTs(m.performed_at);
      if (m.is_emergency_bypass) {
        bypassed++;
      } else if (!Number.isNaN(exitAt) && exitAt >= openReviewEntry) {
        durations.push((exitAt - openReviewEntry) / 86_400_000);
      }
      openReviewEntry = null;
    }
    if (m.to_is_review === 1) {
      const entryAt = parseTs(m.performed_at);
      openReviewEntry = Number.isNaN(entryAt) ? null : entryAt;
    }
  }

  return {
    round: 1 + send_backs.length,
    send_backs,
    average_days_in_review_stage: durations.length
      ? Math.round((durations.reduce((a, b) => a + b, 0) / durations.length) * 10) / 10
      : null,
    bypassed_occupancies: bypassed,
  };
}

export async function buildDocumentContext(
  tdb: TenantDb,
  tenantId: number,
  documentId: number,
  opts: { includeAssets?: boolean } = {},
): Promise<DocumentContext> {
  const doc = await tdb.get<{
    id: number; document_number: string; title: string; content_type: string;
    version_number: number; created_at: string; updated_at: string;
    approved_at: string | null; expires_at: string | null; needs_re_review: number;
    brand_id: number | null; molecule_id: number | null; therapy_area_id: number | null;
    document_type_id: number | null; current_stage_id: number;
    target_country: string | null; countries_json: string | null; languages_json: string | null;
    compliance_risk_score: number | null; compliance_risk_breakdown: unknown;
  }>(
    `SELECT id, document_number, title, content_type, version_number, created_at, updated_at,
            approved_at, expires_at, needs_re_review, brand_id, molecule_id, therapy_area_id,
            document_type_id, current_stage_id, target_country, countries_json, languages_json,
            compliance_risk_score, compliance_risk_breakdown
       FROM documents WHERE id = ?`,
    [documentId],
  );
  if (!doc) throw new Error(`document ${documentId} not found`);

  const one = async <T>(sql: string, params: unknown[]): Promise<T | undefined> => tdb.get<T>(sql, params);

  const brand = doc.brand_id == null ? null
    : (await one<{ name: string }>("SELECT name FROM brands WHERE id = ?", [doc.brand_id]))?.name ?? null;
  const molecule = doc.molecule_id == null ? null
    : (await one<{ inn_name: string }>("SELECT inn_name FROM molecules WHERE id = ?", [doc.molecule_id]))?.inn_name ?? null;
  const therapyArea = doc.therapy_area_id == null ? null
    : (await one<{ name: string }>("SELECT name FROM therapy_areas WHERE id = ?", [doc.therapy_area_id]))?.name ?? null;
  const docType = doc.document_type_id == null ? null
    : (await one<{ type_label: string }>("SELECT type_label FROM content_taxonomy WHERE id = ?", [doc.document_type_id]))?.type_label ?? null;
  const stage = await one<{
    name: string; is_medical_review: number | null; is_legal_review: number | null; is_regulatory_review: number | null;
  }>(
    "SELECT name, is_medical_review, is_legal_review, is_regulatory_review FROM stages WHERE id = ?",
    [doc.current_stage_id],
  );

  // --- Claims, with the PI sections each is substantiated against ----------
  const claimRows = await tdb.all<{ id: number; claim_text: string; claim_type: string; approval_status: string }>(
    `SELECT c.id, c.claim_text, c.claim_type, c.approval_status
       FROM document_claims dc JOIN claims c ON c.id = dc.claim_id
      WHERE dc.document_id = ? ORDER BY c.id`,
    [documentId],
  );
  const claims: DocumentContext["claims"] = [];
  for (const c of claimRows) {
    const sections = await tdb.all<{ section_name: string }>(
      `SELECT s.section_name FROM claim_pi_sections cps
         JOIN pi_sections s ON s.id = cps.pi_section_id
        WHERE cps.claim_id = ?`,
      [c.id],
    );
    claims.push({ ...c, pi_sections: sections.map((s) => s.section_name) });
  }

  // --- PI for this document's brand ---------------------------------------
  const piSections = doc.brand_id == null ? [] : await tdb.all<{ section_name: string; content: string | null }>(
    `SELECT s.section_name, s.content
       FROM pi_sections s JOIN pi_documents p ON p.id = s.pi_document_id
      WHERE p.brand_id = ? AND p.status = 'active'
      ORDER BY p.id DESC, s.ordinal`,
    [doc.brand_id],
  );

  // --- Regulatory rules + this document's checklist results ---------------
  const countries = documentCountries(doc);
  const allRules = await tdb.all<{
    id: number; rule_code: string | null; rule_key: string; country_code: string;
    rule_name: string | null; rule_text: string; severity: string;
  }>(
    `SELECT id, rule_code, rule_key, country_code, rule_name, rule_text, severity
       FROM regulatory_rules WHERE is_active = 1 ORDER BY country_code, sort_order, id`,
  );
  const checkRows = await tdb.all<{ rule_id: number; status: string }>(
    "SELECT rule_id, status FROM document_regulatory_checks WHERE document_id = ?",
    [documentId],
  );
  const checkByRule = new Map(checkRows.map((r) => [r.rule_id, r.status]));
  const checkedRuleIds = new Set(checkRows.map((r) => r.rule_id));
  const regulatory_rules = allRules
    // Prefer the rules the engine actually built a checklist from; fall back to
    // country matching when no checklist has been generated yet.
    .filter((r) => (checkedRuleIds.size > 0
      ? checkedRuleIds.has(r.id)
      : countries.some((c) => c.startsWith(r.country_code.toUpperCase().slice(0, 2)))))
    .map((r) => ({
      rule_code: r.rule_code,
      rule_key: r.rule_key,
      country_code: r.country_code,
      rule_name: r.rule_name,
      rule_text: r.rule_text,
      severity: r.severity,
      check_status: checkByRule.get(r.id) ?? null,
    }));

  const terminology = await loadEffectiveTerminology(tdb, scopeForDocument(doc));

  // --- Open AI pre-review findings ----------------------------------------
  const precheck_findings = await tdb.all<DocumentContext["precheck_findings"][number]>(
    `SELECT finding_type, severity, original_text, suggested_text, explanation, location, status
       FROM ai_precheck_findings WHERE document_id = ? ORDER BY id DESC LIMIT ?`,
    [documentId, 200],
  );

  // --- MLR checklist status (real tables, migration 039) ------------------
  const mlrCounts = await tdb.all<{ status: string; n: string | number }>(
    "SELECT status, COUNT(*) AS n FROM mlr_check_results WHERE document_id = ? GROUP BY status",
    [documentId],
  );
  const by_status: Record<string, number> = {};
  for (const row of mlrCounts) by_status[row.status] = Number(row.n);
  const failed_items = await tdb.all<{ item_number: number; review_area: string; checklist_item: string; notes: string | null }>(
    `SELECT i.item_number, i.review_area, i.checklist_item, r.notes
       FROM mlr_check_results r JOIN mlr_checklist_items i ON i.id = r.checklist_item_id
      WHERE r.document_id = ? AND r.status = 'fail'
      ORDER BY i.item_number LIMIT ?`,
    [documentId, 50],
  );

  const translations = await tdb.all<DocumentContext["translations"][number]>(
    `SELECT target_language_label, target_country_code, translation_status, requires_update
       FROM document_translations WHERE source_document_id = ? ORDER BY id`,
    [documentId],
  );

  // Real stage moves only. `parallel_assignment_id IS NULL` is the same filter
  // insights.ts / my-tasks.ts / expiry.ts apply — a parallel sub-decision has
  // from_stage_id = to_stage_id and did not move the document anywhere.
  const moves = await tdb.all<{
    from_stage: string; to_stage: string; from_order: number; to_order: number;
    to_is_review: number; performed_by: string | null; performed_at: string;
    comment: string | null; is_emergency_bypass: boolean;
  }>(
    `SELECT fs.name AS from_stage, ts.name AS to_stage,
            fs.order_index AS from_order, ts.order_index AS to_order,
            (CASE WHEN ts.is_medical_review = 1 OR ts.is_legal_review = 1 OR ts.is_regulatory_review = 1
                  THEN 1 ELSE 0 END) AS to_is_review,
            u.name AS performed_by, dt.performed_at, dt.comment, dt.is_emergency_bypass
       FROM document_transitions dt
       JOIN stages fs ON fs.id = dt.from_stage_id
       JOIN stages ts ON ts.id = dt.to_stage_id
       LEFT JOIN users u ON u.id = dt.performed_by
      WHERE dt.document_id = ? AND dt.parallel_assignment_id IS NULL
      ORDER BY dt.id`,
    [documentId],
  );

  const workflow_history: DocumentContext["workflow_history"] = moves.map((m) => ({
    from_stage: m.from_stage,
    to_stage: m.to_stage,
    performed_by: m.performed_by,
    performed_at: m.performed_at,
    comment: m.comment,
    is_emergency_bypass: !!m.is_emergency_bypass,
    is_send_back: m.to_order < m.from_order,
  })).reverse().slice(0, 40);

  const review_rounds = summariseReviewRounds(moves);

  const annotations = await tdb.all<DocumentContext["annotations"][number]>(
    `SELECT a.comment, a.status, a.page, ast.file_name AS asset_name, u.name AS author
       FROM annotations a
       JOIN assets ast ON ast.id = a.asset_id
       LEFT JOIN users u ON u.id = a.author_id
      WHERE ast.document_id = ?
      ORDER BY a.id DESC LIMIT ?`,
    [documentId, 60],
  );

  const text = await gatherDocumentText(tdb, tenantId, documentId, {
    includeAssets: opts.includeAssets ?? false,
  });

  return {
    document: {
      id: doc.id,
      document_number: doc.document_number,
      title: doc.title,
      content_type: doc.content_type,
      version_number: doc.version_number,
      created_at: doc.created_at,
      updated_at: doc.updated_at,
      approved_at: doc.approved_at,
      expires_at: doc.expires_at,
      needs_re_review: doc.needs_re_review,
      brand_name: brand,
      molecule_name: molecule,
      therapy_area_name: therapyArea,
      document_type: docType,
      stage_name: stage?.name ?? "(unknown)",
      stage_is_review: !!stage && (
        (stage.is_medical_review ?? 0) === 1
        || (stage.is_legal_review ?? 0) === 1
        || (stage.is_regulatory_review ?? 0) === 1
      ),
      countries,
      compliance_risk_score: doc.compliance_risk_score,
      compliance_risk_breakdown: doc.compliance_risk_breakdown ?? null,
    },
    claims,
    pi_sections: piSections,
    regulatory_rules,
    terminology,
    precheck_findings,
    mlr_checklist: {
      total_applicable: mlrCounts.reduce((sum, r) => sum + Number(r.n), 0),
      by_status,
      failed_items,
    },
    translations,
    workflow_history,
    review_rounds,
    annotations,
    text,
  };
}

/**
 * Render the context as the prose block the model is given.
 *
 * Deliberately verbose and explicit about ABSENCE ("No claims are linked"),
 * because the grounding instruction is "answer only from this" — a silently
 * empty section reads to a model as "not provided", which is where invented
 * answers come from.
 */
export function renderContextForPrompt(ctx: DocumentContext, opts: { maxPiChars?: number } = {}): string {
  const d = ctx.document;
  const maxPi = opts.maxPiChars ?? 1500;
  const L: string[] = [];

  L.push("## DOCUMENT");
  L.push(`Number: ${d.document_number}`);
  L.push(`Title: ${d.title}`);
  L.push(`Type: ${d.document_type ?? "(not set)"} | Content type: ${d.content_type}`);
  L.push(`Brand: ${d.brand_name ?? "(none)"} | Molecule: ${d.molecule_name ?? "(none)"} | Therapy area: ${d.therapy_area_name ?? "(none)"}`);
  L.push(`Countries: ${d.countries.length ? d.countries.join(", ") : "(none set)"}`);
  L.push(`Current stage: ${d.stage_name} | Version: ${d.version_number}`);
  L.push(`Created: ${d.created_at} | Last updated: ${d.updated_at}`);
  if (d.approved_at) L.push(`Approved: ${d.approved_at}`);
  if (d.expires_at) L.push(`Expires: ${d.expires_at}`);
  if (d.needs_re_review) L.push("This document is flagged as needing re-review.");
  if (d.compliance_risk_score != null) {
    L.push(`Compliance risk score: ${d.compliance_risk_score}/100 (computed by the risk engine, not by you).`);
  }

  L.push("\n## LINKED CLAIMS");
  if (ctx.claims.length === 0) {
    L.push("No claims are linked to this document.");
  } else {
    for (const c of ctx.claims) {
      L.push(`- Claim #${c.id} [${c.claim_type}, ${c.approval_status}]: "${c.claim_text}"`
        + (c.pi_sections.length ? ` (substantiated against PI section(s): ${c.pi_sections.join("; ")})` : " (no PI section linked)"));
    }
  }

  L.push("\n## PRESCRIBING INFORMATION (linked to this brand)");
  if (ctx.pi_sections.length === 0) {
    L.push("No active Prescribing Information is linked to this document's brand.");
  } else {
    for (const s of ctx.pi_sections) {
      L.push(`### PI section: ${s.section_name}\n${(s.content ?? "").slice(0, maxPi)}`);
    }
  }

  L.push("\n## REGULATORY RULES IN SCOPE");
  if (ctx.regulatory_rules.length === 0) {
    L.push("No regulatory rules are in scope for this document's countries.");
  } else {
    for (const r of ctx.regulatory_rules) {
      L.push(`- [${r.rule_code ?? r.rule_key}] (${r.country_code}, ${r.severity})`
        + `${r.check_status ? ` status=${r.check_status}` : ""}: ${r.rule_name ?? r.rule_key} — ${r.rule_text}`);
    }
  }

  L.push("\n## TERMINOLOGY RULES IN SCOPE");
  const proh = ctx.terminology.prohibited.slice(0, 80);
  const pref = ctx.terminology.preferred.slice(0, 40);
  L.push(proh.length ? `Prohibited: ${proh.map((t) => `"${t.term}"${t.reason ? ` (${t.reason})` : ""}`).join("; ")}` : "No prohibited terms configured for this scope.");
  L.push(pref.length ? `Use instead: ${pref.map((t) => `"${t.term}" -> "${t.preferredAlternative ?? "?"}"`).join("; ")}` : "No preferred-alternative terms configured for this scope.");

  L.push("\n## AI PRE-REVIEW FINDINGS");
  if (ctx.precheck_findings.length === 0) {
    L.push("No AI pre-review has been run on this document, or it found nothing.");
  } else {
    for (const f of ctx.precheck_findings.slice(0, 60)) {
      L.push(`- [${f.finding_type}/${f.severity}/${f.status}] "${f.original_text}"`
        + `${f.suggested_text ? ` -> "${f.suggested_text}"` : ""}${f.location ? ` (${f.location})` : ""}`
        + `${f.explanation ? ` — ${f.explanation}` : ""}`);
    }
  }

  L.push("\n## MLR CHECKLIST STATUS");
  if (ctx.mlr_checklist.total_applicable === 0) {
    L.push("No MLR checklist results have been recorded for this document.");
  } else {
    L.push(`${ctx.mlr_checklist.total_applicable} recorded result(s): `
      + Object.entries(ctx.mlr_checklist.by_status).map(([k, v]) => `${k}=${v}`).join(", "));
    for (const f of ctx.mlr_checklist.failed_items) {
      L.push(`- FAILED item #${f.item_number} (${f.review_area}): ${f.checklist_item}${f.notes ? ` — note: ${f.notes}` : ""}`);
    }
  }

  L.push("\n## TRANSLATIONS");
  L.push(ctx.translations.length
    ? ctx.translations.map((t) => `- ${t.target_language_label} (${t.target_country_code}): ${t.translation_status}${t.requires_update ? " [needs update]" : ""}`).join("\n")
    : "No translations have been requested for this document.");

  L.push("\n## WORKFLOW HISTORY (most recent first, real stage moves only)");
  L.push(ctx.workflow_history.length
    ? ctx.workflow_history.map((h) =>
      `- ${h.performed_at}: ${h.from_stage} -> ${h.to_stage} by ${h.performed_by ?? "(unknown)"}`
      + `${h.is_send_back ? " [SENT BACK]" : ""}${h.is_emergency_bypass ? " [EMERGENCY BYPASS — stage force-advanced, not reviewed]" : ""}`
      + `${h.comment ? ` — "${h.comment}"` : ""}`).join("\n")
    : "This document has not moved between stages yet.");

  L.push("\n## PREVIOUS REVIEW ROUNDS");
  const rr = ctx.review_rounds;
  L.push(`This is review round ${rr.round}.`);
  if (rr.send_backs.length === 0) {
    L.push("It has never been sent back.");
  } else {
    for (const sb of rr.send_backs) {
      L.push(`- Sent back on ${sb.at} from ${sb.from_stage} to ${sb.to_stage} by ${sb.by ?? "(unknown)"}`
        + `${sb.comment ? `: "${sb.comment}"` : " (no reason recorded)"}`);
    }
  }
  L.push(rr.average_days_in_review_stage != null
    ? `Average time in a review stage so far: ${rr.average_days_in_review_stage} day(s).`
    : "No completed review-stage occupancy yet, so there is no average to report.");
  if (rr.bypassed_occupancies > 0) {
    L.push(`${rr.bypassed_occupancies} review-stage occupancy/occupancies ended in an emergency bypass and are`
      + " excluded from that average — those stages were force-advanced, not reviewed.");
  }

  L.push("\n## REVIEWER ANNOTATIONS ON ASSETS");
  L.push(ctx.annotations.length
    ? ctx.annotations.map((a) => `- [${a.status}] ${a.asset_name} p${a.page} by ${a.author ?? "(unknown)"}: "${a.comment}"`).join("\n")
    : "There are no annotations on this document's assets.");

  L.push("\n## DOCUMENT TEXT");
  L.push(ctx.text.combined || "(This document has no text content.)");

  return L.join("\n");
}
