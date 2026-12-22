/**
 * Runtime evaluation of `transitions.conditions_json` and
 * `lifecycles.applies_to_conditions_json` — F7.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS EXISTS
 * ---------------------------------------------------------------------------
 * Both columns have been in the schema since 001_baseline.sql, and the admin
 * API has always round-tripped them. Nothing ever READ them, so every document
 * walked identical stages regardless of what a workflow author configured. This
 * module is the read side.
 *
 * ---------------------------------------------------------------------------
 * THE SHAPE
 * ---------------------------------------------------------------------------
 * There was no existing shape to conform to: the transitions admin API stores
 * `JSON.stringify(body.conditions_json)` with no validation, every
 * conditions_json in the database is NULL, and the lifecycles screen exposed
 * applies_to_conditions_json as an unvalidated free-text box. So the shape is
 * defined here, and it is deliberately the simplest one that covers the cases
 * the feature is for:
 *
 *     null | "" | [] | "null"        → always true (no conditions configured)
 *     [ {field, operator, value}, … ] → ALL must hold (AND)
 *     {field, operator, value}        → a single condition, same as a 1-element array
 *
 * AND rather than a general boolean tree, because "this route applies when the
 * material is X and Y" is what a review path actually is, and an expression
 * language nobody can read in the admin UI would be worse than no feature.
 *
 * ---------------------------------------------------------------------------
 * FAIL CLOSED, LOUDLY-ENOUGH
 * ---------------------------------------------------------------------------
 * A condition that cannot be parsed, names an unknown field, or names an
 * unknown operator evaluates to FALSE, and the reason is logged. The asymmetry
 * is deliberate: a malformed condition hiding a route is a visible workflow
 * problem someone will report, whereas a malformed condition silently opening a
 * route is a document taking a review path a human decided it should not take.
 * In a regulated system the second failure is much worse than the first.
 *
 * The ONE exception is "no conditions at all", which is true — that is not a
 * malformed condition, it is the overwhelmingly common case of a transition
 * nobody has restricted.
 */

import type { TenantDb } from "../../db/pg/tenantDb.js";
import { logger } from "../../lib/logger.js";
import { canonicalCountryCode } from "../../lib/countryCodes.js";

export const CONDITION_OPERATORS = [
  "equals",
  "not_equals",
  "in",
  "not_in",
  "gt",
  "gte",
  "lt",
  "lte",
  "is_true",
  "is_false",
  "is_set",
  "is_not_set",
] as const;
export type ConditionOperator = (typeof CONDITION_OPERATORS)[number];

/**
 * Every field a condition may name, grouped as the feature spec groups them.
 * Adding a field here and a case in `resolveField` is the whole extension
 * point; nothing else needs to change.
 */
export const CONDITION_FIELDS = {
  metadata: [
    "content_type",
    "country_code",
    "brand_id",
    "therapy_id",
    "molecule_id",
    "document_type_id",
    "object_type_id",
    "priority",
    "audience",
    "classification",
  ],
  claims: [
    "has_claims",
    "claims_count",
    "has_comparative_claims",
    "has_safety_claims",
    "has_efficacy_claims",
  ],
  risk: ["compliance_risk_score", "risk_level"],
  amendment: ["amendment_type", "requires_full_review", "is_amendment"],
  ai: ["is_ai_generated", "ai_generation_surface"],
} as const;

export const ALL_CONDITION_FIELDS: string[] = Object.values(CONDITION_FIELDS).flat();

export interface Condition {
  field: string;
  operator: ConditionOperator;
  value?: unknown;
}

export interface EvaluationTrace {
  field: string;
  operator: string;
  expected: unknown;
  actual: unknown;
  passed: boolean;
  note?: string;
}

export interface EvaluationResult {
  passed: boolean;
  /** One entry per condition, in order — what the admin UI's "why?" needs. */
  trace: EvaluationTrace[];
}

/**
 * The document shape the evaluator needs. A superset is fine.
 *
 * `id` is nullable so the SAME evaluator can answer "which lifecycles apply to
 * the document about to be created?" — at that moment there is no row to join
 * against, so the claims / amendment / AI resolvers answer with their
 * empty-document values rather than the caller needing a second code path.
 */
export interface EvaluableDocument {
  id: number | null;
  content_type?: string | null;
  target_country?: string | null;
  brand_id?: number | null;
  therapy_area_id?: number | null;
  molecule_id?: number | null;
  document_type_id?: number | null;
  object_type_id?: number | null;
  priority?: string | null;
  compliance_risk_score?: number | null;
  current_version_id?: number | null;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/**
 * Normalise whatever is in the column into a list of conditions.
 *
 * Returns [] for "nothing configured" and null for "configured but unusable" —
 * the caller treats those differently (true vs false), which is the entire
 * point of distinguishing them.
 */
export function parseConditions(raw: unknown): Condition[] | null {
  if (raw == null) return [];
  let value: unknown = raw;

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "" || trimmed === "null" || trimmed === "[]" || trimmed === "{}") return [];
    try {
      value = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (value == null) return [];

  const list = Array.isArray(value) ? value : [value];
  if (list.length === 0) return [];

  const out: Condition[] = [];
  for (const entry of list) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
    const c = entry as Record<string, unknown>;
    const field = typeof c.field === "string" ? c.field.trim() : "";
    const operator = typeof c.operator === "string" ? c.operator.trim() : "";
    if (!field || !operator) return null;
    if (!(CONDITION_OPERATORS as readonly string[]).includes(operator)) return null;
    out.push({ field, operator: operator as ConditionOperator, value: c.value });
  }
  return out;
}

/** Used by the admin API to reject a condition set before it is stored. */
export function validateConditions(raw: unknown): { ok: true } | { ok: false; error: string } {
  const parsed = parseConditions(raw);
  if (parsed === null) {
    return { ok: false, error: "conditions_json must be a list of {field, operator, value} objects" };
  }
  for (const c of parsed) {
    if (!ALL_CONDITION_FIELDS.includes(c.field)) {
      return { ok: false, error: `unknown condition field "${c.field}"` };
    }
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Field resolution
// ---------------------------------------------------------------------------

interface ResolverCache {
  claims?: { total: number; byType: Record<string, number> };
  versionData?: Record<string, unknown>;
  amendment?: { amendment_type: string; requires_full_review: boolean } | null;
  aiGenerated?: { ai_generated: boolean; ai_generation_surface: string | null } | null;
}

/**
 * Whether `documents` carries the F14 AI-provenance columns yet.
 *
 * F7 ships in the routing group and F14 in the AI-audit group, so on a database
 * that has one migration and not the other the AI conditions must degrade
 * rather than throw. Checked once per process against the catalog, not guessed.
 */
let aiColumnsPresent: boolean | null = null;
async function hasAiProvenanceColumns(tdb: TenantDb): Promise<boolean> {
  if (aiColumnsPresent !== null) return aiColumnsPresent;
  try {
    const row = await tdb.raw.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'documents' AND column_name = 'ai_generated'`,
    );
    aiColumnsPresent = Number(row?.n ?? 0) > 0;
  } catch {
    aiColumnsPresent = false;
  }
  return aiColumnsPresent;
}

/** Test seam — the column probe is memoised for the process lifetime. */
export function resetConditionEvaluatorCaches(): void {
  aiColumnsPresent = null;
}

async function loadClaims(
  tdb: TenantDb, documentId: number | null, cache: ResolverCache,
): Promise<{ total: number; byType: Record<string, number> }> {
  if (cache.claims) return cache.claims;
  if (documentId == null) {
    cache.claims = { total: 0, byType: {} };
    return cache.claims;
  }
  const rows = await tdb.all<{ claim_type: string; n: number }>(
    `SELECT c.claim_type, COUNT(*) AS n
       FROM document_claims dc
       JOIN claims c ON c.id = dc.claim_id
      WHERE dc.document_id = ?
      GROUP BY c.claim_type`,
    [documentId],
  );
  const byType: Record<string, number> = {};
  let total = 0;
  for (const r of rows) {
    byType[r.claim_type] = Number(r.n);
    total += Number(r.n);
  }
  cache.claims = { total, byType };
  return cache.claims;
}

async function loadVersionData(
  tdb: TenantDb, doc: EvaluableDocument, cache: ResolverCache,
): Promise<Record<string, unknown>> {
  if (cache.versionData) return cache.versionData;
  cache.versionData = {};
  if (doc.current_version_id != null) {
    const v = await tdb.get<{ data_json: string }>(
      "SELECT data_json FROM document_versions WHERE id = ?", [doc.current_version_id],
    );
    if (v?.data_json) {
      try { cache.versionData = JSON.parse(v.data_json) as Record<string, unknown>; } catch { /* keep {} */ }
    }
  }
  return cache.versionData;
}

async function loadOpenAmendment(
  tdb: TenantDb, documentId: number | null, cache: ResolverCache,
): Promise<{ amendment_type: string; requires_full_review: boolean } | null> {
  if (cache.amendment !== undefined) return cache.amendment;
  if (documentId == null) { cache.amendment = null; return null; }
  const row = await tdb.get<{ amendment_type: string; requires_full_review: boolean }>(
    `SELECT amendment_type, requires_full_review
       FROM document_amendments
      WHERE document_id = ? AND status = 'in_progress'
      ORDER BY id DESC LIMIT 1`,
    [documentId],
  );
  cache.amendment = row ?? null;
  return cache.amendment;
}

/** Risk bands, matching the thresholds the UI badges use. */
export function riskLevelFor(score: number | null | undefined): string | null {
  if (score == null) return null;
  if (score >= 70) return "high";
  if (score >= 40) return "medium";
  return "low";
}

async function resolveField(
  tdb: TenantDb,
  doc: EvaluableDocument,
  field: string,
  cache: ResolverCache,
): Promise<{ ok: true; value: unknown } | { ok: false; note: string }> {
  switch (field) {
    // --- metadata ---------------------------------------------------------
    case "content_type": return { ok: true, value: doc.content_type ?? null };
    case "country_code": return { ok: true, value: doc.target_country ?? null };
    case "brand_id": return { ok: true, value: doc.brand_id ?? null };
    case "therapy_id": return { ok: true, value: doc.therapy_area_id ?? null };
    case "molecule_id": return { ok: true, value: doc.molecule_id ?? null };
    case "document_type_id": return { ok: true, value: doc.document_type_id ?? null };
    case "object_type_id": return { ok: true, value: doc.object_type_id ?? null };
    case "priority": return { ok: true, value: doc.priority ?? null };

    // `documents` has no audience column in this schema — audience is part of
    // the per-object-type field payload, so it is read from the current
    // version's data_json rather than invented as a column.
    case "audience": {
      const data = await loadVersionData(tdb, doc, cache);
      return { ok: true, value: data.audience ?? data["target-audience"] ?? null };
    }

    case "classification": {
      // F17's column. Read defensively for the same reason the AI columns are:
      // the retention group may not have landed on this database yet.
      if (doc.id == null) return { ok: true, value: null };
      const row = await tdb.get<{ classification: string | null }>(
        "SELECT classification FROM documents WHERE id = ?", [doc.id],
      ).catch(() => undefined);
      return { ok: true, value: row?.classification ?? null };
    }

    // --- claims -----------------------------------------------------------
    case "has_claims": {
      const c = await loadClaims(tdb, doc.id, cache);
      return { ok: true, value: c.total > 0 };
    }
    case "claims_count": {
      const c = await loadClaims(tdb, doc.id, cache);
      return { ok: true, value: c.total };
    }
    case "has_comparative_claims": {
      const c = await loadClaims(tdb, doc.id, cache);
      return { ok: true, value: (c.byType.comparative ?? 0) > 0 };
    }
    case "has_safety_claims": {
      const c = await loadClaims(tdb, doc.id, cache);
      return { ok: true, value: (c.byType.safety ?? 0) > 0 };
    }
    case "has_efficacy_claims": {
      const c = await loadClaims(tdb, doc.id, cache);
      return { ok: true, value: (c.byType.efficacy ?? 0) > 0 };
    }

    // --- risk -------------------------------------------------------------
    case "compliance_risk_score": return { ok: true, value: doc.compliance_risk_score ?? null };
    case "risk_level": return { ok: true, value: riskLevelFor(doc.compliance_risk_score) };

    // --- amendment --------------------------------------------------------
    case "amendment_type": {
      const a = await loadOpenAmendment(tdb, doc.id, cache);
      return { ok: true, value: a?.amendment_type ?? null };
    }
    case "requires_full_review": {
      const a = await loadOpenAmendment(tdb, doc.id, cache);
      return { ok: true, value: a ? !!a.requires_full_review : false };
    }
    case "is_amendment": {
      const a = await loadOpenAmendment(tdb, doc.id, cache);
      return { ok: true, value: a != null };
    }

    // --- AI (F14) ---------------------------------------------------------
    case "is_ai_generated":
    case "ai_generation_surface": {
      if (!(await hasAiProvenanceColumns(tdb))) {
        // Not an error: the column simply does not exist yet. Report the
        // "nothing was AI-generated" answer, which is true of a database with
        // no provenance tracking.
        return { ok: true, value: field === "is_ai_generated" ? false : null };
      }
      if (cache.aiGenerated === undefined) {
        cache.aiGenerated = doc.id == null
          ? null
          : (await tdb.get<{ ai_generated: boolean; ai_generation_surface: string | null }>(
              "SELECT ai_generated, ai_generation_surface FROM documents WHERE id = ?", [doc.id],
            )) ?? null;
      }
      return field === "is_ai_generated"
        ? { ok: true, value: !!cache.aiGenerated?.ai_generated }
        : { ok: true, value: cache.aiGenerated?.ai_generation_surface ?? null };
    }

    default:
      return { ok: false, note: `unknown condition field "${field}"` };
  }
}

// ---------------------------------------------------------------------------
// Operators
// ---------------------------------------------------------------------------

/**
 * Loose scalar comparison.
 *
 * Numbers arriving as strings out of a JSON text box are the normal case here
 * (a brand_id typed into an admin form is "12", the column is 12), so equality
 * compares string forms after a null check. Strings compare case-insensitively
 * because country codes and content types are written both ways by hand.
 */
function looseEquals(actual: unknown, expected: unknown): boolean {
  if (actual == null || expected == null) return actual == null && expected == null;
  if (typeof actual === "boolean" || typeof expected === "boolean") {
    return toBool(actual) === toBool(expected);
  }
  if (typeof actual === "number" || typeof expected === "number") {
    const a = Number(actual);
    const b = Number(expected);
    if (!Number.isNaN(a) && !Number.isNaN(b)) return a === b;
  }
  return String(actual).trim().toLowerCase() === String(expected).trim().toLowerCase();
}

function toBool(v: unknown): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    return s === "true" || s === "1" || s === "yes";
  }
  return false;
}

function toNumber(v: unknown): number | null {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** A condition's expected country value(s), each folded onto the canonical code. */
function canonicalCountryExpected(expected: unknown): unknown {
  if (Array.isArray(expected)) return expected.map((e) => canonicalCountryCode(e) ?? e);
  if (typeof expected === "string") {
    return expected.split(",").map((e) => canonicalCountryCode(e) ?? e.trim()).join(",");
  }
  return expected;
}

function applyOperator(
  operator: ConditionOperator, actual: unknown, expected: unknown,
): { ok: true; passed: boolean } | { ok: false; note: string } {
  switch (operator) {
    case "equals": return { ok: true, passed: looseEquals(actual, expected) };
    case "not_equals": return { ok: true, passed: !looseEquals(actual, expected) };
    case "in":
    case "not_in": {
      const list = Array.isArray(expected)
        ? expected
        : typeof expected === "string"
          ? expected.split(",").map((s) => s.trim()).filter(Boolean)
          : null;
      if (list === null) return { ok: false, note: `operator "${operator}" needs an array or comma-separated value` };
      const hit = list.some((e) => looseEquals(actual, e));
      return { ok: true, passed: operator === "in" ? hit : !hit };
    }
    case "gt": case "gte": case "lt": case "lte": {
      const a = toNumber(actual);
      const b = toNumber(expected);
      // A null actual (e.g. an unscored document) does not satisfy a numeric
      // comparison. It fails closed, like every other unresolvable case.
      if (a === null || b === null) return { ok: true, passed: false };
      switch (operator) {
        case "gt": return { ok: true, passed: a > b };
        case "gte": return { ok: true, passed: a >= b };
        case "lt": return { ok: true, passed: a < b };
        default: return { ok: true, passed: a <= b };
      }
    }
    case "is_true": return { ok: true, passed: toBool(actual) };
    case "is_false": return { ok: true, passed: !toBool(actual) };
    case "is_set": return { ok: true, passed: actual != null && actual !== "" };
    case "is_not_set": return { ok: true, passed: actual == null || actual === "" };
    default: return { ok: false, note: `unknown operator "${String(operator)}"` };
  }
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

/**
 * Evaluate a condition set against a document. See the module header for the
 * fail-closed contract.
 */
export async function evaluateConditionsDetailed(
  tdb: TenantDb,
  raw: unknown,
  doc: EvaluableDocument,
  context?: { label?: string },
): Promise<EvaluationResult> {
  const parsed = parseConditions(raw);
  if (parsed === null) {
    logger.warn(
      { documentId: doc.id, conditions: raw, context: context?.label },
      "workflow conditions: unparseable conditions_json — treating as NOT satisfied",
    );
    return {
      passed: false,
      trace: [{
        field: "(whole set)", operator: "(parse)", expected: raw, actual: null,
        passed: false, note: "conditions_json could not be parsed",
      }],
    };
  }
  if (parsed.length === 0) return { passed: true, trace: [] };

  const cache: ResolverCache = {};
  const trace: EvaluationTrace[] = [];
  let passed = true;

  for (const cond of parsed) {
    const resolved = await resolveField(tdb, doc, cond.field, cache);
    if (!resolved.ok) {
      logger.warn(
        { documentId: doc.id, field: cond.field, context: context?.label },
        "workflow conditions: unknown field — treating as NOT satisfied",
      );
      trace.push({
        field: cond.field, operator: cond.operator, expected: cond.value,
        actual: null, passed: false, note: resolved.note,
      });
      passed = false;
      continue;
    }
    // M13 — a condition written "IN" still matches a document stored "IND"
    // (new writes are canonical) and vice versa: both sides are folded.
    const outcome = cond.field === "country_code"
      ? applyOperator(cond.operator, canonicalCountryCode(resolved.value) ?? resolved.value, canonicalCountryExpected(cond.value))
      : applyOperator(cond.operator, resolved.value, cond.value);
    if (!outcome.ok) {
      logger.warn(
        { documentId: doc.id, field: cond.field, operator: cond.operator, context: context?.label },
        "workflow conditions: bad operator usage — treating as NOT satisfied",
      );
      trace.push({
        field: cond.field, operator: cond.operator, expected: cond.value,
        actual: resolved.value, passed: false, note: outcome.note,
      });
      passed = false;
      continue;
    }
    trace.push({
      field: cond.field, operator: cond.operator, expected: cond.value,
      actual: resolved.value, passed: outcome.passed,
    });
    if (!outcome.passed) passed = false;
  }

  return { passed, trace };
}

/** The boolean-only form most call sites want. */
export async function evaluateConditions(
  tdb: TenantDb,
  raw: unknown,
  doc: EvaluableDocument,
  context?: { label?: string },
): Promise<boolean> {
  return (await evaluateConditionsDetailed(tdb, raw, doc, context)).passed;
}
