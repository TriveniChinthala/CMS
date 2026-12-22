// ---------------------------------------------------------------------------
// AI Feature 1 — Allowed / Prohibited Terms Management.
//
// The tenant's terminology rulebook (migration 060) plus the deterministic
// matcher that every other AI pre-review feature reuses. Nothing in this file
// calls a model: terminology matching is exact, explainable and auditable,
// which is the whole reason it is kept separate from the LLM passes in
// services/ai/*.
//
// RECONCILIATION WITH THE TWO PRE-EXISTING TERM MECHANISMS
// -------------------------------------------------------
// See the long note at the top of pg-migrations/060_terminology_rules.sql for
// the full reasoning. In code, the shape is:
//
//   * compliance_screening_terms / services/complianceScreen.ts — untouched.
//     Still the live real-time screening gate for claim text. Migration 060
//     did a one-time copy of its rows into terminology_rules so nothing an
//     admin configured there is invisible to the new scan; the two lists are
//     independent from that point on.
//
//   * brand_voice_guidelines.preferred_terms / .prohibited_terms — read at
//     scan time by loadEffectiveTerminology() below and merged in, rather than
//     copied. They stay editable on the Brand Guidelines screen and remain the
//     single source of truth for brand voice; this scan simply refuses to
//     contradict them. They carry no severity/reason/alternative of their own,
//     so they are surfaced as ruleId=null findings at 'warning' (prohibited) /
//     'info' (preferred) with an explicit "brand voice guideline" reason.
// ---------------------------------------------------------------------------

import { randomUUID } from "node:crypto";
import type { Db } from "../db/pg/index.js";
import type { TenantDb } from "../db/pg/tenantDb.js";
import { logger } from "../lib/logger.js";
import { PG_MIGRATIONS_DIR } from "../lib/appPaths.js";
import { normalizeCountry, documentCountries } from "./analytics/risk-scorer.js";
import { gatherDocumentText, segmentAt, contextSnippet } from "./ai/document-content.js";

export const TERM_TYPES = ["prohibited", "preferred", "allowed", "deprecated"] as const;
export type TermType = (typeof TERM_TYPES)[number];

export const TERM_SEVERITIES = ["error", "warning", "info"] as const;
export type TermSeverity = (typeof TERM_SEVERITIES)[number];

export const SCAN_RESULT_STATUSES = ["flagged", "resolved", "ignored", "false_positive"] as const;
export type ScanResultStatus = (typeof SCAN_RESULT_STATUSES)[number];

export interface TerminologyRuleRow {
  id: number;
  term: string;
  term_type: TermType;
  preferred_alternative: string | null;
  category: string | null;
  scope_brand_id: number | null;
  scope_country_code: string | null;
  scope_language: string | null;
  reason: string | null;
  severity: TermSeverity;
  is_active: boolean;
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

const RULE_COLUMNS = `id, term, term_type, preferred_alternative, category, scope_brand_id,
  scope_country_code, scope_language, reason, severity, is_active, created_by, created_at, updated_at`;

export class DuplicateTermError extends Error {
  readonly existingId: number;
  constructor(existingId: number) {
    super("term_exists");
    this.name = "DuplicateTermError";
    this.existingId = existingId;
  }
}

// ---------------------------------------------------------------------------
// Baseline seed backfill
// ---------------------------------------------------------------------------

/**
 * Give tenants created AFTER migration 060 ran the same baseline rulebook.
 *
 * Migration 060 seeds by CROSS JOIN over the tenants that existed at migration
 * time, so a tenant onboarded later would otherwise start with an empty
 * terminology list. Called at boot from index.ts — the same pattern
 * ensureBaselineRegulatoryRules() and ensureRiskScoreConfig() already use, and
 * likewise implemented by re-running the migration file, every statement of
 * which is guarded by NOT EXISTS and is therefore idempotent.
 */
export async function ensureBaselineTerminologyRules(db: Db): Promise<void> {
  const fs = await import("node:fs");
  const path = await import("node:path");

  // PG_MIGRATIONS_DIR is right both under tsx and from the bundle (L3): the
  // old relative guesses missed backend/pg-migrations from dist/index.mjs.
  const file = path.join(PG_MIGRATIONS_DIR, "060_terminology_rules.sql");
  if (!fs.existsSync(file)) {
    logger.warn({ file }, "terminologyRules: migration 060 not found; skipping baseline seed backfill");
    return;
  }
  try {
    await db.exec(fs.readFileSync(file, "utf8"));
  } catch (e) {
    logger.error({ err: (e as Error).message }, "terminologyRules: baseline seed backfill failed");
  }
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

export interface ListRulesFilter {
  termType?: string;
  category?: string;
  scopeBrandId?: number;
  scopeCountryCode?: string;
  q?: string;
  includeInactive?: boolean;
  page?: number;
  pageSize?: number;
}

export async function listTerminologyRules(
  tdb: TenantDb,
  filter: ListRulesFilter = {},
): Promise<{ rules: TerminologyRuleRow[]; total: number; page: number; page_size: number }> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (!filter.includeInactive) where.push("is_active = true");
  if (filter.termType) { where.push("term_type = ?"); params.push(filter.termType); }
  if (filter.category) { where.push("category = ?"); params.push(filter.category); }
  if (filter.scopeBrandId != null) { where.push("scope_brand_id = ?"); params.push(filter.scopeBrandId); }
  if (filter.scopeCountryCode) { where.push("UPPER(scope_country_code) = ?"); params.push(filter.scopeCountryCode.toUpperCase()); }
  if (filter.q) {
    where.push("(LOWER(term) LIKE ? OR LOWER(COALESCE(preferred_alternative, '')) LIKE ?)");
    const like = `%${filter.q.toLowerCase()}%`;
    params.push(like, like);
  }
  const whereSql = where.length ? ` WHERE ${where.join(" AND ")}` : "";

  const countRow = await tdb.get<{ n: string | number }>(
    `SELECT COUNT(*) AS n FROM terminology_rules${whereSql}`,
    params,
  );
  const total = Number(countRow?.n ?? 0);

  const page = Math.max(1, filter.page ?? 1);
  const pageSize = Math.min(500, Math.max(1, filter.pageSize ?? 100));
  const rules = await tdb.all<TerminologyRuleRow>(
    `SELECT ${RULE_COLUMNS} FROM terminology_rules${whereSql}
      ORDER BY term_type, LOWER(term) LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );
  return { rules, total, page, page_size: pageSize };
}

export async function getTerminologyRule(tdb: TenantDb, id: number): Promise<TerminologyRuleRow | undefined> {
  return tdb.get<TerminologyRuleRow>(`SELECT ${RULE_COLUMNS} FROM terminology_rules WHERE id = ?`, [id]);
}

export interface TerminologyRuleInput {
  term: string;
  termType: TermType;
  preferredAlternative?: string | null;
  category?: string | null;
  scopeBrandId?: number | null;
  scopeCountryCode?: string | null;
  scopeLanguage?: string | null;
  reason?: string | null;
  severity?: TermSeverity;
}

/**
 * "Same term in the same scope" duplicate check.
 *
 * Done here rather than as a UNIQUE constraint because three of the four scope
 * columns are nullable and SQL treats NULLs as distinct — a UNIQUE index would
 * happily accept five identical tenant-wide rules for "cure". The comparison is
 * also done with the values already materialised in JS, which sidesteps the
 * `? IS NULL` binding hazard in this codebase's query layer (a parameterised
 * comparison against a genuinely NULL bound value throws).
 */
async function findDuplicate(
  tdb: TenantDb,
  input: TerminologyRuleInput,
  excludeId?: number,
): Promise<number | null> {
  const candidates = await tdb.all<{ id: number; scope_brand_id: number | null; scope_country_code: string | null; scope_language: string | null }>(
    `SELECT id, scope_brand_id, scope_country_code, scope_language
       FROM terminology_rules
      WHERE LOWER(term) = ? AND term_type = ? AND is_active = true`,
    [input.term.trim().toLowerCase(), input.termType],
  );
  const brand = input.scopeBrandId ?? null;
  const country = input.scopeCountryCode ? input.scopeCountryCode.toUpperCase() : null;
  const language = (input.scopeLanguage ?? "en").toLowerCase();
  for (const c of candidates) {
    if (excludeId != null && c.id === excludeId) continue;
    if ((c.scope_brand_id ?? null) !== brand) continue;
    if ((c.scope_country_code ? c.scope_country_code.toUpperCase() : null) !== country) continue;
    if ((c.scope_language ?? "en").toLowerCase() !== language) continue;
    return c.id;
  }
  return null;
}

export async function createTerminologyRule(
  tdb: TenantDb,
  input: TerminologyRuleInput,
  createdBy: number | null,
): Promise<TerminologyRuleRow> {
  const dup = await findDuplicate(tdb, input);
  if (dup != null) throw new DuplicateTermError(dup);
  return (await tdb.get<TerminologyRuleRow>(
    `INSERT INTO terminology_rules
       (term, term_type, preferred_alternative, category, scope_brand_id,
        scope_country_code, scope_language, reason, severity, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING ${RULE_COLUMNS}`,
    [
      input.term.trim(),
      input.termType,
      input.preferredAlternative?.trim() || null,
      input.category?.trim() || null,
      input.scopeBrandId ?? null,
      input.scopeCountryCode ? input.scopeCountryCode.toUpperCase() : null,
      (input.scopeLanguage ?? "en").toLowerCase(),
      input.reason?.trim() || null,
      input.severity ?? "error",
      createdBy,
    ],
  ))!;
}

export async function updateTerminologyRule(
  tdb: TenantDb,
  id: number,
  input: TerminologyRuleInput,
): Promise<TerminologyRuleRow | undefined> {
  const existing = await getTerminologyRule(tdb, id);
  if (!existing) return undefined;
  const dup = await findDuplicate(tdb, input, id);
  if (dup != null) throw new DuplicateTermError(dup);
  return tdb.get<TerminologyRuleRow>(
    `UPDATE terminology_rules
        SET term = ?, term_type = ?, preferred_alternative = ?, category = ?,
            scope_brand_id = ?, scope_country_code = ?, scope_language = ?,
            reason = ?, severity = ?, updated_at = now()
      WHERE id = ?
      RETURNING ${RULE_COLUMNS}`,
    [
      input.term.trim(),
      input.termType,
      input.preferredAlternative?.trim() || null,
      input.category?.trim() || null,
      input.scopeBrandId ?? null,
      input.scopeCountryCode ? input.scopeCountryCode.toUpperCase() : null,
      (input.scopeLanguage ?? "en").toLowerCase(),
      input.reason?.trim() || null,
      input.severity ?? existing.severity,
      id,
    ],
  );
}

/** Soft delete — is_active = false. History in term_scan_results stays valid. */
export async function deleteTerminologyRule(tdb: TenantDb, id: number): Promise<boolean> {
  const r = await tdb.run(
    "UPDATE terminology_rules SET is_active = false, updated_at = now() WHERE id = ?",
    [id],
  );
  return (r.changes ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// CSV import
// ---------------------------------------------------------------------------

/** Minimal RFC4180-ish CSV reader: quoted fields, "" escapes, CRLF or LF. */
export function parseCsv(input: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const text = input.replace(/^﻿/, "");
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') { inQuotes = true; continue; }
    if (ch === ",") { row.push(field); field = ""; continue; }
    if (ch === "\r") continue;
    if (ch === "\n") { row.push(field); rows.push(row); row = []; field = ""; continue; }
    field += ch;
  }
  if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim().length > 0));
}

export interface CsvImportResult {
  imported: number;
  skipped: { row: number; term: string; reason: string }[];
}

/**
 * Import `term, term_type, preferred_alternative, category, reason, severity`.
 * A header row is detected and skipped. Rows are validated individually: one
 * bad row never aborts the import, it is reported back instead.
 */
export async function importTerminologyRulesCsv(
  tdb: TenantDb,
  csv: string,
  createdBy: number | null,
  scope: { scopeBrandId?: number | null; scopeCountryCode?: string | null } = {},
): Promise<CsvImportResult> {
  const rows = parseCsv(csv);
  const skipped: CsvImportResult["skipped"] = [];
  let imported = 0;
  let start = 0;
  if (rows.length > 0 && rows[0]![0]?.trim().toLowerCase() === "term") start = 1;

  for (let i = start; i < rows.length; i++) {
    const cells = rows[i]!;
    const rowNumber = i + 1;
    const term = (cells[0] ?? "").trim();
    const termType = (cells[1] ?? "").trim().toLowerCase();
    if (!term) { skipped.push({ row: rowNumber, term, reason: "missing_term" }); continue; }
    if (term.length > 200) { skipped.push({ row: rowNumber, term, reason: "term_too_long" }); continue; }
    if (!(TERM_TYPES as readonly string[]).includes(termType)) {
      skipped.push({ row: rowNumber, term, reason: "invalid_term_type" }); continue;
    }
    const severityRaw = (cells[5] ?? "").trim().toLowerCase();
    const severity = (TERM_SEVERITIES as readonly string[]).includes(severityRaw)
      ? (severityRaw as TermSeverity)
      : "error";
    const input: TerminologyRuleInput = {
      term,
      termType: termType as TermType,
      preferredAlternative: (cells[2] ?? "").trim() || null,
      category: (cells[3] ?? "").trim() || null,
      reason: (cells[4] ?? "").trim() || null,
      severity,
      scopeBrandId: scope.scopeBrandId ?? null,
      scopeCountryCode: scope.scopeCountryCode ?? null,
    };
    try {
      await createTerminologyRule(tdb, input, createdBy);
      imported++;
    } catch (err) {
      if (err instanceof DuplicateTermError) {
        skipped.push({ row: rowNumber, term, reason: "duplicate" });
      } else {
        skipped.push({ row: rowNumber, term, reason: (err as Error).message });
      }
    }
  }
  return { imported, skipped };
}

// ---------------------------------------------------------------------------
// Effective terminology (terminology_rules + brand_voice_guidelines)
// ---------------------------------------------------------------------------

export interface EffectiveTerm {
  /** null when the term came from brand_voice_guidelines, which has no rule id. */
  ruleId: number | null;
  term: string;
  termType: TermType;
  preferredAlternative: string | null;
  category: string | null;
  reason: string | null;
  severity: TermSeverity;
  source: "terminology_rules" | "brand_voice_guidelines";
}

export interface EffectiveTerminology {
  /** prohibited + deprecated — things that must not appear. */
  prohibited: EffectiveTerm[];
  /** non-preferred forms whose `preferredAlternative` should be used instead. */
  preferred: EffectiveTerm[];
  /** explicitly approved vocabulary; never flagged, fed to the LLM as context. */
  allowed: EffectiveTerm[];
  /** How many of each source contributed, for the UI / run summary. */
  counts: { terminology_rules: number; brand_voice_guidelines: number };
}

export interface TerminologyScope {
  brandId?: number | null;
  /** Any of the document's countries; alpha-2 or alpha-3, both are matched. */
  countryCodes?: string[];
  language?: string | null;
}

function parseJsonArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v)).filter((s) => s.trim().length > 0);
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      return Array.isArray(parsed) ? parsed.map((v) => String(v)).filter((s) => s.trim().length > 0) : [];
    } catch { return []; }
  }
  return [];
}

/**
 * Every term that applies to a document, from BOTH sources.
 *
 * Scope filtering is done in JS, not SQL, for the same reason
 * regulatory-engine.ts does it: the stored country codes mix alpha-2 and
 * alpha-3 and a NULL scope column means "applies everywhere", neither of which
 * a parameterised WHERE expresses cleanly here.
 */
export async function loadEffectiveTerminology(
  tdb: TenantDb,
  scope: TerminologyScope,
): Promise<EffectiveTerminology> {
  const rules = await tdb.all<TerminologyRuleRow>(
    `SELECT ${RULE_COLUMNS} FROM terminology_rules WHERE is_active = true ORDER BY id`,
  );

  const wantedCountries = new Set(
    (scope.countryCodes ?? []).map((c) => normalizeCountry(c)).filter((c): c is string => !!c),
  );
  const language = (scope.language ?? "en").toLowerCase();

  const applies = (r: TerminologyRuleRow): boolean => {
    if (r.scope_brand_id != null && r.scope_brand_id !== (scope.brandId ?? null)) return false;
    if (r.scope_country_code) {
      const n = normalizeCountry(r.scope_country_code);
      // A country-scoped rule on a document with no country at all is skipped
      // rather than applied — flagging "Indian labeling" wording on a document
      // that was never targeted at India is a false positive.
      if (!n || !wantedCountries.has(n)) return false;
    }
    if (r.scope_language && r.scope_language.toLowerCase() !== language) return false;
    return true;
  };

  const prohibited: EffectiveTerm[] = [];
  const preferred: EffectiveTerm[] = [];
  const allowed: EffectiveTerm[] = [];

  for (const r of rules) {
    if (!applies(r)) continue;
    const t: EffectiveTerm = {
      ruleId: r.id,
      term: r.term,
      termType: r.term_type,
      preferredAlternative: r.preferred_alternative,
      category: r.category,
      reason: r.reason,
      severity: r.severity,
      source: "terminology_rules",
    };
    if (r.term_type === "prohibited" || r.term_type === "deprecated") prohibited.push(t);
    else if (r.term_type === "preferred") preferred.push(t);
    else allowed.push(t);
  }
  const fromRules = prohibited.length + preferred.length + allowed.length;

  // --- brand_voice_guidelines merge (see the header note) -------------------
  let fromBrandVoice = 0;
  if (scope.brandId != null) {
    const g = await tdb.get<{ preferred_terms: unknown; prohibited_terms: unknown }>(
      "SELECT preferred_terms, prohibited_terms FROM brand_voice_guidelines WHERE brand_id = ?",
      [scope.brandId],
    );
    if (g) {
      const seenProhibited = new Set(prohibited.map((t) => t.term.toLowerCase()));
      for (const term of parseJsonArray(g.prohibited_terms)) {
        if (seenProhibited.has(term.toLowerCase())) continue;
        seenProhibited.add(term.toLowerCase());
        prohibited.push({
          ruleId: null,
          term,
          termType: "prohibited",
          preferredAlternative: null,
          category: "brand_voice",
          reason: "Listed as a prohibited term in this brand's voice guidelines (Admin → Brand Guidelines).",
          severity: "warning",
          source: "brand_voice_guidelines",
        });
        fromBrandVoice++;
      }
      // brand_voice_guidelines.preferred_terms is a list of words the brand
      // WANTS used; there is no "use X instead of Y" pairing in that shape. It
      // is therefore contributed as `allowed` vocabulary (so the spelling agent
      // never flags it and the generator's preference is respected), NOT as a
      // `preferred` rule — inventing a non-preferred counterpart for it would
      // be making up a rule the brand manager never wrote.
      const seenAllowed = new Set(allowed.map((t) => t.term.toLowerCase()));
      for (const term of parseJsonArray(g.preferred_terms)) {
        if (seenAllowed.has(term.toLowerCase())) continue;
        seenAllowed.add(term.toLowerCase());
        allowed.push({
          ruleId: null,
          term,
          termType: "allowed",
          preferredAlternative: null,
          category: "brand_voice",
          reason: "Preferred term in this brand's voice guidelines.",
          severity: "info",
          source: "brand_voice_guidelines",
        });
        fromBrandVoice++;
      }
    }
  }

  return {
    prohibited,
    preferred,
    allowed,
    counts: { terminology_rules: fromRules, brand_voice_guidelines: fromBrandVoice },
  };
}

/** The scope of a document, for loadEffectiveTerminology. */
export function scopeForDocument(doc: {
  brand_id: number | null;
  target_country: string | null;
  countries_json: string | null;
  languages_json?: string | null;
}): TerminologyScope {
  let language = "en";
  if (doc.languages_json) {
    try {
      const parsed = JSON.parse(doc.languages_json) as unknown;
      if (Array.isArray(parsed) && parsed.length > 0) {
        const first = parsed[0];
        const code = typeof first === "string" ? first : (first as { code?: string })?.code;
        if (typeof code === "string" && code.trim()) language = code.trim().toLowerCase().slice(0, 2);
      }
    } catch { /* keep default */ }
  }
  return {
    brandId: doc.brand_id,
    countryCodes: documentCountries(doc),
    language,
  };
}

// ---------------------------------------------------------------------------
// Deterministic matcher
// ---------------------------------------------------------------------------

export interface TermMatch {
  term: EffectiveTerm;
  start: number;
  end: number;
  foundText: string;
}

const ALNUM = /[\p{L}\p{N}]/u;

function isBoundary(ch: string | undefined): boolean {
  return ch === undefined || !ALNUM.test(ch);
}

/**
 * Case-insensitive, boundary-aware occurrences of `term` in `text`.
 *
 * Boundary-aware matters more than it looks: the seeded prohibited term "safe"
 * must NOT fire on "safety profile", and "best" must not fire on "bestow". A
 * plain substring scan produces a flood of false positives that trains
 * reviewers to ignore the panel.
 *
 * A trailing plural "s" is accepted when the term ends in a letter, so "drug"
 * catches "drugs" and "side effect" catches "side effects". Anything richer
 * (stemming, inflection) is deliberately out of scope — an admin who needs a
 * specific inflected form adds it as its own rule, and the match stays exact
 * and explainable.
 */
export function findTermOccurrences(text: string, term: string): Array<{ start: number; end: number; found: string }> {
  const needle = term.trim().toLowerCase();
  if (!needle) return [];
  const hay = text.toLowerCase();
  const pluralOk = ALNUM.test(needle[needle.length - 1] ?? "");
  const out: Array<{ start: number; end: number; found: string }> = [];
  let from = 0;
  for (;;) {
    const i = hay.indexOf(needle, from);
    if (i === -1) break;
    from = i + 1;
    if (!isBoundary(hay[i - 1])) continue;
    let end = i + needle.length;
    if (!isBoundary(hay[end])) {
      if (pluralOk && hay[end] === "s" && isBoundary(hay[end + 1])) end += 1;
      else continue;
    }
    out.push({ start: i, end, found: text.slice(i, end) });
  }
  return out;
}

/**
 * Every prohibited/deprecated hit and every non-preferred-form hit in `text`.
 * Pure: no DB, no model. This is the function the tests lean on hardest.
 */
export function scanTextForTerms(
  text: string,
  terminology: Pick<EffectiveTerminology, "prohibited" | "preferred">,
): { violations: TermMatch[]; nonPreferred: TermMatch[] } {
  const collect = (terms: EffectiveTerm[]): TermMatch[] => {
    const matches: TermMatch[] = [];
    for (const t of terms) {
      for (const occ of findTermOccurrences(text, t.term)) {
        matches.push({ term: t, start: occ.start, end: occ.end, foundText: occ.found });
      }
    }
    // Longest match wins at a given position: with both "safe" and
    // "no side effects" configured, a reviewer should see the specific rule,
    // not two overlapping ones.
    matches.sort((a, b) => a.start - b.start || b.end - a.end);
    const kept: TermMatch[] = [];
    let lastEnd = -1;
    let lastRule: number | null | undefined;
    for (const m of matches) {
      if (m.start < lastEnd && m.term.ruleId === lastRule) continue;
      if (m.start < lastEnd && kept.length > 0 && kept[kept.length - 1]!.end >= m.end) continue;
      kept.push(m);
      lastEnd = m.end;
      lastRule = m.term.ruleId;
    }
    return kept;
  };
  return {
    violations: collect(terminology.prohibited),
    nonPreferred: collect(terminology.preferred),
  };
}

// ---------------------------------------------------------------------------
// Persisted per-document scan (term_scan_results)
// ---------------------------------------------------------------------------

export interface TermScanResultRow {
  id: number;
  document_id: number;
  rule_id: number;
  found_text: string;
  context_snippet: string | null;
  location: string | null;
  status: ScanResultStatus;
  resolved_by: number | null;
  resolved_at: string | null;
  resolution_note: string | null;
  scan_run_id: string | null;
  created_at: string;
  // joined
  term?: string;
  term_type?: TermType;
  severity?: TermSeverity;
  category?: string | null;
  reason?: string | null;
  preferred_alternative?: string | null;
}

const SCAN_RESULT_COLUMNS = `r.id, r.document_id, r.rule_id, r.found_text, r.context_snippet, r.location,
  r.status, r.resolved_by, r.resolved_at, r.resolution_note, r.scan_run_id, r.created_at,
  t.term, t.term_type, t.severity, t.category, t.reason, t.preferred_alternative`;

export async function listTermScanResults(
  tdb: TenantDb,
  documentId: number,
  filter: { status?: string } = {},
): Promise<TermScanResultRow[]> {
  const where = ["r.document_id = ?"];
  const params: unknown[] = [documentId];
  if (filter.status) { where.push("r.status = ?"); params.push(filter.status); }
  return tdb.all<TermScanResultRow>(
    `SELECT ${SCAN_RESULT_COLUMNS}
       FROM term_scan_results r
       JOIN terminology_rules t ON t.id = r.rule_id
      WHERE ${where.join(" AND ")}
      ORDER BY r.id`,
    params,
  );
}

export async function updateTermScanResultStatus(
  tdb: TenantDb,
  documentId: number,
  resultId: number,
  status: ScanResultStatus,
  userId: number,
  note?: string | null,
): Promise<TermScanResultRow | undefined> {
  const updated = await tdb.run(
    `UPDATE term_scan_results
        SET status = ?, resolved_by = ?, resolved_at = now(), resolution_note = ?
      WHERE id = ? AND document_id = ?`,
    [status, userId, note ?? null, resultId, documentId],
  );
  if ((updated.changes ?? 0) === 0) return undefined;
  return tdb.get<TermScanResultRow>(
    `SELECT ${SCAN_RESULT_COLUMNS}
       FROM term_scan_results r JOIN terminology_rules t ON t.id = r.rule_id
      WHERE r.id = ?`,
    [resultId],
  );
}

export interface TerminologyScanSummary {
  scan_run_id: string;
  total_findings: number;
  prohibited: number;
  missing_preferred: number;
  severity_breakdown: Record<TermSeverity, number>;
  brand_voice_findings: number;
  terms_considered: number;
  carried_over: number;
}

/** A finding that has no terminology_rules row behind it (brand voice guideline). */
export interface UnpersistedFinding {
  term: string;
  found_text: string;
  context_snippet: string;
  location: string;
  severity: TermSeverity;
  reason: string | null;
  finding_type: "prohibited_term" | "missing_preferred_term";
  source: "brand_voice_guidelines";
}

export interface TerminologyScanResult {
  summary: TerminologyScanSummary;
  results: TermScanResultRow[];
  /**
   * Brand-voice-guideline hits. term_scan_results.rule_id is NOT NULL with an
   * FK to terminology_rules, and a brand-voice term has no such row — so these
   * are returned rather than stored. Feature 2's ai_precheck_findings table
   * (whose terminology_rule_id IS nullable) is where they get persisted.
   */
  brand_voice_findings: UnpersistedFinding[];
}

/**
 * Run the deterministic terminology scan over a document and persist the
 * rule-backed hits.
 *
 * Re-running is non-destructive of reviewer intent: rows a reviewer already
 * marked resolved / ignored / false_positive for the same rule + same found
 * text SURVIVE and are not re-flagged. Only stale 'flagged' rows are replaced.
 */
export async function runTerminologyScan(
  tdb: TenantDb,
  tenantId: number,
  documentId: number,
  opts: { includeAssets?: boolean } = {},
): Promise<TerminologyScanResult> {
  const doc = await tdb.get<{
    id: number; brand_id: number | null; target_country: string | null;
    countries_json: string | null; languages_json: string | null;
  }>(
    "SELECT id, brand_id, target_country, countries_json, languages_json FROM documents WHERE id = ?",
    [documentId],
  );
  if (!doc) throw new Error(`document ${documentId} not found`);

  const terminology = await loadEffectiveTerminology(tdb, scopeForDocument(doc));
  const dt = await gatherDocumentText(tdb, tenantId, documentId, {
    includeAssets: opts.includeAssets ?? true,
  });
  const { violations, nonPreferred } = scanTextForTerms(dt.combined, terminology);

  const scanRunId = randomUUID();

  // Decisions a reviewer already made, keyed by rule + the exact text found.
  const decided = await tdb.all<{ rule_id: number; found_text: string }>(
    `SELECT rule_id, found_text FROM term_scan_results
      WHERE document_id = ? AND status <> 'flagged'`,
    [documentId],
  );
  const decidedKeys = new Set(decided.map((d) => `${d.rule_id}::${d.found_text.toLowerCase()}`));

  await tdb.run(
    "DELETE FROM term_scan_results WHERE document_id = ? AND status = 'flagged'",
    [documentId],
  );

  const brandVoice: UnpersistedFinding[] = [];
  const severityBreakdown: Record<TermSeverity, number> = { error: 0, warning: 0, info: 0 };
  let carriedOver = 0;
  let persisted = 0;

  const handle = async (m: TermMatch, findingType: UnpersistedFinding["finding_type"]) => {
    const seg = segmentAt(dt, m.start);
    const location = seg?.location ?? "Document text";
    const snippet = contextSnippet(dt.combined, m.start, m.end);
    // Non-preferred forms are advisory by definition; the rule's own severity
    // governs a prohibited hit.
    const severity: TermSeverity = findingType === "missing_preferred_term" ? "info" : m.term.severity;
    severityBreakdown[severity]++;

    if (m.term.ruleId == null) {
      brandVoice.push({
        term: m.term.term,
        found_text: m.foundText,
        context_snippet: snippet,
        location,
        severity,
        reason: m.term.reason,
        finding_type: findingType,
        source: "brand_voice_guidelines",
      });
      return;
    }
    if (decidedKeys.has(`${m.term.ruleId}::${m.foundText.toLowerCase()}`)) {
      carriedOver++;
      return;
    }
    await tdb.run(
      `INSERT INTO term_scan_results
         (document_id, rule_id, found_text, context_snippet, location, status, scan_run_id)
       VALUES (?, ?, ?, ?, ?, 'flagged', ?)`,
      [documentId, m.term.ruleId, m.foundText, snippet, location, scanRunId],
    );
    persisted++;
  };

  for (const m of violations) await handle(m, "prohibited_term");
  for (const m of nonPreferred) await handle(m, "missing_preferred_term");

  const results = await listTermScanResults(tdb, documentId);
  return {
    summary: {
      scan_run_id: scanRunId,
      total_findings: persisted + brandVoice.length,
      prohibited: violations.length,
      missing_preferred: nonPreferred.length,
      severity_breakdown: severityBreakdown,
      brand_voice_findings: brandVoice.length,
      terms_considered:
        terminology.prohibited.length + terminology.preferred.length + terminology.allowed.length,
      carried_over: carriedOver,
    },
    results,
    brand_voice_findings: brandVoice,
  };
}
