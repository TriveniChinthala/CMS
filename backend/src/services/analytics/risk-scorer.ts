/**
 * Compliance Risk Score — Innovation Feature 1.
 *
 * Computes a 0-100 score predicting how likely a document is to hit compliance
 * problems during MLR review, as the weighted average of 8 independent factors.
 * Higher = riskier = route to a senior reviewer / budget more review time.
 *
 * DESIGN NOTES / schema reconciliation (the spec's pseudocode assumed columns
 * this schema does not have — each substitution is called out where it happens):
 *
 *  - There is no `claims.category` column; `claims.claim_type` is the real one,
 *    and its live vocabulary is efficacy / safety / dosage / administration /
 *    clinical_evidence / differentiator. There is NO 'comparative' value, so
 *    "comparative claim" is detected from `differentiator` claim_type plus a
 *    head-to-head keyword heuristic over claim_text (see isComparativeClaim).
 *
 *  - There is no single `documents.content_type` taxonomy column usable for
 *    risk: `documents.content_type` is only promotional/non_promotional. The
 *    real material type is `documents.document_type_id` -> content_taxonomy
 *    .type_code, whose vocabulary differs from the spec's names (no
 *    `journal_ad`, no `visual_aid`, no `internal_training`). CONTENT_TYPE_RISK
 *    maps the real type_codes; non_promotional documents take the spec's
 *    "internal" tier.
 *
 *  - Country codes: this tenant's data uses ISO 3166-1 alpha-2 ('IN','GB','US')
 *    while the regulatory content is usually written alpha-3 ('IND','GBR').
 *    normalizeCountry() folds both onto alpha-3 so either storage works.
 *
 *  - services/fairBalance.ts validates PAIRING, it does not compute a ratio.
 *    Factor 4 therefore uses the closest available proxy: the safety-to-
 *    (safety+efficacy) claim ratio on the document.
 *
 *  - Parallel-review sub-decisions (from_stage_id = to_stage_id with a non-null
 *    parallel_assignment_id) are NOT stage moves and are excluded from the
 *    historical-rejection factor, matching the fix already applied in
 *    insights.ts / my-tasks.ts / expiry.ts.
 */

import type { Db } from "../../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../../db/pg/tenantDb.js";
import { logger } from "../../lib/logger.js";
import { toAlpha3 } from "../../lib/countryCodes.js";

// ---------------------------------------------------------------------------
// Factor codes + defaults
// ---------------------------------------------------------------------------

export const RISK_FACTOR_CODES = [
  "claims_density",
  "content_type",
  "country_tier",
  "safety_ratio",
  "historical_rejection",
  "product_age",
  "author_experience",
  "mlr_failures",
] as const;

export type RiskFactorCode = (typeof RISK_FACTOR_CODES)[number];

export const DEFAULT_FACTOR_WEIGHTS: Record<RiskFactorCode, number> = {
  claims_density: 15,
  content_type: 10,
  country_tier: 15,
  safety_ratio: 20,
  historical_rejection: 15,
  product_age: 10,
  author_experience: 5,
  mlr_failures: 10,
};

export const DEFAULT_FACTOR_NAMES: Record<RiskFactorCode, string> = {
  claims_density: "Claims Density",
  content_type: "Content Type Risk",
  country_tier: "Country Regulatory Tier",
  safety_ratio: "Safety Content Ratio",
  historical_rejection: "Historical Rejection Rate",
  product_age: "New vs Existing Product",
  author_experience: "Author Experience",
  mlr_failures: "MLR Checklist Failures",
};

export interface RiskFactorResult {
  score: number;
  weight: number;
  detail: string;
}

export type RiskBreakdown = Partial<Record<RiskFactorCode, RiskFactorResult>>;

export interface RiskScoreResult {
  score: number;
  breakdown: RiskBreakdown;
}

export type RiskLevel = "low" | "medium" | "high" | "critical";

/** 0-25 Low (green) · 26-50 Medium (yellow) · 51-75 High (orange) · 76-100 Critical (red). */
export function riskLevel(score: number | null | undefined): RiskLevel | null {
  if (score == null) return null;
  if (score <= 25) return "low";
  if (score <= 50) return "medium";
  if (score <= 75) return "high";
  return "critical";
}

// ---------------------------------------------------------------------------
// Factor 2 — content-type risk, keyed on the REAL content_taxonomy vocabulary
// (migration 037). The spec's names map on as follows:
//   journal_ad / print_advertising -> print_advertising (+ digital_advertising)
//   visual_aid                     -> electronic_detail_aid
//   internal_training              -> no such type_code; documents flagged
//                                     content_type='non_promotional' take the
//                                     internal tier instead (see below).
// ---------------------------------------------------------------------------
const CONTENT_TYPE_RISK: Record<string, number> = {
  print_advertising: 90,
  digital_advertising: 85,
  social_media: 70,
  video: 65,
  video_component: 65,
  broadcast: 65,
  email: 60,
  brochure: 50,
  electronic_detail_aid: 50,
  event_resources: 50,
  mailing_letter: 55,
  website: 60,
  app: 60,
  promotional_aid: 45,
  presentation: 40,
  press_release: 30,
  text_communication: 25,
  brand_guidelines: 20,
  // Reference / component material carries little standalone promotional risk.
  publication: 25,
  data_on_file: 20,
  labeling: 35,
  monograph: 30,
  instructions_for_use: 25,
  important_safety_information: 30,
  government_authority_report: 20,
  graph: 25,
  logo: 15,
  photo: 15,
  image: 15,
  audio: 30,
  template: 20,
  ref_website: 20,
};

const CONTENT_TYPE_RISK_DEFAULT = 50;
const NON_PROMOTIONAL_RISK = 20; // the spec's `internal_training` tier

// ---------------------------------------------------------------------------
// Factor 3 — country regulatory tier, alpha-3 keyed.
// ---------------------------------------------------------------------------
const COUNTRY_TIER: Record<string, number> = {
  USA: 95,
  GBR: 80,
  JPN: 80,
  DEU: 75,
  FRA: 75,
  ITA: 75,
  ESP: 75,
  NLD: 75,
  BEL: 75,
  IRL: 75,
  AUT: 75,
  CHE: 75,
  SWE: 75,
  DNK: 75,
  POL: 75,
  CAN: 85,
  AUS: 75,
  IND: 50,
  // SE Asia / emerging
  VNM: 40,
  THA: 40,
  IDN: 40,
  PHL: 40,
  MYS: 40,
  SGP: 55,
  BGD: 40,
  LKA: 40,
  NPL: 40,
  MMR: 40,
};
const COUNTRY_TIER_DEFAULT = 50;
const INTERNAL_ONLY_TIER = 10; // no country assigned at all == internal-only

/**
 * Fold a stored country code (alpha-2, alpha-3 or the legacy "UK") onto
 * alpha-3 — the comparison key every regulatory consumer uses. Delegates to
 * lib/countryCodes.ts (tracker M13), which covers the full ISO list rather
 * than the 29 codes this module used to know.
 */
export function normalizeCountry(code: string | null | undefined): string | null {
  return toAlpha3(code);
}

/** Every country code on a document: target_country plus countries_json. */
export function documentCountries(doc: {
  target_country: string | null;
  countries_json: string | null;
}): string[] {
  const out = new Set<string>();
  const primary = normalizeCountry(doc.target_country);
  if (primary) out.add(primary);
  if (doc.countries_json) {
    try {
      const arr = JSON.parse(doc.countries_json) as unknown;
      if (Array.isArray(arr)) {
        for (const raw of arr) {
          const n = normalizeCountry(typeof raw === "string" ? raw : String(raw));
          if (n) out.add(n);
        }
      }
    } catch { /* malformed JSON is treated as "no extra countries" */ }
  }
  return [...out];
}

// ---------------------------------------------------------------------------
// Comparative-claim detection
//
// `claims.claim_type` has no 'comparative' value in this schema (the live
// vocabulary is efficacy / safety / dosage / administration / clinical_evidence
// / differentiator). `differentiator` is the closest structural signal — it is
// literally the "what sets this product apart" claim slot — and is backed up by
// a head-to-head keyword scan of the claim text so an efficacy claim phrased as
// a comparison ("superior to X") is still caught. Deliberately conservative:
// this only adds a risk bonus, it never suppresses review.
// ---------------------------------------------------------------------------
const COMPARATIVE_PATTERNS = [
  /\bversus\b/i, /\bvs\.?\b/i, /\bcompared\s+(?:to|with)\b/i, /\bcomparative\b/i,
  /\bsuperior(?:ity)?\s+to\b/i, /\bbetter\s+than\b/i, /\bmore\s+effective\s+than\b/i,
  /\bnon-?inferior(?:ity)?\b/i, /\boutperform/i, /\bgreater\s+than\s+(?:that\s+of|comparator)/i,
  /\bhead-to-head\b/i, /\bcomparator\b/i, /\bfirst[- ]in[- ]class\b/i, /\bonly\s+product\b/i,
];

export function isComparativeClaim(claim: { claim_type: string; claim_text: string }): boolean {
  if (claim.claim_type === "differentiator") return true;
  return COMPARATIVE_PATTERNS.some((re) => re.test(claim.claim_text ?? ""));
}

// ---------------------------------------------------------------------------
// Config loading
// ---------------------------------------------------------------------------

export interface RiskFactorConfigRow {
  id: number;
  factor_name: string;
  factor_code: string;
  weight: number;
  description: string | null;
  is_active: boolean;
}

export async function listRiskConfig(tdb: TenantDb): Promise<RiskFactorConfigRow[]> {
  return tdb.all<RiskFactorConfigRow>(
    `SELECT id, factor_name, factor_code, weight, description, is_active
       FROM risk_score_config ORDER BY id`,
  );
}

/**
 * Effective weight per factor. A row that is missing falls back to the default
 * weight; a row explicitly deactivated gets weight 0 and drops out of both the
 * numerator and the denominator, so deactivating a factor re-normalises the
 * remaining ones rather than silently deflating every score.
 */
async function effectiveWeights(tdb: TenantDb): Promise<Record<RiskFactorCode, number>> {
  const weights = { ...DEFAULT_FACTOR_WEIGHTS };
  let rows: RiskFactorConfigRow[] = [];
  try {
    rows = await listRiskConfig(tdb);
  } catch (e) {
    logger.warn({ err: (e as Error).message }, "risk-scorer: config read failed, using defaults");
    return weights;
  }
  for (const r of rows) {
    if (!RISK_FACTOR_CODES.includes(r.factor_code as RiskFactorCode)) continue;
    const code = r.factor_code as RiskFactorCode;
    weights[code] = r.is_active ? Number(r.weight) : 0;
  }
  return weights;
}

/**
 * Idempotent per-tenant seed of the 8 factor rows. Migration 053 seeds the
 * tenants that existed when it ran; this covers tenants created afterwards.
 * Same pattern as ensureRenditionProfiles() for DAM.
 */
export async function ensureRiskScoreConfig(db: Db): Promise<void> {
  const tenants = await db.all<{ id: number }>("SELECT id FROM tenants");
  for (const t of tenants) {
    for (const code of RISK_FACTOR_CODES) {
      await db.run(
        `INSERT INTO risk_score_config (tenant_id, factor_name, factor_code, weight)
         VALUES (?, ?, ?, ?) ON CONFLICT (tenant_id, factor_code) DO NOTHING`,
        [t.id, DEFAULT_FACTOR_NAMES[code], code, DEFAULT_FACTOR_WEIGHTS[code]],
      );
    }
  }
}

// ---------------------------------------------------------------------------
// The scorer
// ---------------------------------------------------------------------------

interface ScoringDocRow {
  id: number;
  created_by: number;
  brand_id: number | null;
  molecule_id: number | null;
  document_type_id: number | null;
  content_type: string;
  target_country: string | null;
  countries_json: string | null;
}

export async function computeComplianceRiskScore(
  db: Db,
  documentId: number,
  tenantId: number,
): Promise<RiskScoreResult> {
  const tdb = getTenantDb(db, tenantId);
  const doc = await tdb.get<ScoringDocRow>(
    `SELECT id, created_by, brand_id, molecule_id, document_type_id, content_type,
            target_country, countries_json
       FROM documents WHERE id = ?`,
    [documentId],
  );
  if (!doc) throw new Error(`document ${documentId} not found`);

  const weights = await effectiveWeights(tdb);
  const breakdown: RiskBreakdown = {};

  breakdown.claims_density = { ...(await factorClaimsDensity(tdb, doc.id)), weight: weights.claims_density };
  breakdown.content_type = { ...(await factorContentType(tdb, doc)), weight: weights.content_type };
  breakdown.country_tier = { ...factorCountryTier(doc), weight: weights.country_tier };
  breakdown.safety_ratio = { ...(await factorSafetyRatio(tdb, doc.id)), weight: weights.safety_ratio };
  breakdown.historical_rejection = { ...(await factorHistoricalRejection(tdb, doc)), weight: weights.historical_rejection };
  breakdown.product_age = { ...(await factorProductAge(tdb, doc)), weight: weights.product_age };
  breakdown.author_experience = { ...(await factorAuthorExperience(tdb, doc.created_by)), weight: weights.author_experience };
  breakdown.mlr_failures = { ...(await factorMlrFailures(tdb, doc.id)), weight: weights.mlr_failures };

  let weighted = 0;
  let totalWeight = 0;
  for (const code of RISK_FACTOR_CODES) {
    const f = breakdown[code];
    if (!f || f.weight <= 0) continue;
    weighted += f.score * f.weight;
    totalWeight += f.weight;
  }
  const score = totalWeight > 0 ? Math.round(weighted / totalWeight) : 0;
  return { score: Math.max(0, Math.min(100, score)), breakdown };
}

type BareFactor = Omit<RiskFactorResult, "weight">;

// FACTOR 1 — Claims density (+20 bonus when any comparative claim is present).
async function factorClaimsDensity(tdb: TenantDb, documentId: number): Promise<BareFactor> {
  const claims = await tdb.all<{ claim_type: string; claim_text: string }>(
    `SELECT c.claim_type, c.claim_text
       FROM document_claims dc JOIN claims c ON c.id = dc.claim_id
      WHERE dc.document_id = ?`,
    [documentId],
  );
  const n = claims.length;
  let base: number;
  if (n === 0) base = 0;
  else if (n <= 3) base = 20;
  else if (n <= 7) base = 50;
  else base = 80;

  const comparative = claims.filter(isComparativeClaim);
  const bonus = comparative.length > 0 ? 20 : 0;
  const score = Math.min(100, base + bonus);
  const detail =
    n === 0
      ? "No claims linked to this document."
      : `${n} claim${n === 1 ? "" : "s"} linked` +
        (comparative.length > 0
          ? `, ${comparative.length} comparative (+20 — head-to-head claims need the strongest substantiation).`
          : ", none comparative.");
  return { score, detail };
}

// FACTOR 2 — Content-type risk from content_taxonomy.type_code.
async function factorContentType(tdb: TenantDb, doc: ScoringDocRow): Promise<BareFactor> {
  if (doc.content_type === "non_promotional") {
    return { score: NON_PROMOTIONAL_RISK, detail: "Non-promotional material — lowest inherent advertising exposure." };
  }
  if (doc.document_type_id == null) {
    return { score: CONTENT_TYPE_RISK_DEFAULT, detail: "No content type set — scored at the neutral default (50)." };
  }
  const row = await tdb.get<{ type_code: string; type_label: string }>(
    "SELECT type_code, type_label FROM content_taxonomy WHERE id = ?",
    [doc.document_type_id],
  );
  if (!row) {
    return { score: CONTENT_TYPE_RISK_DEFAULT, detail: "Content type not found — scored at the neutral default (50)." };
  }
  const score = CONTENT_TYPE_RISK[row.type_code] ?? CONTENT_TYPE_RISK_DEFAULT;
  return { score, detail: `${row.type_label} (${row.type_code}) — inherent content-type risk ${score}.` };
}

// FACTOR 3 — Strictest target market wins.
function factorCountryTier(doc: ScoringDocRow): BareFactor {
  const countries = documentCountries(doc);
  if (countries.length === 0) {
    return { score: INTERNAL_ONLY_TIER, detail: "No target country assigned — treated as internal-only." };
  }
  let worst = 0;
  let worstCode = countries[0]!;
  for (const c of countries) {
    const tier = COUNTRY_TIER[c] ?? COUNTRY_TIER_DEFAULT;
    if (tier > worst) { worst = tier; worstCode = c; }
  }
  const detail =
    countries.length === 1
      ? `Target market ${worstCode} — regulatory tier ${worst}.`
      : `${countries.length} target markets (${countries.join(", ")}); strictest is ${worstCode} at tier ${worst}.`;
  return { score: worst, detail };
}

// FACTOR 4 — Safety content ratio.
//
// services/fairBalance.ts validates that every efficacy claim's PAIRED safety
// claims are linked; it does not produce a ratio. The closest available proxy
// is the share of safety claims among the document's safety+efficacy claims.
async function factorSafetyRatio(tdb: TenantDb, documentId: number): Promise<BareFactor> {
  const rows = await tdb.all<{ claim_type: string; n: number }>(
    `SELECT c.claim_type, COUNT(*) AS n
       FROM document_claims dc JOIN claims c ON c.id = dc.claim_id
      WHERE dc.document_id = ?
      GROUP BY c.claim_type`,
    [documentId],
  );
  const counts = new Map(rows.map((r) => [r.claim_type, Number(r.n)]));
  const efficacy = counts.get("efficacy") ?? 0;
  const safety = counts.get("safety") ?? 0;
  if (efficacy === 0) {
    return { score: 0, detail: "No efficacy claims — fair balance is not engaged." };
  }
  const ratio = safety / (safety + efficacy);
  let score: number;
  if (ratio >= 0.4) score = 10;
  else if (ratio >= 0.2) score = 50;
  else score = 90;
  return {
    score,
    detail: `${safety} safety claim${safety === 1 ? "" : "s"} against ${efficacy} efficacy claim${efficacy === 1 ? "" : "s"} (ratio ${ratio.toFixed(2)}).`,
  };
}

// FACTOR 5 — Historical rejection rate for the same brand + content type.
//
// "Rejected" = the document picked up at least one send-back. A send-back is
// either transitions.action_type='send_back' or a move to a lower-ordered
// stage. Parallel-review sub-decisions (from_stage_id = to_stage_id AND
// parallel_assignment_id IS NOT NULL) are NOT stage moves and are excluded —
// the same exclusion insights.ts / my-tasks.ts / expiry.ts already apply.
async function factorHistoricalRejection(tdb: TenantDb, doc: ScoringDocRow): Promise<BareFactor> {
  if (doc.brand_id == null || doc.document_type_id == null) {
    return { score: 50, detail: "Brand or content type not set — no comparable history; scored at the neutral default (50)." };
  }
  const population = await tdb.all<{ id: number }>(
    `SELECT d.id FROM documents d
      WHERE d.brand_id = ? AND d.document_type_id = ? AND d.id != ?
        AND EXISTS (SELECT 1 FROM document_transitions t WHERE t.document_id = d.id)`,
    [doc.brand_id, doc.document_type_id, doc.id],
  );
  const total = population.length;
  if (total === 0) {
    return { score: 50, detail: "No prior documents for this brand + content type; scored at the neutral default (50)." };
  }
  const ids = population.map((r) => r.id);
  const placeholders = ids.map(() => "?").join(",");
  const rejected = await tdb.all<{ document_id: number }>(
    `SELECT DISTINCT dt.document_id
       FROM document_transitions dt
       JOIN transitions tr  ON tr.id = dt.transition_id
       JOIN stages sf       ON sf.id = dt.from_stage_id
       JOIN stages st       ON st.id = dt.to_stage_id
      WHERE dt.document_id IN (${placeholders})
        AND dt.parallel_assignment_id IS NULL
        AND (tr.action_type = 'send_back' OR st.order_index < sf.order_index)`,
    ids,
  );
  const pct = (rejected.length / total) * 100;
  let score: number;
  if (pct > 50) score = 80;
  else if (pct >= 30) score = 60;
  else if (pct >= 10) score = 40;
  else score = 20;
  return {
    score,
    detail: `${rejected.length} of ${total} prior documents for this brand + content type were sent back at least once (${pct.toFixed(0)}%).`,
  };
}

// FACTOR 6 — Brand/molecule age.
async function factorProductAge(tdb: TenantDb, doc: ScoringDocRow): Promise<BareFactor> {
  let createdAt: string | null = null;
  let label = "";
  if (doc.brand_id != null) {
    const b = await tdb.get<{ created_at: string; name: string }>(
      "SELECT created_at, name FROM brands WHERE id = ?", [doc.brand_id],
    );
    if (b) { createdAt = b.created_at; label = `Brand "${b.name}"`; }
  }
  if (createdAt == null && doc.molecule_id != null) {
    const m = await tdb.get<{ created_at: string; inn_name: string }>(
      "SELECT created_at, inn_name FROM molecules WHERE id = ?", [doc.molecule_id],
    );
    if (m) { createdAt = m.created_at; label = `Molecule "${m.inn_name}"`; }
  }
  if (createdAt == null) {
    return { score: 50, detail: "No brand or molecule linked — product age unknown; scored at the neutral default (50)." };
  }
  const ageMonths = monthsSince(createdAt);
  if (ageMonths == null) {
    return { score: 50, detail: "Product creation date unreadable; scored at the neutral default (50)." };
  }
  let score: number;
  if (ageMonths < 6) score = 80;
  else if (ageMonths <= 12) score = 50;
  else score = 20;
  return { score, detail: `${label} is ${Math.floor(ageMonths)} month${Math.floor(ageMonths) === 1 ? "" : "s"} old.` };
}

// FACTOR 7 — Author's approved documents in the last 12 months.
async function factorAuthorExperience(tdb: TenantDb, authorId: number): Promise<BareFactor> {
  // "Approved in the last 12 months" = a real (non-parallel) transition this
  // author performed INTO an approval-code-issuing stage. Counting the author's
  // own transitions rather than documents.approved_at keeps the measure about
  // what THIS person has taken over the line, not what they happened to create.
  const row = await tdb.get<{ n: number }>(
    `SELECT COUNT(DISTINCT dt.document_id) AS n
       FROM document_transitions dt
       JOIN stages st ON st.id = dt.to_stage_id
      WHERE dt.performed_by = ?
        AND dt.parallel_assignment_id IS NULL
        AND st.issues_approval_code = 1
        AND CAST(dt.performed_at AS timestamp) >= (now() at time zone 'utc') - interval '12 months'`,
    [authorId],
  );
  const n = Number(row?.n ?? 0);
  let score: number;
  if (n <= 2) score = 70;
  else if (n <= 10) score = 40;
  else score = 15;
  return { score, detail: `Author has taken ${n} document${n === 1 ? "" : "s"} to approval in the last 12 months.` };
}

// FACTOR 8 — Failed MLR checklist items.
async function factorMlrFailures(tdb: TenantDb, documentId: number): Promise<BareFactor> {
  const row = await tdb.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM mlr_check_results WHERE document_id = ? AND status = 'fail'",
    [documentId],
  );
  const n = Number(row?.n ?? 0);
  let score: number;
  if (n === 0) score = 0;
  else if (n <= 3) score = 40;
  else if (n <= 7) score = 70;
  else score = 95;
  return { score, detail: n === 0 ? "No failed MLR checklist items." : `${n} failed MLR checklist item${n === 1 ? "" : "s"}.` };
}

/** Months between a stored timestamp string and now; null when unparseable. */
function monthsSince(stamp: string): number | null {
  const t = Date.parse(stamp.includes("T") ? stamp : `${stamp.replace(" ", "T")}Z`);
  if (!Number.isFinite(t)) return null;
  const ms = Date.now() - t;
  if (ms < 0) return 0;
  return ms / (1000 * 60 * 60 * 24 * 30.4375);
}

// ---------------------------------------------------------------------------
// Persistence + triggers
// ---------------------------------------------------------------------------

export interface StoredRiskScore {
  score: number | null;
  level: RiskLevel | null;
  breakdown: RiskBreakdown;
  computed_at: string | null;
}

/** Compute and persist onto the document. Returns the stored shape. */
export async function recomputeAndStoreRiskScore(
  db: Db,
  documentId: number,
  tenantId: number,
): Promise<StoredRiskScore> {
  const { score, breakdown } = await computeComplianceRiskScore(db, documentId, tenantId);
  const tdb = getTenantDb(db, tenantId);
  const row = await tdb.get<{ compliance_risk_computed_at: string }>(
    `UPDATE documents
        SET compliance_risk_score = ?,
            compliance_risk_breakdown = CAST(? AS jsonb),
            compliance_risk_computed_at = now()
      WHERE id = ? RETURNING compliance_risk_computed_at`,
    [score, JSON.stringify(breakdown), documentId],
  );
  return { score, level: riskLevel(score), breakdown, computed_at: row?.compliance_risk_computed_at ?? null };
}

/**
 * Fire-and-forget recompute, for the trigger call sites (document creation,
 * claims link/unlink, metadata change, fair-balance evaluation, stage moves).
 *
 * Follows the `void writeAudit(...)` discipline used throughout this codebase:
 * a risk score is decoration on top of the primary operation and must never
 * fail or delay it. Callers use `void scheduleRiskRecompute(...)`.
 */
export async function scheduleRiskRecompute(
  db: Db,
  documentId: number,
  tenantId: number,
  reason: string,
): Promise<void> {
  try {
    await recomputeAndStoreRiskScore(db, documentId, tenantId);
  } catch (e) {
    logger.warn(
      { err: (e as Error).message, documentId, tenantId, reason },
      "risk-scorer: background recompute failed",
    );
  }
}

/** Read the stored score without recomputing. */
export async function getStoredRiskScore(
  tdb: TenantDb,
  documentId: number,
): Promise<StoredRiskScore | null> {
  const row = await tdb.get<{
    compliance_risk_score: number | null;
    compliance_risk_breakdown: unknown;
    compliance_risk_computed_at: string | null;
  }>(
    `SELECT compliance_risk_score, compliance_risk_breakdown, compliance_risk_computed_at
       FROM documents WHERE id = ?`,
    [documentId],
  );
  if (!row) return null;
  return {
    score: row.compliance_risk_score,
    level: riskLevel(row.compliance_risk_score),
    breakdown: parseBreakdown(row.compliance_risk_breakdown),
    computed_at: row.compliance_risk_computed_at,
  };
}

export function parseBreakdown(raw: unknown): RiskBreakdown {
  if (raw == null) return {};
  if (typeof raw === "string") {
    try { return JSON.parse(raw) as RiskBreakdown; } catch { return {}; }
  }
  return raw as RiskBreakdown;
}

// ---------------------------------------------------------------------------
// Tenant-wide distribution (GET /api/analytics/risk-distribution)
// ---------------------------------------------------------------------------

export interface RiskDistribution {
  total: number;
  scored: number;
  unscored: number;
  average: number | null;
  buckets: Array<{ level: RiskLevel; count: number; min: number; max: number }>;
  top_risk_documents: Array<{
    id: number;
    document_number: string;
    title: string;
    compliance_risk_score: number;
    level: RiskLevel;
    current_stage: string | null;
  }>;
}

export async function getRiskDistribution(tdb: TenantDb): Promise<RiskDistribution> {
  const totals = await tdb.get<{ total: number; scored: number; avg: number | null }>(
    `SELECT COUNT(*) AS total,
            COUNT(compliance_risk_score) AS scored,
            AVG(compliance_risk_score) AS avg
       FROM documents WHERE is_disabled = 0`,
  );
  const bands: Array<{ level: RiskLevel; min: number; max: number }> = [
    { level: "low", min: 0, max: 25 },
    { level: "medium", min: 26, max: 50 },
    { level: "high", min: 51, max: 75 },
    { level: "critical", min: 76, max: 100 },
  ];
  const buckets: RiskDistribution["buckets"] = [];
  for (const b of bands) {
    const r = await tdb.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM documents
        WHERE is_disabled = 0 AND compliance_risk_score >= ? AND compliance_risk_score <= ?`,
      [b.min, b.max],
    );
    buckets.push({ ...b, count: Number(r?.n ?? 0) });
  }
  const top = await tdb.all<{
    id: number; document_number: string; title: string;
    compliance_risk_score: number; current_stage: string | null;
  }>(
    `SELECT d.id, d.document_number, d.title, d.compliance_risk_score,
            (SELECT s.name FROM stages s WHERE s.id = d.current_stage_id) AS current_stage
       FROM documents d
      WHERE d.is_disabled = 0 AND d.compliance_risk_score IS NOT NULL
      ORDER BY d.compliance_risk_score DESC, d.id DESC
      LIMIT 20`,
  );
  const total = Number(totals?.total ?? 0);
  const scored = Number(totals?.scored ?? 0);
  return {
    total,
    scored,
    unscored: total - scored,
    average: totals?.avg == null ? null : Math.round(Number(totals.avg)),
    buckets,
    top_risk_documents: top.map((d) => ({ ...d, level: riskLevel(d.compliance_risk_score)! })),
  };
}
