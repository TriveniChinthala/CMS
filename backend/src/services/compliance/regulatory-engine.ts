/**
 * Country Regulatory Rules Engine — Innovation Feature 4.
 *
 * Turns the per-country rule set in `regulatory_rules` into a per-document
 * checklist in `document_regulatory_checks`: rules whose check can be run
 * mechanically are evaluated automatically, and everything else becomes an
 * explicit manual item a reviewer has to sign off.
 *
 * -------------------------------------------------------------------------
 * RECONCILIATION WITH THE PRE-EXISTING TABLE (see migration 056's header)
 * -------------------------------------------------------------------------
 *  - `regulatory_rules` already existed with seven columns and nine seeded
 *    rows, read live by the MCP compliance tools, the AI content generator,
 *    localization, repurposing and brand-voice scoring. Migration 056 ADDED
 *    the descriptive/automation columns rather than replacing the table.
 *
 *  - `severity` keeps its existing must / should / info storage. The feature
 *    spec's required / recommended / informational are presentation names for
 *    exactly those three levels and are mapped here, not in the database —
 *    widening the CHECK would have meant rewriting nine live rows and five
 *    consumers for a rename.
 *
 *  - `country_code` keeps the existing ALPHA-2 convention ('IN', 'US', 'UK'),
 *    not the alpha-3 the rule codes are written in. Matching goes through
 *    normalizeCountry() on both sides so a document stored as 'IN' matches a
 *    rule stored as 'IND' and vice versa.
 *
 * The rule content is baseline configurable data an administrator should
 * review against the regulations currently in force for their markets. It is
 * a compliance checklist, not regulatory or legal advice.
 */

import type { Db } from "../../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../../db/pg/tenantDb.js";
import { logger } from "../../lib/logger.js";
import { PG_MIGRATIONS_DIR } from "../../lib/appPaths.js";
import { normalizeCountry, documentCountries } from "../analytics/risk-scorer.js";

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

export type RuleType =
  | "required_element" | "prohibited_element" | "disclosure_rule"
  | "format_rule" | "filing_rule" | "language_rule";

export type CheckMethod = "manual" | "automated_text" | "automated_metadata";

export type CheckStatus = "not_checked" | "pass" | "fail" | "not_applicable" | "reviewed";

/** Stored severity -> the label this feature's UI shows. */
export const SEVERITY_LABELS: Record<string, "required" | "recommended" | "informational"> = {
  must: "required",
  should: "recommended",
  info: "informational",
};

/** The inverse, for callers that speak the feature-spec vocabulary. */
export const SEVERITY_FROM_LABEL: Record<string, "must" | "should" | "info"> = {
  required: "must",
  recommended: "should",
  informational: "info",
};

export const RULE_TYPES: RuleType[] = [
  "required_element", "prohibited_element", "disclosure_rule",
  "format_rule", "filing_rule", "language_rule",
];
export const CHECK_METHODS: CheckMethod[] = ["manual", "automated_text", "automated_metadata"];

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

export interface RegulatoryRuleRow {
  id: number;
  country_code: string;
  rule_key: string;
  rule_code: string | null;
  rule_name: string | null;
  rule_description: string | null;
  rule_text: string;
  rule_type: RuleType;
  check_method: CheckMethod;
  severity: "must" | "should" | "info";
  regulation_reference: string | null;
  guidance_text: string | null;
  automated_check_config: unknown;
  is_active: number;
  sort_order: number;
}

export const RULE_COLUMNS = `
  id, country_code, rule_key, rule_code, rule_name, rule_description, rule_text,
  rule_type, check_method, severity, regulation_reference, guidance_text,
  automated_check_config, is_active, sort_order`;

export interface AutoCheckResult {
  method: CheckMethod;
  passed: boolean | null;
  /** Terms/fields actually looked for, after placeholder substitution. */
  looked_for: string[];
  matched: string[];
  missing: string[];
  detail: string;
}

export interface ChecklistItem {
  /** document_regulatory_checks.id — the id PATCH .../regulatory-checks/:checkId takes. */
  check_id: number;
  rule_id: number;
  rule_code: string | null;
  rule_name: string;
  rule_description: string;
  rule_type: RuleType;
  check_method: CheckMethod;
  severity: "must" | "should" | "info";
  severity_label: "required" | "recommended" | "informational";
  country_code: string;
  regulation_reference: string | null;
  guidance_text: string | null;
  status: CheckStatus;
  checked_method: CheckMethod | null;
  checked_by: number | null;
  checked_by_name: string | null;
  checked_at: string | null;
  notes: string | null;
  auto_check_result: AutoCheckResult | null;
  sort_order: number;
}

export interface RegulatoryChecklist {
  document_id: number;
  countries: string[];
  items: ChecklistItem[];
  summary: {
    total: number;
    passed: number;
    failed: number;
    not_checked: number;
    not_applicable: number;
    reviewed: number;
    /** Failed items whose severity is `must` — the blocking ones. */
    required_failures: number;
    completion_pct: number;
  };
}

// ---------------------------------------------------------------------------
// Rule loading
// ---------------------------------------------------------------------------

/**
 * Active rules for a document's countries.
 *
 * Country matching is done in JS rather than SQL because the stored codes mix
 * alpha-2 (existing rows and the 056 seed) with alpha-3 (how regulation
 * documents and rule codes are usually written). normalizeCountry() folds both
 * onto alpha-3 so either spelling matches.
 */
export async function rulesForCountries(
  tdb: TenantDb,
  countries: string[],
): Promise<RegulatoryRuleRow[]> {
  if (countries.length === 0) return [];
  const wanted = new Set(countries.map((c) => normalizeCountry(c)).filter(Boolean) as string[]);
  const all = await tdb.all<RegulatoryRuleRow>(
    `SELECT ${RULE_COLUMNS} FROM regulatory_rules WHERE is_active = 1
      ORDER BY country_code, sort_order, id`,
  );
  return all.filter((r) => {
    const n = normalizeCountry(r.country_code);
    return n != null && wanted.has(n);
  });
}

// ---------------------------------------------------------------------------
// Document text harvesting
// ---------------------------------------------------------------------------

interface EngineDocRow {
  id: number;
  title: string;
  current_version_id: number | null;
  brand_id: number | null;
  molecule_id: number | null;
  target_country: string | null;
  countries_json: string | null;
}

/**
 * Everything about a document that an automated_text rule can be run against:
 * its title, every free-text field in the current version's data_json, the
 * text of every linked claim, and the description/alt-text of every asset.
 *
 * Asset FILE contents are deliberately not parsed here. Extracting text from a
 * PDF or a video is an asynchronous, failure-prone job that this codebase
 * already handles separately (conversionRunner, claimScan); a checklist that
 * blocked on it would be unusable. A rule that needs the rendered artwork —
 * the UK black-triangle symbol, for example — is configured as `manual` for
 * exactly this reason, and its guidance_text says so.
 */
async function harvestDocumentText(tdb: TenantDb, doc: EngineDocRow): Promise<string> {
  const parts: string[] = [doc.title];

  if (doc.current_version_id != null) {
    const v = await tdb.get<{ data_json: string }>(
      "SELECT data_json FROM document_versions WHERE id = ?",
      [doc.current_version_id],
    );
    if (v?.data_json) {
      try {
        const data = JSON.parse(v.data_json) as Record<string, unknown>;
        for (const value of Object.values(data)) {
          if (typeof value === "string" && value.trim()) parts.push(value);
        }
      } catch { /* malformed data_json contributes no text */ }
    }
  }

  const claims = await tdb.all<{ claim_text: string }>(
    `SELECT c.claim_text FROM document_claims dc JOIN claims c ON c.id = dc.claim_id
      WHERE dc.document_id = ?`,
    [doc.id],
  );
  for (const c of claims) parts.push(c.claim_text);

  const assets = await tdb.all<{ description: string | null; alt_text: string | null; file_name: string }>(
    "SELECT description, alt_text, file_name FROM assets WHERE document_id = ? AND deleted_at IS NULL",
    [doc.id],
  );
  for (const a of assets) {
    if (a.description) parts.push(a.description);
    if (a.alt_text) parts.push(a.alt_text);
    parts.push(a.file_name);
  }

  return parts.join("\n").toLowerCase();
}

/**
 * Substitute {{molecule_inn}} / {{brand_name}} in a rule's search terms with
 * the document's own values.
 *
 * Rules like "the generic name must appear with the brand name" cannot be
 * expressed as a fixed search string — the term to look for depends on the
 * document. A term whose placeholder cannot be resolved (no molecule linked)
 * is dropped, and the check degrades to "could not verify" rather than
 * silently failing a document for a rule that was never evaluable.
 */
async function resolvePlaceholders(
  tdb: TenantDb,
  doc: EngineDocRow,
  terms: string[],
): Promise<{ resolved: string[]; unresolved: string[] }> {
  const needsMolecule = terms.some((t) => t.includes("{{molecule_inn}}"));
  const needsBrand = terms.some((t) => t.includes("{{brand_name}}"));

  let inn: string | null = null;
  let brand: string | null = null;
  if (needsMolecule && doc.molecule_id != null) {
    inn = (await tdb.get<{ inn_name: string }>(
      "SELECT inn_name FROM molecules WHERE id = ?", [doc.molecule_id],
    ))?.inn_name ?? null;
  }
  if (needsBrand && doc.brand_id != null) {
    brand = (await tdb.get<{ name: string }>(
      "SELECT name FROM brands WHERE id = ?", [doc.brand_id],
    ))?.name ?? null;
  }

  const resolved: string[] = [];
  const unresolved: string[] = [];
  for (const raw of terms) {
    let t = raw;
    if (t.includes("{{molecule_inn}}")) {
      if (!inn) { unresolved.push(raw); continue; }
      t = t.replace(/\{\{molecule_inn\}\}/g, inn);
    }
    if (t.includes("{{brand_name}}")) {
      if (!brand) { unresolved.push(raw); continue; }
      t = t.replace(/\{\{brand_name\}\}/g, brand);
    }
    resolved.push(t);
  }
  return { resolved, unresolved };
}

// ---------------------------------------------------------------------------
// Automated checks
// ---------------------------------------------------------------------------

interface TextConfig { search_terms?: unknown; match?: unknown }
interface MetadataConfig { metadata_field?: unknown; expected_value?: unknown }

function parseConfig(raw: unknown): Record<string, unknown> {
  if (raw == null) return {};
  if (typeof raw === "string") {
    try { return JSON.parse(raw) as Record<string, unknown>; } catch { return {}; }
  }
  return raw as Record<string, unknown>;
}

async function runTextCheck(
  tdb: TenantDb, doc: EngineDocRow, rule: RegulatoryRuleRow, haystack: string,
): Promise<AutoCheckResult> {
  const cfg = parseConfig(rule.automated_check_config) as TextConfig;
  const rawTerms = Array.isArray(cfg.search_terms)
    ? (cfg.search_terms as unknown[]).map(String).filter((s) => s.trim().length > 0)
    : [];
  if (rawTerms.length === 0) {
    return {
      method: "automated_text", passed: null, looked_for: [], matched: [], missing: [],
      detail: "No search terms configured for this rule — needs a manual review.",
    };
  }

  const { resolved, unresolved } = await resolvePlaceholders(tdb, doc, rawTerms);
  if (resolved.length === 0) {
    return {
      method: "automated_text", passed: null, looked_for: rawTerms, matched: [], missing: [],
      detail: `Could not resolve ${unresolved.join(", ")} for this document (no brand or molecule linked) — needs a manual review.`,
    };
  }

  const matched = resolved.filter((t) => haystack.includes(t.toLowerCase()));
  const missing = resolved.filter((t) => !haystack.includes(t.toLowerCase()));
  const matchMode = cfg.match === "all" ? "all" : "any";
  const found = matchMode === "all" ? missing.length === 0 : matched.length > 0;

  // A prohibited_element rule inverts the sense of a match: finding the term
  // is the FAILURE. Getting this backwards would mark every clean document as
  // non-compliant and every superlative-laden one as fine.
  const isProhibition = rule.rule_type === "prohibited_element";
  const passed = isProhibition ? !found : found;

  let detail: string;
  if (isProhibition) {
    detail = found
      ? `Found prohibited term${matched.length === 1 ? "" : "s"}: ${matched.join(", ")}. Each hit needs a reviewer decision — a flagged term is not automatically a violation.`
      : "No prohibited terms found in the document text.";
  } else {
    detail = found
      ? `Found: ${matched.join(", ")}.`
      : `Not found in the document text: ${missing.join(", ")}.`;
  }
  if (unresolved.length > 0) {
    detail += ` (${unresolved.length} term${unresolved.length === 1 ? "" : "s"} could not be resolved for this document.)`;
  }

  return { method: "automated_text", passed, looked_for: resolved, matched, missing, detail };
}

/**
 * Metadata checks read a named field off the document or its assets. The one
 * field the seeded rule set uses is `fair_balance_status`, which lives on
 * `assets` (there is no such column on `documents`) — so this resolves against
 * the document's assets and treats the document as compliant only when every
 * asset carrying a value is compliant.
 */
async function runMetadataCheck(
  tdb: TenantDb, doc: EngineDocRow, rule: RegulatoryRuleRow,
): Promise<AutoCheckResult> {
  const cfg = parseConfig(rule.automated_check_config) as MetadataConfig;
  const field = typeof cfg.metadata_field === "string" ? cfg.metadata_field : null;
  const expected = cfg.expected_value == null ? null : String(cfg.expected_value);
  if (!field) {
    return {
      method: "automated_metadata", passed: null, looked_for: [], matched: [], missing: [],
      detail: "No metadata field configured for this rule — needs a manual review.",
    };
  }

  // Whitelist, not interpolation: the field name comes from tenant-editable
  // config and must never be concatenated into SQL.
  const ASSET_FIELDS: Record<string, string> = {
    fair_balance_status: "fair_balance_status",
    regulatory_classification: "regulatory_classification",
    pi_version_referenced: "pi_version_referenced",
    approval_code: "approval_code",
  };
  const DOC_FIELDS: Record<string, string> = {
    content_type: "content_type",
    target_country: "target_country",
  };

  if (DOC_FIELDS[field]) {
    const row = await tdb.get<Record<string, unknown>>(
      `SELECT ${DOC_FIELDS[field]} AS value FROM documents WHERE id = ?`, [doc.id],
    );
    const value = row?.value == null ? null : String(row.value);
    const passed = expected == null ? value != null : value === expected;
    return {
      method: "automated_metadata", passed,
      looked_for: [field], matched: value ? [String(value)] : [], missing: passed ? [] : [field],
      detail: `Document ${field} is ${value ?? "not set"}${expected ? `; expected ${expected}` : ""}.`,
    };
  }

  const column = ASSET_FIELDS[field];
  if (!column) {
    return {
      method: "automated_metadata", passed: null, looked_for: [field], matched: [], missing: [],
      detail: `Metadata field "${field}" is not a checkable field — needs a manual review.`,
    };
  }

  const rows = await tdb.all<{ value: string | null; file_name: string }>(
    `SELECT ${column} AS value, file_name FROM assets WHERE document_id = ? AND deleted_at IS NULL`,
    [doc.id],
  );
  if (rows.length === 0) {
    return {
      method: "automated_metadata", passed: null, looked_for: [field], matched: [], missing: [],
      detail: "No assets on this document to check — needs a manual review once artwork is uploaded.",
    };
  }
  const withValue = rows.filter((r) => r.value != null && r.value !== "");
  if (withValue.length === 0) {
    return {
      method: "automated_metadata", passed: null, looked_for: [field], matched: [], missing: [field],
      detail: `No asset on this document has ${field} set — needs a manual review.`,
    };
  }
  const bad = expected == null ? [] : withValue.filter((r) => r.value !== expected);
  return {
    method: "automated_metadata",
    passed: bad.length === 0,
    looked_for: [field],
    matched: withValue.filter((r) => expected == null || r.value === expected).map((r) => r.file_name),
    missing: bad.map((r) => r.file_name),
    detail: bad.length === 0
      ? `${withValue.length} asset${withValue.length === 1 ? "" : "s"} have ${field} = ${expected ?? "(set)"}.`
      : `${bad.length} asset${bad.length === 1 ? "" : "s"} do not have ${field} = ${expected}: ${bad.map((r) => r.file_name).join(", ")}.`,
  };
}

function statusFromAuto(result: AutoCheckResult): CheckStatus {
  if (result.passed === true) return "pass";
  if (result.passed === false) return "fail";
  // `null` means the check could not be evaluated. It must stay `not_checked`
  // so a reviewer is still required to look — recording it as pass or fail
  // would either hide a gap or manufacture a false finding.
  return "not_checked";
}

// ---------------------------------------------------------------------------
// Checklist generation
// ---------------------------------------------------------------------------

async function loadDoc(tdb: TenantDb, documentId: number): Promise<EngineDocRow> {
  const doc = await tdb.get<EngineDocRow>(
    `SELECT id, title, current_version_id, brand_id, molecule_id, target_country, countries_json
       FROM documents WHERE id = ?`,
    [documentId],
  );
  if (!doc) throw new Error(`document ${documentId} not found`);
  return doc;
}

/**
 * Build (or refresh) the full checklist for a document.
 *
 * Rules that apply are upserted into document_regulatory_checks. Automated
 * rules are evaluated now; manual rules get a `not_checked` placeholder so
 * they appear on the reviewer's list. An EXISTING manual decision is never
 * overwritten — a reviewer's sign-off survives every regeneration.
 */
export async function generateRegulatoryChecklist(
  db: Db,
  documentId: number,
  tenantId: number,
): Promise<RegulatoryChecklist> {
  const tdb = getTenantDb(db, tenantId);
  const doc = await loadDoc(tdb, documentId);
  const countries = documentCountries(doc);
  const rules = await rulesForCountries(tdb, countries);

  if (rules.length > 0) {
    const haystack = await harvestDocumentText(tdb, doc);
    for (const rule of rules) {
      await upsertCheck(tdb, doc, rule, haystack, { onlyAutomated: false });
    }
  }
  return getRegulatoryChecklist(tdb, documentId);
}

/**
 * Re-run ONLY the automated checks, leaving manual items exactly as the
 * reviewer left them. This is the "Run Auto-Checks" action and the
 * stage-entry refresh.
 */
export async function runAutomatedChecks(
  db: Db,
  documentId: number,
  tenantId: number,
): Promise<RegulatoryChecklist> {
  const tdb = getTenantDb(db, tenantId);
  const doc = await loadDoc(tdb, documentId);
  const countries = documentCountries(doc);
  const rules = (await rulesForCountries(tdb, countries))
    .filter((r) => r.check_method !== "manual");

  if (rules.length > 0) {
    const haystack = await harvestDocumentText(tdb, doc);
    for (const rule of rules) {
      await upsertCheck(tdb, doc, rule, haystack, { onlyAutomated: true });
    }
  }
  return getRegulatoryChecklist(tdb, documentId);
}

async function upsertCheck(
  tdb: TenantDb,
  doc: EngineDocRow,
  rule: RegulatoryRuleRow,
  haystack: string,
  opts: { onlyAutomated: boolean },
): Promise<void> {
  const existing = await tdb.get<{ id: number; status: CheckStatus; checked_by: number | null }>(
    "SELECT id, status, checked_by FROM document_regulatory_checks WHERE document_id = ? AND rule_id = ?",
    [doc.id, rule.id],
  );

  if (rule.check_method === "manual") {
    if (opts.onlyAutomated) return;
    if (existing) return; // never clobber a reviewer's manual decision
    await tdb.run(
      `INSERT INTO document_regulatory_checks (document_id, rule_id, status, checked_method)
       VALUES (?, ?, 'not_checked', 'manual')`,
      [doc.id, rule.id],
    );
    return;
  }

  const result = rule.check_method === "automated_text"
    ? await runTextCheck(tdb, doc, rule, haystack)
    : await runMetadataCheck(tdb, doc, rule);

  // A human decision outranks the machine. Once a reviewer has explicitly
  // marked an automated item (typically overriding a superlative flag, or
  // marking a rule not applicable), the automated result is recorded for
  // reference but the status is left alone.
  const humanDecided = existing != null && existing.checked_by != null;
  const status = humanDecided ? existing!.status : statusFromAuto(result);

  if (existing) {
    await tdb.run(
      `UPDATE document_regulatory_checks
          SET status = ?, checked_method = ?, auto_check_result = CAST(? AS jsonb),
              checked_at = now(), updated_at = now()
        WHERE id = ?`,
      [status, rule.check_method, JSON.stringify(result), existing.id],
    );
  } else {
    await tdb.run(
      `INSERT INTO document_regulatory_checks
         (document_id, rule_id, status, checked_method, auto_check_result, checked_at)
       VALUES (?, ?, ?, ?, CAST(? AS jsonb), now())`,
      [doc.id, rule.id, status, rule.check_method, JSON.stringify(result)],
    );
  }
}

/** Read the stored checklist without recomputing anything. */
export async function getRegulatoryChecklist(
  tdb: TenantDb,
  documentId: number,
): Promise<RegulatoryChecklist> {
  const doc = await loadDoc(tdb, documentId);
  const rows = await tdb.all<{
    check_id: number;
    rule_id: number; rule_code: string | null; rule_name: string | null;
    rule_description: string | null; rule_text: string;
    rule_type: RuleType; check_method: CheckMethod; severity: "must" | "should" | "info";
    country_code: string; regulation_reference: string | null; guidance_text: string | null;
    sort_order: number;
    status: CheckStatus; checked_method: CheckMethod | null; checked_by: number | null;
    checked_by_name: string | null; checked_at: string | null; notes: string | null;
    auto_check_result: unknown;
  }>(
    `SELECT c.id AS check_id, c.rule_id, r.rule_code, r.rule_name, r.rule_description, r.rule_text,
            r.rule_type, r.check_method, r.severity, r.country_code,
            r.regulation_reference, r.guidance_text, r.sort_order,
            c.status, c.checked_method, c.checked_by,
            (SELECT COALESCE(u.name, u.email) FROM users u WHERE u.id = c.checked_by) AS checked_by_name,
            c.checked_at, c.notes, c.auto_check_result
       FROM document_regulatory_checks c
       JOIN regulatory_rules r ON r.id = c.rule_id
      WHERE c.document_id = ?
      ORDER BY r.country_code, r.sort_order, r.id`,
    [documentId],
  );

  const items: ChecklistItem[] = rows.map((r) => ({
    check_id: r.check_id,
    rule_id: r.rule_id,
    rule_code: r.rule_code,
    rule_name: r.rule_name ?? r.rule_code ?? `Rule ${r.rule_id}`,
    rule_description: r.rule_description ?? r.rule_text,
    rule_type: r.rule_type,
    check_method: r.check_method,
    severity: r.severity,
    severity_label: SEVERITY_LABELS[r.severity] ?? "informational",
    country_code: r.country_code,
    regulation_reference: r.regulation_reference,
    guidance_text: r.guidance_text,
    status: r.status,
    checked_method: r.checked_method,
    checked_by: r.checked_by,
    checked_by_name: r.checked_by_name,
    checked_at: r.checked_at,
    notes: r.notes,
    auto_check_result: parseAutoResult(r.auto_check_result),
    sort_order: r.sort_order,
  }));

  const count = (s: CheckStatus) => items.filter((i) => i.status === s).length;
  const total = items.length;
  const decided = total - count("not_checked");
  return {
    document_id: documentId,
    countries: documentCountries(doc),
    items,
    summary: {
      total,
      passed: count("pass"),
      failed: count("fail"),
      not_checked: count("not_checked"),
      not_applicable: count("not_applicable"),
      reviewed: count("reviewed"),
      required_failures: items.filter((i) => i.status === "fail" && i.severity === "must").length,
      completion_pct: total === 0 ? 100 : Math.round((decided / total) * 100),
    },
  };
}

function parseAutoResult(raw: unknown): AutoCheckResult | null {
  if (raw == null) return null;
  if (typeof raw === "string") {
    try { return JSON.parse(raw) as AutoCheckResult; } catch { return null; }
  }
  return raw as AutoCheckResult;
}

// ---------------------------------------------------------------------------
// Manual reviewer actions
// ---------------------------------------------------------------------------

export const MANUAL_STATUSES: CheckStatus[] = ["pass", "fail", "not_applicable", "reviewed", "not_checked"];

export class RegulatoryCheckError extends Error {}

/** Record a reviewer's decision on one checklist item. */
export async function setCheckStatus(
  tdb: TenantDb,
  documentId: number,
  checkId: number,
  userId: number,
  patch: { status?: CheckStatus; notes?: string | null },
): Promise<ChecklistItem> {
  const existing = await tdb.get<{ id: number; rule_id: number }>(
    "SELECT id, rule_id FROM document_regulatory_checks WHERE id = ? AND document_id = ?",
    [checkId, documentId],
  );
  if (!existing) throw new RegulatoryCheckError("check_not_found");
  if (patch.status != null && !MANUAL_STATUSES.includes(patch.status)) {
    throw new RegulatoryCheckError("invalid_status");
  }

  // Branched in JS rather than COALESCE(?, col): a parameterised `? IS NULL`
  // with a genuinely null bound value throws "could not determine data type of
  // parameter" on this driver.
  const sets: string[] = ["updated_at = now()"];
  const params: unknown[] = [];
  if (patch.status != null) {
    sets.push("status = ?", "checked_by = ?", "checked_at = now()", "checked_method = 'manual'");
    params.push(patch.status, userId);
  }
  if (patch.notes !== undefined) {
    if (patch.notes == null || patch.notes === "") {
      sets.push("notes = NULL");
    } else {
      sets.push("notes = ?");
      params.push(patch.notes);
    }
  }
  params.push(checkId);
  await tdb.run(
    `UPDATE document_regulatory_checks SET ${sets.join(", ")} WHERE id = ?`,
    params,
  );

  const list = await getRegulatoryChecklist(tdb, documentId);
  const item = list.items.find((i) => i.rule_id === existing.rule_id);
  if (!item) throw new RegulatoryCheckError("check_not_found");
  return item;
}

/**
 * "Mark All Reviewed": stamp every still-unchecked MANUAL item as reviewed by
 * this user. Deliberately leaves automated `fail` results alone — bulk-clearing
 * a real automated finding is precisely the action a compliance checklist
 * should not make easy.
 */
export async function markAllReviewed(
  tdb: TenantDb,
  documentId: number,
  userId: number,
): Promise<number> {
  const result = await tdb.run(
    `UPDATE document_regulatory_checks c
        SET status = 'reviewed', checked_by = ?, checked_at = now(),
            checked_method = 'manual', updated_at = now()
      WHERE c.document_id = ?
        AND c.status = 'not_checked'
        AND EXISTS (
          SELECT 1 FROM regulatory_rules r
           WHERE r.id = c.rule_id AND r.check_method = 'manual'
        )`,
    [userId, documentId],
  );
  return result.changes ?? 0;
}

// ---------------------------------------------------------------------------
// Trigger entry point
// ---------------------------------------------------------------------------

/**
 * Fire-and-forget refresh, called from services/analytics/document-hooks.ts.
 * Never throws: a checklist refresh must not fail or delay the document
 * operation it is attached to.
 */
export async function refreshChecklistSafely(
  db: Db,
  documentId: number,
  tenantId: number,
  mode: "full" | "automated_only",
): Promise<void> {
  try {
    if (mode === "full") await generateRegulatoryChecklist(db, documentId, tenantId);
    else await runAutomatedChecks(db, documentId, tenantId);
  } catch (e) {
    logger.warn(
      { err: (e as Error).message, documentId, tenantId, mode },
      "regulatory-engine: background checklist refresh failed",
    );
  }
}

// ---------------------------------------------------------------------------
// Baseline seed for tenants created after migration 056 ran
// ---------------------------------------------------------------------------

/**
 * Migration 056 seeds the 35 baseline rules with `CROSS JOIN tenants`, which
 * covers every tenant that existed when it ran. A tenant created afterwards
 * would otherwise have an empty rule set and therefore an empty checklist —
 * the same gap ensureRenditionProfiles() closes for DAM.
 *
 * Rather than restate 35 rules in TypeScript (two copies of regulatory content
 * that would inevitably drift), this simply re-executes migration 056. Every
 * statement in that file is idempotent by construction — ADD COLUMN IF NOT
 * EXISTS, CREATE TABLE IF NOT EXISTS, guarded ADD CONSTRAINT, and
 * ON CONFLICT DO NOTHING on the seed — so re-running it adds rows only for
 * tenants that are missing them and changes nothing else. The migration file
 * is the single source of truth for the rule text.
 *
 * The migrations directory is resolved the same way runMigrations() resolves
 * it, so this works from both `src` under tsx and the built `dist` bundle.
 */
export async function ensureBaselineRegulatoryRules(db: Db): Promise<void> {
  const fs = await import("node:fs");
  const path = await import("node:path");

  // PG_MIGRATIONS_DIR is right both under tsx and from the bundle (L3): the
  // old relative guesses missed backend/pg-migrations from dist/index.mjs.
  const file = path.join(PG_MIGRATIONS_DIR, "056_regulatory_rules_engine.sql");
  if (!fs.existsSync(file)) {
    logger.warn({ file }, "regulatory-engine: migration 056 not found; skipping baseline rule backfill");
    return;
  }
  try {
    await db.exec(fs.readFileSync(file, "utf8"));
  } catch (e) {
    logger.error(
      { err: (e as Error).message },
      "regulatory-engine: baseline rule backfill failed",
    );
  }
}
