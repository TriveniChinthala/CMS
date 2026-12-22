/**
 * Smart Content Reuse — Innovation Feature 5.
 *
 * Two questions:
 *   1. "This new piece — has something close to it already been approved that
 *       could be localised or repurposed instead of authored from scratch?"
 *   2. "Across every brand x content type x market, where do we have NO
 *       approved content at all?"
 *
 * -------------------------------------------------------------------------
 * SCHEMA RECONCILIATION (the spec's pseudocode assumed columns that are not
 * in this schema — each substitution is called out where it happens)
 * -------------------------------------------------------------------------
 *  - There is NO `documents.status` column. "Approved" is determined the way
 *    the rest of this codebase determines it: the document's current stage
 *    carries `issues_approval_code = 1`, it is not superseded, not expired and
 *    not disabled. isApprovedPredicate() below is the single SQL form of that,
 *    and it matches the predicate isDocumentLocked()/expiry.ts already use.
 *
 *  - There is NO `documents.indication` and no `documents.target_audience`.
 *    The real dimensions available are brand_id, molecule_id, therapy_area_id,
 *    document_type_id (-> content_taxonomy), and target_country /
 *    countries_json. The matching rules below are expressed in those terms.
 *    Indications exist only as a separate `indications` table keyed on
 *    molecule_id, so molecule identity is the closest available proxy for
 *    "same indication" and is already one of the scored relationships.
 *
 *  - Country codes mix alpha-2 and alpha-3 across this product's data, so all
 *    comparisons go through normalizeCountry().
 */

import type { Db } from "../../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../../db/pg/tenantDb.js";
import { logger } from "../../lib/logger.js";
import { normalizeCountry, documentCountries } from "./risk-scorer.js";

// ---------------------------------------------------------------------------
// Relationship scores (the spec's weights, kept in one table)
// ---------------------------------------------------------------------------

export const REUSE_SCORES = {
  /** Same brand + content type, different market — a straight localisation. */
  localization: 0.95,
  /** Same brand + market, different content type — repurposing. */
  repurposing: 0.8,
  /** Same molecule + content type + market (a sibling brand). */
  molecule_reuse: 0.7,
  /** 3 or more claims in common. */
  claim_reuse: 0.65,
  /** Same therapy area + content type + market. */
  therapy_reuse: 0.5,
} as const;

export type ReuseType = keyof typeof REUSE_SCORES;

export const REUSE_LABELS: Record<ReuseType, string> = {
  localization: "Localization candidate",
  repurposing: "Repurposing candidate",
  molecule_reuse: "Same molecule, same format and market",
  claim_reuse: "Shares claims with this document",
  therapy_reuse: "Same therapy area, same format and market",
};

/** How many suggestions are stored per document. */
const MAX_SUGGESTIONS = 10;
/** Shared-claim count at which claim_reuse fires. */
const CLAIM_OVERLAP_THRESHOLD = 3;

// ---------------------------------------------------------------------------
// "Approved" — the real predicate, not a `status` column
// ---------------------------------------------------------------------------

/**
 * SQL fragment identifying an approved, currently-valid document.
 *
 * `d` is the alias the caller must use. This is the same notion of "approved"
 * that isDocumentLocked() and expiry.ts use — current stage issues the
 * approval code — plus the three conditions that make an approved document
 * unusable as a reuse base: superseded by a newer version, expired, or
 * administratively disabled.
 */
export function isApprovedPredicate(alias = "d"): string {
  return `(
    EXISTS (SELECT 1 FROM stages s WHERE s.id = ${alias}.current_stage_id AND s.issues_approval_code = 1)
    AND ${alias}.superseded_at IS NULL
    AND ${alias}.is_expired = 0
    AND ${alias}.is_disabled = 0
  )`;
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

interface ReuseDocRow {
  id: number;
  document_number: string;
  title: string;
  brand_id: number | null;
  molecule_id: number | null;
  therapy_area_id: number | null;
  document_type_id: number | null;
  target_country: string | null;
  countries_json: string | null;
  approved_at: string | null;
}

const REUSE_DOC_COLUMNS = `
  d.id, d.document_number, d.title, d.brand_id, d.molecule_id, d.therapy_area_id,
  d.document_type_id, d.target_country, d.countries_json, d.approved_at`;

export interface MatchFactor {
  factor: ReuseType;
  score: number;
  detail: string;
}

export interface ReuseSuggestion {
  suggested_document_id: number;
  document_number: string;
  title: string;
  relevance_score: number;
  primary_factor: ReuseType;
  match_factors: MatchFactor[];
  status: "suggested" | "accepted" | "dismissed";
  brand_name: string | null;
  content_type_label: string | null;
  countries: string[];
  approved_at: string | null;
}

// ---------------------------------------------------------------------------
// findReusableContent
// ---------------------------------------------------------------------------

export async function findReusableContent(
  db: Db,
  documentId: number,
  tenantId: number,
): Promise<ReuseSuggestion[]> {
  const tdb = getTenantDb(db, tenantId);
  const subject = await tdb.get<ReuseDocRow>(
    `SELECT ${REUSE_DOC_COLUMNS} FROM documents d WHERE d.id = ?`, [documentId],
  );
  if (!subject) throw new Error(`document ${documentId} not found`);

  const candidates = await tdb.all<ReuseDocRow>(
    `SELECT ${REUSE_DOC_COLUMNS} FROM documents d
      WHERE d.id != ? AND ${isApprovedPredicate("d")}`,
    [documentId],
  );
  if (candidates.length === 0) return [];

  const subjectCountries = new Set(documentCountries(subject));
  const subjectClaims = await claimIdsFor(tdb, documentId);

  const scored: Array<{ doc: ReuseDocRow; factors: MatchFactor[] }> = [];
  for (const cand of candidates) {
    const factors = await scorePair(tdb, subject, subjectCountries, subjectClaims, cand);
    if (factors.length > 0) scored.push({ doc: cand, factors });
  }

  // Relevance is the STRONGEST relationship, not the sum: a document that is
  // both a localisation candidate and shares claims is not "1.6 relevant".
  // Summing would also let three weak signals outrank one strong one.
  scored.sort((a, b) => bestScore(b.factors) - bestScore(a.factors) || b.doc.id - a.doc.id);
  const top = scored.slice(0, MAX_SUGGESTIONS);

  const labels = await labelsFor(tdb, top.map((t) => t.doc));

  await persistSuggestions(tdb, documentId, top);

  // Read back so accepted/dismissed states set previously are reflected.
  const stored = await tdb.all<{ suggested_document_id: number; status: ReuseSuggestion["status"] }>(
    "SELECT suggested_document_id, status FROM content_reuse_suggestions WHERE document_id = ?",
    [documentId],
  );
  const statusById = new Map(stored.map((s) => [s.suggested_document_id, s.status]));

  return top.map(({ doc, factors }) => ({
    suggested_document_id: doc.id,
    document_number: doc.document_number,
    title: doc.title,
    relevance_score: bestScore(factors),
    primary_factor: factors.reduce((a, b) => (b.score > a.score ? b : a)).factor,
    match_factors: factors,
    status: statusById.get(doc.id) ?? "suggested",
    brand_name: labels.brands.get(doc.brand_id ?? -1) ?? null,
    content_type_label: labels.contentTypes.get(doc.document_type_id ?? -1) ?? null,
    countries: documentCountries(doc),
    approved_at: doc.approved_at,
  }));
}

function bestScore(factors: MatchFactor[]): number {
  return factors.reduce((m, f) => Math.max(m, f.score), 0);
}

async function scorePair(
  tdb: TenantDb,
  subject: ReuseDocRow,
  subjectCountries: Set<string>,
  subjectClaims: Set<number>,
  cand: ReuseDocRow,
): Promise<MatchFactor[]> {
  const factors: MatchFactor[] = [];
  const candCountries = new Set(documentCountries(cand));
  const sharesCountry = [...subjectCountries].some((c) => candCountries.has(c));
  const sameBrand = subject.brand_id != null && subject.brand_id === cand.brand_id;
  const sameType = subject.document_type_id != null && subject.document_type_id === cand.document_type_id;
  const sameMolecule = subject.molecule_id != null && subject.molecule_id === cand.molecule_id;
  const sameTherapy = subject.therapy_area_id != null && subject.therapy_area_id === cand.therapy_area_id;

  // Same brand + content type + a DIFFERENT market -> localisation.
  if (sameBrand && sameType && !sharesCountry && candCountries.size > 0) {
    factors.push({
      factor: "localization",
      score: REUSE_SCORES.localization,
      detail: `Same brand and format, already approved for ${[...candCountries].join(", ")} — localise rather than re-author.`,
    });
  }
  // Same brand + same market, different format -> repurposing.
  if (sameBrand && !sameType && sharesCountry) {
    factors.push({
      factor: "repurposing",
      score: REUSE_SCORES.repurposing,
      detail: "Same brand and market in a different format — the approved claims and safety copy carry over.",
    });
  }
  // Same molecule + same format + same market (typically a sibling brand).
  if (!sameBrand && sameMolecule && sameType && sharesCountry) {
    factors.push({
      factor: "molecule_reuse",
      score: REUSE_SCORES.molecule_reuse,
      detail: "Same molecule, same format and market — substantiation and safety content should largely match.",
    });
  }
  // Same therapy area + same format + same market.
  if (!sameBrand && !sameMolecule && sameTherapy && sameType && sharesCountry) {
    factors.push({
      factor: "therapy_reuse",
      score: REUSE_SCORES.therapy_reuse,
      detail: "Same therapy area, format and market — useful as a structural template.",
    });
  }
  // Three or more claims in common.
  if (subjectClaims.size >= CLAIM_OVERLAP_THRESHOLD) {
    const candClaims = await claimIdsFor(tdb, cand.id);
    const shared = [...subjectClaims].filter((c) => candClaims.has(c));
    if (shared.length >= CLAIM_OVERLAP_THRESHOLD) {
      factors.push({
        factor: "claim_reuse",
        score: REUSE_SCORES.claim_reuse,
        detail: `${shared.length} claims in common — the substantiation work is already done.`,
      });
    }
  }
  return factors;
}

async function claimIdsFor(tdb: TenantDb, documentId: number): Promise<Set<number>> {
  const rows = await tdb.all<{ claim_id: number }>(
    "SELECT claim_id FROM document_claims WHERE document_id = ?", [documentId],
  );
  return new Set(rows.map((r) => r.claim_id));
}

async function labelsFor(
  tdb: TenantDb,
  docs: ReuseDocRow[],
): Promise<{ brands: Map<number, string>; contentTypes: Map<number, string> }> {
  const brands = new Map<number, string>();
  const contentTypes = new Map<number, string>();
  const brandIds = [...new Set(docs.map((d) => d.brand_id).filter((x): x is number => x != null))];
  const typeIds = [...new Set(docs.map((d) => d.document_type_id).filter((x): x is number => x != null))];
  if (brandIds.length > 0) {
    const ph = brandIds.map(() => "?").join(",");
    for (const r of await tdb.all<{ id: number; name: string }>(
      `SELECT id, name FROM brands WHERE id IN (${ph})`, brandIds,
    )) brands.set(r.id, r.name);
  }
  if (typeIds.length > 0) {
    const ph = typeIds.map(() => "?").join(",");
    for (const r of await tdb.all<{ id: number; type_label: string }>(
      `SELECT id, type_label FROM content_taxonomy WHERE id IN (${ph})`, typeIds,
    )) contentTypes.set(r.id, r.type_label);
  }
  return { brands, contentTypes };
}

/**
 * Store the top matches. Suggestions a human has already ACTED on (accepted or
 * dismissed) keep their status — re-suggesting something the author explicitly
 * dismissed every time the document is edited would make the feature an
 * irritation rather than a help.
 */
async function persistSuggestions(
  tdb: TenantDb,
  documentId: number,
  top: Array<{ doc: ReuseDocRow; factors: MatchFactor[] }>,
): Promise<void> {
  const keep = new Set(top.map((t) => t.doc.id));

  // Drop stale `suggested` rows that no longer match; never touch decided ones.
  const existing = await tdb.all<{ id: number; suggested_document_id: number; status: string }>(
    "SELECT id, suggested_document_id, status FROM content_reuse_suggestions WHERE document_id = ?",
    [documentId],
  );
  for (const row of existing) {
    if (row.status === "suggested" && !keep.has(row.suggested_document_id)) {
      await tdb.run("DELETE FROM content_reuse_suggestions WHERE id = ?", [row.id]);
    }
  }

  for (const { doc, factors } of top) {
    // lowercase excluded.* deliberately — tenantDb re-emits SQL from an AST
    // with identifiers quoted, and a quoted "EXCLUDED" is a case-sensitive
    // name Postgres cannot resolve. Same convention as services/mfa.ts.
    await tdb.run(
      `INSERT INTO content_reuse_suggestions
         (document_id, suggested_document_id, relevance_score, match_factors)
       VALUES (?, ?, ?, CAST(? AS jsonb))
       ON CONFLICT (document_id, suggested_document_id) DO UPDATE SET
         relevance_score = excluded.relevance_score,
         match_factors = excluded.match_factors`,
      [documentId, doc.id, bestScore(factors), JSON.stringify(factors)],
    );
  }
}

/** Stored suggestions for a document, newest scoring first. */
export async function getStoredSuggestions(
  tdb: TenantDb,
  documentId: number,
  includeDismissed = false,
): Promise<ReuseSuggestion[]> {
  const statusFilter = includeDismissed ? "" : "AND s.status != 'dismissed'";
  const rows = await tdb.all<{
    suggested_document_id: number; relevance_score: number; match_factors: unknown;
    status: ReuseSuggestion["status"]; document_number: string; title: string;
    brand_name: string | null; content_type_label: string | null;
    target_country: string | null; countries_json: string | null; approved_at: string | null;
  }>(
    `SELECT s.suggested_document_id, s.relevance_score, s.match_factors, s.status,
            d.document_number, d.title, d.target_country, d.countries_json, d.approved_at,
            (SELECT b.name FROM brands b WHERE b.id = d.brand_id) AS brand_name,
            (SELECT ct.type_label FROM content_taxonomy ct WHERE ct.id = d.document_type_id) AS content_type_label
       FROM content_reuse_suggestions s
       JOIN documents d ON d.id = s.suggested_document_id
      WHERE s.document_id = ? ${statusFilter}
      ORDER BY s.relevance_score DESC, s.suggested_document_id DESC`,
    [documentId],
  );
  return rows.map((r) => {
    const factors = parseFactors(r.match_factors);
    return {
      suggested_document_id: r.suggested_document_id,
      document_number: r.document_number,
      title: r.title,
      relevance_score: Number(r.relevance_score),
      primary_factor: factors.length > 0
        ? factors.reduce((a, b) => (b.score > a.score ? b : a)).factor
        : "repurposing",
      match_factors: factors,
      status: r.status,
      brand_name: r.brand_name,
      content_type_label: r.content_type_label,
      countries: documentCountries(r),
      approved_at: r.approved_at,
    };
  });
}

function parseFactors(raw: unknown): MatchFactor[] {
  if (raw == null) return [];
  if (typeof raw === "string") {
    try { const p = JSON.parse(raw); return Array.isArray(p) ? p : []; } catch { return []; }
  }
  return Array.isArray(raw) ? (raw as MatchFactor[]) : [];
}

// ---------------------------------------------------------------------------
// Accept / dismiss
// ---------------------------------------------------------------------------

export class ReuseSuggestionError extends Error {}

export interface AcceptResult {
  document_id: number;
  source_document_id: number;
  reuse_type: ReuseType;
  claims_copied: number;
}

/**
 * Record that the author is basing this document on the suggested one.
 *
 * Writes the durable content_reuse_metrics row and optionally copies the
 * source's approved claims across. Claims are copied rather than referenced:
 * document_claims is a link table with its own added_by/added_at audit, and a
 * derived document has to own its own claim set so it can diverge.
 */
export async function acceptSuggestion(
  db: Db,
  tenantId: number,
  documentId: number,
  suggestedDocumentId: number,
  userId: number,
  opts: { copyClaims?: boolean } = {},
): Promise<AcceptResult> {
  const tdb = getTenantDb(db, tenantId);
  const suggestion = await tdb.get<{ id: number; match_factors: unknown; relevance_score: number }>(
    "SELECT id, match_factors, relevance_score FROM content_reuse_suggestions WHERE document_id = ? AND suggested_document_id = ?",
    [documentId, suggestedDocumentId],
  );
  if (!suggestion) throw new ReuseSuggestionError("suggestion_not_found");

  const factors = parseFactors(suggestion.match_factors);
  const reuseType: ReuseType = factors.length > 0
    ? factors.reduce((a, b) => (b.score > a.score ? b : a)).factor
    : "repurposing";

  await tdb.run(
    `UPDATE content_reuse_suggestions
        SET status = 'accepted', accepted_at = now(), dismissed_at = NULL
      WHERE id = ?`,
    [suggestion.id],
  );

  await tdb.run(
    `INSERT INTO content_reuse_metrics (source_document_id, derived_document_id, reuse_type)
     VALUES (?, ?, ?)
     ON CONFLICT (source_document_id, derived_document_id) DO UPDATE SET
       reuse_type = excluded.reuse_type`,
    [suggestedDocumentId, documentId, reuseType],
  );

  let claimsCopied = 0;
  if (opts.copyClaims) {
    const sourceClaims = await tdb.all<{ claim_id: number }>(
      `SELECT dc.claim_id FROM document_claims dc
         JOIN claims c ON c.id = dc.claim_id
        WHERE dc.document_id = ? AND c.approval_status = 'approved'`,
      [suggestedDocumentId],
    );
    const already = await claimIdsFor(tdb, documentId);
    for (const { claim_id } of sourceClaims) {
      if (already.has(claim_id)) continue;
      await tdb.run(
        "INSERT INTO document_claims (document_id, claim_id, added_by) VALUES (?, ?, ?)",
        [documentId, claim_id, userId],
      );
      claimsCopied += 1;
    }
  }

  return {
    document_id: documentId,
    source_document_id: suggestedDocumentId,
    reuse_type: reuseType,
    claims_copied: claimsCopied,
  };
}

export async function dismissSuggestion(
  tdb: TenantDb,
  documentId: number,
  suggestedDocumentId: number,
): Promise<void> {
  const result = await tdb.run(
    `UPDATE content_reuse_suggestions
        SET status = 'dismissed', dismissed_at = now(), accepted_at = NULL
      WHERE document_id = ? AND suggested_document_id = ?`,
    [documentId, suggestedDocumentId],
  );
  if ((result.changes ?? 0) === 0) throw new ReuseSuggestionError("suggestion_not_found");
}

/** Fire-and-forget regeneration, called from document-hooks. */
export async function refreshSuggestionsSafely(
  db: Db,
  documentId: number,
  tenantId: number,
): Promise<void> {
  try {
    await findReusableContent(db, documentId, tenantId);
  } catch (e) {
    logger.warn(
      { err: (e as Error).message, documentId, tenantId },
      "content-reuse: background suggestion refresh failed",
    );
  }
}

// ---------------------------------------------------------------------------
// Content gaps / coverage map
// ---------------------------------------------------------------------------

export type GapType = "no_content" | "expired_only" | "draft_only" | "covered";

export interface CoverageCell {
  country_code: string;
  gap_type: GapType;
  document_id: number | null;
  nearest_match: { document_id: number; document_number: string; title: string; country_code: string } | null;
}

export interface CoverageRow {
  brand_id: number;
  brand_name: string;
  document_type_id: number;
  content_type_label: string;
  cells: CoverageCell[];
}

export interface ContentGapReport {
  countries: string[];
  matrix: CoverageRow[];
  summary: {
    total_cells: number;
    covered: number;
    no_content: number;
    expired_only: number;
    draft_only: number;
    coverage_pct: number;
  };
}

/**
 * Cross-reference every brand x content type x market combination the tenant
 * actually works in against its approved content.
 *
 * The row axis is deliberately derived from combinations that ALREADY EXIST in
 * some form (any document, at any stage), not from the full Cartesian product
 * of brands x content types. A tenant with 20 brands and 33 content types has
 * 660 rows of which it genuinely cares about a couple of dozen; showing all
 * 660 as "gaps" would be technically true and completely useless.
 */
export async function findContentGaps(
  tdb: TenantDb,
  countryCodes?: string[],
): Promise<ContentGapReport> {
  const countries = countryCodes && countryCodes.length > 0
    ? [...new Set(countryCodes.map((c) => normalizeCountry(c)).filter(Boolean) as string[])]
    : await tenantCountries(tdb);

  const combos = await tdb.all<{
    brand_id: number; brand_name: string; document_type_id: number; content_type_label: string;
  }>(
    `SELECT DISTINCT d.brand_id, b.name AS brand_name,
            d.document_type_id, ct.type_label AS content_type_label
       FROM documents d
       JOIN brands b ON b.id = d.brand_id
       JOIN content_taxonomy ct ON ct.id = d.document_type_id
      WHERE d.brand_id IS NOT NULL AND d.document_type_id IS NOT NULL AND d.is_disabled = 0
      ORDER BY b.name, ct.type_label`,
  );
  if (combos.length === 0 || countries.length === 0) {
    return {
      countries, matrix: [],
      summary: { total_cells: 0, covered: 0, no_content: 0, expired_only: 0, draft_only: 0, coverage_pct: 100 },
    };
  }

  // One pass over every document in the relevant combinations, bucketed in JS
  // — country matching needs normalizeCountry() and cannot be a SQL join.
  const docs = await tdb.all<ReuseDocRow & { is_expired: number; is_approved: boolean }>(
    `SELECT ${REUSE_DOC_COLUMNS}, d.is_expired,
            ${isApprovedPredicate("d")} AS is_approved
       FROM documents d
      WHERE d.brand_id IS NOT NULL AND d.document_type_id IS NOT NULL AND d.is_disabled = 0`,
  );

  type Bucket = { approved: ReuseDocRow | null; expired: ReuseDocRow | null; draft: ReuseDocRow | null };
  const key = (b: number, t: number, c: string) => `${b}|${t}|${c}`;
  const buckets = new Map<string, Bucket>();
  // Every approved document per (brand, type), regardless of country — the
  // source of "nearest match" for a gap cell.
  const approvedByCombo = new Map<string, ReuseDocRow[]>();

  for (const d of docs) {
    const isApproved = Boolean(d.is_approved);
    const isExpired = d.is_expired === 1;
    for (const c of documentCountries(d)) {
      const k = key(d.brand_id!, d.document_type_id!, c);
      let bucket = buckets.get(k);
      if (!bucket) { bucket = { approved: null, expired: null, draft: null }; buckets.set(k, bucket); }
      if (isApproved) bucket.approved ??= d;
      else if (isExpired) bucket.expired ??= d;
      else bucket.draft ??= d;
    }
    if (isApproved) {
      const ck = `${d.brand_id}|${d.document_type_id}`;
      const list = approvedByCombo.get(ck);
      if (list) list.push(d); else approvedByCombo.set(ck, [d]);
    }
  }

  const matrix: CoverageRow[] = combos.map((combo) => ({
    brand_id: combo.brand_id,
    brand_name: combo.brand_name,
    document_type_id: combo.document_type_id,
    content_type_label: combo.content_type_label,
    cells: countries.map((country): CoverageCell => {
      const bucket = buckets.get(key(combo.brand_id, combo.document_type_id, country));
      if (bucket?.approved) {
        return { country_code: country, gap_type: "covered", document_id: bucket.approved.id, nearest_match: null };
      }
      const gapType: GapType = bucket?.expired ? "expired_only" : bucket?.draft ? "draft_only" : "no_content";
      const existing = bucket?.expired ?? bucket?.draft ?? null;
      // Nearest match = the same brand + format approved in ANY other market,
      // which is exactly the document a "create from nearest version" action
      // would prefill from.
      const nearest = (approvedByCombo.get(`${combo.brand_id}|${combo.document_type_id}`) ?? [])[0] ?? null;
      return {
        country_code: country,
        gap_type: gapType,
        document_id: existing?.id ?? null,
        nearest_match: nearest
          ? {
              document_id: nearest.id,
              document_number: nearest.document_number,
              title: nearest.title,
              country_code: documentCountries(nearest)[0] ?? "—",
            }
          : null,
      };
    }),
  }));

  const allCells = matrix.flatMap((r) => r.cells);
  const count = (t: GapType) => allCells.filter((c) => c.gap_type === t).length;
  const covered = count("covered");
  return {
    countries,
    matrix,
    summary: {
      total_cells: allCells.length,
      covered,
      no_content: count("no_content"),
      expired_only: count("expired_only"),
      draft_only: count("draft_only"),
      coverage_pct: allCells.length === 0 ? 100 : Math.round((covered / allCells.length) * 100),
    },
  };
}

async function tenantCountries(tdb: TenantDb): Promise<string[]> {
  const rows = await tdb.all<{ country_code: string }>(
    "SELECT country_code FROM countries_in_scope ORDER BY is_home DESC, country_code",
  );
  const out = rows.map((r) => normalizeCountry(r.country_code)).filter(Boolean) as string[];
  if (out.length > 0) return [...new Set(out)];
  // No configured scope — fall back to whatever the documents themselves name.
  const docs = await tdb.all<{ target_country: string | null; countries_json: string | null }>(
    "SELECT target_country, countries_json FROM documents WHERE is_disabled = 0",
  );
  const set = new Set<string>();
  for (const d of docs) for (const c of documentCountries(d)) set.add(c);
  return [...set].sort();
}

// ---------------------------------------------------------------------------
// Reuse rate
// ---------------------------------------------------------------------------

export interface ReuseRateReport {
  documents_created: number;
  documents_reused: number;
  reuse_rate_pct: number;
  by_type: Array<{ reuse_type: ReuseType; count: number }>;
  suggestions: { total: number; accepted: number; dismissed: number; outstanding: number; acceptance_rate_pct: number };
  recent: Array<{
    derived_document_id: number; derived_document_number: string; derived_title: string;
    source_document_id: number; source_document_number: string;
    reuse_type: ReuseType; created_at: string;
  }>;
}

export async function getReuseRate(tdb: TenantDb, sinceDays = 365): Promise<ReuseRateReport> {
  const created = await tdb.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM documents
      WHERE is_disabled = 0
        AND CAST(created_at AS timestamp) >= (now() at time zone 'utc') - CAST(? AS interval)`,
    [`${sinceDays} days`],
  );
  const reused = await tdb.get<{ n: number }>(
    `SELECT COUNT(DISTINCT derived_document_id) AS n FROM content_reuse_metrics
      WHERE created_at >= now() - CAST(? AS interval)`,
    [`${sinceDays} days`],
  );
  const byType = await tdb.all<{ reuse_type: ReuseType; n: number }>(
    `SELECT reuse_type, COUNT(*) AS n FROM content_reuse_metrics
      WHERE created_at >= now() - CAST(? AS interval)
      GROUP BY reuse_type ORDER BY n DESC`,
    [`${sinceDays} days`],
  );
  const suggestionCounts = await tdb.get<{ total: number; accepted: number; dismissed: number }>(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN status = 'accepted' THEN 1 ELSE 0 END) AS accepted,
            SUM(CASE WHEN status = 'dismissed' THEN 1 ELSE 0 END) AS dismissed
       FROM content_reuse_suggestions`,
  );
  const recent = await tdb.all<{
    derived_document_id: number; derived_document_number: string; derived_title: string;
    source_document_id: number; source_document_number: string;
    reuse_type: ReuseType; created_at: string;
  }>(
    `SELECT m.derived_document_id, dd.document_number AS derived_document_number, dd.title AS derived_title,
            m.source_document_id, sd.document_number AS source_document_number,
            m.reuse_type, m.created_at
       FROM content_reuse_metrics m
       JOIN documents dd ON dd.id = m.derived_document_id
       JOIN documents sd ON sd.id = m.source_document_id
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT 20`,
  );

  const createdN = Number(created?.n ?? 0);
  const reusedN = Number(reused?.n ?? 0);
  const total = Number(suggestionCounts?.total ?? 0);
  const accepted = Number(suggestionCounts?.accepted ?? 0);
  const dismissed = Number(suggestionCounts?.dismissed ?? 0);
  return {
    documents_created: createdN,
    documents_reused: reusedN,
    reuse_rate_pct: createdN === 0 ? 0 : Math.round((reusedN / createdN) * 100),
    by_type: byType.map((r) => ({ reuse_type: r.reuse_type, count: Number(r.n) })),
    suggestions: {
      total, accepted, dismissed,
      outstanding: total - accepted - dismissed,
      acceptance_rate_pct: total === 0 ? 0 : Math.round((accepted / total) * 100),
    },
    recent,
  };
}
