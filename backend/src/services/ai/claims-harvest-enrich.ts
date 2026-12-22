// ---------------------------------------------------------------------------
// Harvest extension — enrichment of proposed claims with PI-section links,
// safety pairings and a source page.
//
// Why this is deterministic and NOT another model call.
//
// claims-harvest.ts proposes the claim TEXT with a model, because there is
// nothing to match against. Everything in this file is the opposite situation:
// the candidates already exist (the brand's PI sections, the approved safety
// claims, the document's own pages), so the job is ranking a closed list. A
// ranked closed list can be explained to an MLR reviewer ("7 of the claim's 9
// key terms appear in this section"); "the model liked this section" cannot.
// That is the same reasoning services/claimScan.ts records for refusing
// semantic matching, applied here.
//
// Every suggestion is advisory. Nothing here writes: the reviewer sees the
// suggestion, can change it, and only then does the bulk create call write the
// links through the same validators the manual Claims Library form uses.
// ---------------------------------------------------------------------------

import type { TenantDb } from "../../db/pg/tenantDb.js";
import type { TextSegment } from "./document-content.js";

export interface PiSectionOption {
  pi_section_id: number;
  pi_document_id: number;
  section_name: string;
  section_code: string | null;
  pi_version: string;
  /** True when the section has body text we could match against. */
  has_content: boolean;
}

export interface PiSuggestion {
  pi_section_id: number;
  section_name: string;
  score: number;
  /** Plain-language reason shown to the reviewer. */
  reason: string;
}

export interface PairingSuggestion {
  claim_id: number;
  claim_text: string;
  reason: string;
}

export interface SourceLocation {
  page: number | null;
  asset_id: number | null;
  location: string | null;
}

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

const STOPWORDS = new Set([
  "the", "and", "for", "with", "was", "were", "are", "that", "this", "than", "from", "has", "have",
  "had", "its", "not", "but", "can", "may", "all", "any", "per", "who", "which", "when", "into",
  "over", "also", "such", "been", "being", "within", "between", "versus", "vs", "using", "used",
]);

/** Lower-cased content tokens: words of 3+ letters and any number. */
export function contentTokens(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.toLowerCase().split(/[^\p{L}\p{N}.]+/u)) {
    const t = raw.replace(/^\.+|\.+$/g, "");
    if (!t) continue;
    if (/^\d/.test(t)) { out.push(t); continue; }
    if (t.length >= 3 && !STOPWORDS.has(t)) out.push(t);
  }
  return out;
}

export function normalizeForLocate(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** Letters and digits only, no spaces. PDF text extraction routinely glues or
 *  splits words ("type2diabetes", "fi xture"), which defeats a spaced
 *  comparison; with the spaces gone, the same sentence still matches. */
function compactForLocate(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

// ---------------------------------------------------------------------------
// PI sections
// ---------------------------------------------------------------------------

export interface PiSectionRow extends PiSectionOption {
  content: string | null;
}

/**
 * The PI sections a claim from this document could legitimately be linked to:
 * those of the document's own brand, from the brand's ACTIVE PI documents. A
 * document with no brand gets none — the manual form applies the same
 * brand-must-match rule, so offering other brands' sections would only produce
 * links the create step then refuses.
 */
export async function loadPiSections(tdb: TenantDb, brandId: number | null): Promise<PiSectionRow[]> {
  if (brandId == null) return [];
  const rows = await tdb.all<{
    id: number; pi_document_id: number; section_name: string; section_code: string | null;
    content: string | null; version: string;
  }>(
    `SELECT ps.id, ps.pi_document_id, ps.section_name, ps.section_code, ps.content, pd.version
       FROM pi_sections ps
       JOIN pi_documents pd ON pd.id = ps.pi_document_id
      WHERE pd.brand_id = ? AND pd.status = 'active'
      ORDER BY pd.id DESC, ps.ordinal, ps.id
      LIMIT 300`,
    [brandId],
  );
  return rows.map((r) => ({
    pi_section_id: r.id,
    pi_document_id: r.pi_document_id,
    section_name: r.section_name,
    section_code: r.section_code,
    pi_version: r.version,
    has_content: !!r.content && r.content.trim().length > 0,
    content: r.content,
  }));
}

// Section-name priors. Used only as a weak tiebreaker, and as the sole signal
// when a section has no body text — in which case the reason says so plainly.
const SAFETY_NAME = /adverse|warning|contraindic|precaution|safety|overdos|side effect/i;
const EFFICACY_NAME = /clinical (stud|trial)|efficacy|indication|pharmacodynam/i;

const MIN_CONTENT_SCORE = 0.4;
const NAME_ONLY_SCORE = 0.2;
const MAX_PI_SUGGESTIONS = 3;

export function suggestPiSections(
  claimText: string,
  claimType: string,
  sections: PiSectionRow[],
): PiSuggestion[] {
  const claimTokens = [...new Set(contentTokens(claimText))];
  if (claimTokens.length === 0 || sections.length === 0) return [];

  const scored: PiSuggestion[] = [];
  for (const s of sections) {
    const nameHit =
      (claimType === "safety" && SAFETY_NAME.test(s.section_name)) ||
      (claimType === "efficacy" && EFFICACY_NAME.test(s.section_name));

    if (s.has_content) {
      const sectionTokens = new Set(contentTokens(`${s.section_name} ${s.content ?? ""}`));
      const hit = claimTokens.filter((t) => sectionTokens.has(t)).length;
      const base = hit / claimTokens.length;
      if (base >= MIN_CONTENT_SCORE) {
        const score = Math.min(1, base + (nameHit ? 0.1 : 0));
        scored.push({
          pi_section_id: s.pi_section_id,
          section_name: s.section_name,
          score: Math.round(score * 100) / 100,
          reason: `${hit} of ${claimTokens.length} key terms appear in this section`,
        });
        continue;
      }
    }
    if (!s.has_content && nameHit) {
      scored.push({
        pi_section_id: s.pi_section_id,
        section_name: s.section_name,
        score: NAME_ONLY_SCORE,
        reason: "Section name fits this claim type; the section has no text to compare, so check it",
      });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.pi_section_id - b.pi_section_id);
  return scored.slice(0, MAX_PI_SUGGESTIONS);
}

// ---------------------------------------------------------------------------
// Safety pairing
// ---------------------------------------------------------------------------

const MAX_PAIRING_SUGGESTIONS = 5;

/**
 * Approved safety claims an efficacy claim from this document could be paired
 * with. Mirrors validatePairedClaims: approved, opposite type, brand-compatible
 * (null-tolerant), so a suggestion is never one the create step will refuse.
 * Ranked by how often the claim is already used as a pair — the safety
 * statement a brand relies on most is the likeliest right answer.
 */
export async function suggestSafetyPairings(
  tdb: TenantDb,
  brandId: number | null,
): Promise<PairingSuggestion[]> {
  const where = brandId != null ? "AND (c.brand_id IS NULL OR c.brand_id = ?)" : "";
  const params: unknown[] = brandId != null ? [brandId] : [];
  const rows = await tdb.all<{ id: number; claim_text: string; pair_count: number }>(
    `SELECT c.id, c.claim_text,
            (SELECT COUNT(*) FROM claim_pairings cp WHERE cp.safety_claim_id = c.id) AS pair_count
       FROM claims c
      WHERE c.claim_type = 'safety' AND c.approval_status = 'approved' ${where}
      ORDER BY pair_count DESC, c.id DESC
      LIMIT ${MAX_PAIRING_SUGGESTIONS}`,
    params,
  );
  return rows.map((r) => {
    const n = Number(r.pair_count);
    return {
      claim_id: r.id,
      claim_text: r.claim_text,
      reason: n > 0
        ? `Approved safety claim, already paired with ${n} other claim${n === 1 ? "" : "s"}`
        : "Approved safety claim for this product",
    };
  });
}

// ---------------------------------------------------------------------------
// Source page
// ---------------------------------------------------------------------------

/**
 * Where in the document a proposed claim came from, worked out from the text
 * itself rather than taken from the model. The model is only ever asked to
 * quote; a page number it states would be unverifiable, whereas a page whose
 * extracted text actually contains the quote is a fact.
 */
export function locateSource(
  claimText: string,
  excerpt: string | null,
  segments: Pick<TextSegment, "source" | "text" | "assetId" | "page" | "location">[],
): SourceLocation {
  const assetSegs = segments.filter((s) => s.source === "asset");
  const needles = [normalizeForLocate(claimText), excerpt ? normalizeForLocate(excerpt) : ""].filter((n) => n.length >= 12);
  for (const needle of needles) {
    for (const s of assetSegs) {
      if (normalizeForLocate(s.text).includes(needle)) {
        return { page: s.page ?? null, asset_id: s.assetId ?? null, location: s.location };
      }
    }
  }
  // Spacing-insensitive pass, for extracted text with glued or split words.
  // The needle must be long enough that a coincidental hit is not plausible.
  const compactNeedles = [compactForLocate(claimText), excerpt ? compactForLocate(excerpt) : ""].filter((n) => n.length >= 24);
  for (const needle of compactNeedles) {
    for (const s of assetSegs) {
      if (compactForLocate(s.text).includes(needle)) {
        return { page: s.page ?? null, asset_id: s.assetId ?? null, location: s.location };
      }
    }
  }
  // Fallback: the page holding nearly all of the claim's key terms. Strict
  // enough (>= 0.85) that a page is only reported when it really is the one.
  const claimTokens = [...new Set(contentTokens(claimText))];
  if (claimTokens.length >= 4) {
    let best: { s: (typeof assetSegs)[number]; f: number } | null = null;
    for (const s of assetSegs) {
      const have = new Set(contentTokens(s.text));
      const f = claimTokens.filter((t) => have.has(t)).length / claimTokens.length;
      if (f >= 0.85 && (!best || f > best.f)) best = { s, f };
    }
    if (best) return { page: best.s.page ?? null, asset_id: best.s.assetId ?? null, location: best.s.location };
  }
  return { page: null, asset_id: null, location: null };
}
