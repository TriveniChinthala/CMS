// ---------------------------------------------------------------------------
// Auto claim linking - Step: scan a document's viewable PDF renditions for
// text matching APPROVED claims and produce SUGGESTIONS (never auto-apply;
// accepting a suggestion is an explicit user action that goes through the
// regular POST /documents/:id/claim-anchors endpoint with all its gates).
//
// Text extraction uses pdfjs-dist (legacy build, works in Node). Each page's
// text items keep their bounding boxes so a matched span can be mapped back
// to a normalized 0..1 rect usable directly as a claim-anchor geometry.
// ---------------------------------------------------------------------------
import fs from "node:fs";
import path from "node:path";

// pdfjs-dist is imported lazily: its module init references DOMMatrix (a DOM
// global Node lacks). We only extract TEXT - never render - so a minimal
// no-op DOMMatrix stub is safe and avoids the native @napi-rs/canvas dep.
type PdfjsModule = typeof import("pdfjs-dist/legacy/build/pdf.mjs");
let pdfjsPromise: Promise<PdfjsModule> | null = null;
function loadPdfjs(): Promise<PdfjsModule> {
  if (!pdfjsPromise) {
    const g = globalThis as Record<string, unknown>;
    if (typeof g.DOMMatrix === "undefined") {
      class DOMMatrixStub {
        a = 1; b = 0; c = 0; d = 1; e = 0; f = 0;
        scale() { return this; }
        translate() { return this; }
        transform() { return this; }
        multiply() { return this; }
        invertSelf() { return this; }
      }
      g.DOMMatrix = DOMMatrixStub;
    }
    pdfjsPromise = import("pdfjs-dist/legacy/build/pdf.mjs");
  }
  return pdfjsPromise;
}

export interface TextSpan {
  str: string;
  start: number; // char offset in the page's concatenated text
  end: number;
  // Normalized page-relative box (0..1, top-left origin).
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PageText {
  page: number; // 1-based
  text: string; // concatenated item text, single spaces between items
  spans: TextSpan[];
}

// -- extraction cache (in-memory, keyed by absolute path + mtime) -----------
const CACHE_MAX = 24;
const cache = new Map<string, PageText[]>();

function cacheKey(absPath: string): string | null {
  try {
    const st = fs.statSync(absPath);
    return `${absPath}::${st.mtimeMs}::${st.size}`;
  } catch {
    return null;
  }
}

export async function extractPdfText(absPath: string): Promise<PageText[]> {
  const key = cacheKey(absPath);
  if (key && cache.has(key)) {
    // refresh LRU position
    const v = cache.get(key)!;
    cache.delete(key);
    cache.set(key, v);
    return v;
  }
  const { getDocument } = await loadPdfjs();
  const data = new Uint8Array(fs.readFileSync(absPath));
  const doc = await getDocument({ data, useSystemFonts: true }).promise;
  const pages: PageText[] = [];
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const viewport = page.getViewport({ scale: 1 });
      const vw = viewport.width || 1;
      const vh = viewport.height || 1;
      const content = await page.getTextContent();
      let text = "";
      const spans: TextSpan[] = [];
      let lastEndX = Number.NEGATIVE_INFINITY;
      let lastBaselineY = Number.NaN;
      for (const item of content.items) {
        const it = item as { str?: string; transform?: number[]; width?: number; height?: number };
        if (typeof it.str !== "string" || !it.str.trim() || !it.transform) continue;
        // PDF user space: origin bottom-left; transform[4]/[5] = baseline x/y.
        const tx = it.transform[4] ?? 0;
        const ty = it.transform[5] ?? 0;
        const iw = it.width ?? 0;
        const ih = it.height ?? 0;

        // Many PDFs store each glyph as its own text item. Always inserting a
        // space between items produced "T e c h n i c a l" and broke claim
        // matching. Only insert a space on a clear word gap or line change.
        if (text.length > 0) {
          const sameLine =
            Number.isFinite(lastBaselineY) &&
            Math.abs(ty - lastBaselineY) < Math.max(ih, 2) * 0.6;
          const gap = tx - lastEndX;
          const charW = iw / Math.max(it.str.length, 1);
          if (!sameLine || gap > Math.max(charW * 0.35, 1.2)) {
            text += " ";
          }
        }

        const start = text.length;
        text += it.str;
        const end = text.length;
        spans.push({
          str: it.str,
          start,
          end,
          x: clamp01(tx / vw),
          y: clamp01(1 - (ty + ih) / vh),
          w: clamp01(iw / vw),
          h: clamp01(ih / vh) || 0.012,
        });
        lastEndX = tx + iw;
        lastBaselineY = ty;
      }
      // Final safety net: collapse leftover single-glyph spaced runs
      // ("F o v i s c u" → "Foviscu") and shift span offsets accordingly.
      const normalized = normalizeSpacedGlyphText(text, spans);
      pages.push({ page: p, text: normalized.text, spans: normalized.spans });
      page.cleanup();
    }
  } finally {
    await doc.destroy();
  }
  if (key) {
    cache.set(key, pages);
    while (cache.size > CACHE_MAX) {
      const oldest = cache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }
  return pages;
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

/**
 * Collapse leftover single-glyph spaced runs ("T e c h" → "Tech") and remap
 * span offsets so claim-anchor geometry still tracks the matched text.
 */
function normalizeSpacedGlyphText(
  text: string,
  spans: TextSpan[],
): { text: string; spans: TextSpan[] } {
  // Each glyph must stand alone: without the look-arounds, ordinary text such
  // as "In a head" (n, a, h) was glued into "Inahead" and a verbatim claim
  // lost its exact match (CMS-275 D275-1).
  const re = /(?<![\p{L}\p{N}])(?:[\p{L}\p{N}]\s+){2,}[\p{L}\p{N}](?![\p{L}\p{N}])/gu;
  if (!re.test(text)) return { text, spans };
  re.lastIndex = 0;

  const keep = new Array<boolean>(text.length).fill(true);
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    for (let i = start; i < end; i++) {
      if (/\s/.test(text[i]!)) keep[i] = false;
    }
  }

  let out = "";
  const map = new Array<number>(text.length + 1);
  for (let i = 0; i < text.length; i++) {
    map[i] = out.length;
    if (keep[i]) out += text[i];
  }
  map[text.length] = out.length;
  if (out === text) return { text, spans };

  return {
    text: out,
    spans: spans.map((s) => ({
      ...s,
      start: map[Math.max(0, Math.min(text.length, s.start))] ?? 0,
      end: map[Math.max(0, Math.min(text.length, s.end))] ?? 0,
    })),
  };
}

// -- matching ----------------------------------------------------------------
//
// CMS-172 — the original matcher required a claim's tokens to line up at the
// exact same relative position in a same-length sliding window: one phrase
// the source inserts that the claim doesn't quote (a parenthetical aside, an
// extra clause) shifts every token after it out of alignment and collapses
// the score, even when most of the wording matches. Replaced with a coarse-
// seed + longest-common-subsequence (LCS) scorer, tolerant of insertions and
// deletions on either side, plus:
//   - brand <-> generic single-token synonym normalization
//   - stopword down-weighting so score tracks substantive overlap
//   - clause-level matching (split on hard sentence boundaries)
//   - cross-page stitching for evidence split across a page break
//   - tight multi-region anchor geometry (runs of matched tokens, not one
//     loose box spanning every gap between them)
// Deliberately no semantic/embedding similarity: in a regulated MLR context
// a reviewer needs to know *why* something matched ("these words overlap, in
// this order, with these insertions" is auditable; "a model scored these as
// similar" is not).

export const DEFAULT_MIN_CONFIDENCE = 0.35;

// Grammatical filler down-weighted so score tracks substantive overlap
// rather than being padded by "and"/"the"/"which" agreeing by coincidence.
const STOPWORDS = new Set([
  "a", "an", "and", "the", "of", "or", "in", "on", "for", "to", "with",
  "which", "that", "this", "these", "those", "is", "are", "was", "were",
  "be", "been", "being", "by", "as", "at", "it", "its", "from", "into",
  "than", "then", "so", "but", "if", "not", "no", "may", "can", "will",
  "has", "have", "had", "when", "who", "whom", "their", "there",
]);
const STOPWORD_WEIGHT = 0.3;

export interface Token {
  norm: string;   // synonym-canonicalized, lowercased
  start: number;  // char offset in the source text
  end: number;
  weight: number; // 1 for content words, STOPWORD_WEIGHT for grammatical filler
}

/**
 * Brand <-> generic name synonym map. Single-token names only (e.g. "Emrok"
 * <-> "Levonadifloxacin") — a multi-word name isn't merged, since doing so
 * would require remapping downstream char offsets across a token span
 * instead of a single token (documented limitation). Both directions
 * canonicalize to the SAME token (the generic/molecule name) so either
 * spelling scores identically against the other.
 */
export type SynonymMap = Map<string, string>;

export function buildSynonymMap(
  pairs: Array<{ brandName?: string | null; moleculeName?: string | null }>,
): SynonymMap {
  const map: SynonymMap = new Map();
  for (const { brandName, moleculeName } of pairs) {
    const brand = brandName?.trim().toLowerCase();
    const molecule = moleculeName?.trim().toLowerCase();
    if (!brand || !molecule || brand === molecule) continue;
    if (/\s/.test(brand) || /\s/.test(molecule)) continue; // single-token names only
    map.set(brand, molecule);
  }
  return map;
}

function tokenWeight(norm: string): number {
  return STOPWORDS.has(norm) ? STOPWORD_WEIGHT : 1;
}

// Split on ANY non-alphanumeric run so "community-acquired" tokenizes the
// same as "community acquired" - punctuation/hyphenation never breaks a match.
function tokenize(text: string, synonyms?: SynonymMap): Token[] {
  const out: Token[] = [];
  const re = /[\p{L}\p{N}]+/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const raw = m[0].toLowerCase();
    const norm = synonyms?.get(raw) ?? raw;
    out.push({ norm, start: m.index, end: m.index + m[0].length, weight: tokenWeight(norm) });
  }
  return out;
}

// Hard sentence boundaries only — deliberately NOT commas, which risk
// stitching two unrelated clauses' tokens into a false match.
function splitClauses(claimText: string): string[] {
  return claimText.split(/[.!?;]+/).map((c) => c.trim()).filter((c) => c.length > 0);
}

export interface PreparedPage {
  page: number;
  text: string;
  spans: TextSpan[];
  tokens: Token[];
}

/** Tokenize + synonym-canonicalize a page exactly once, reused across every
 *  claim in a scan — was previously repeated per claim per page (O(claims x
 *  pages)), which on a document with many claims could push a scan toward
 *  the fixed time budget and silently skip claims never evaluated at all. */
export function preparePage(pageData: PageText, synonyms?: SynonymMap): PreparedPage {
  return { page: pageData.page, text: pageData.text, spans: pageData.spans, tokens: tokenize(pageData.text, synonyms) };
}

/**
 * Concatenate two consecutive pages into one token/text stream so a claim
 * whose evidence spans a page break can still be found — previously each
 * page was scored in total isolation. `pageOf(tokenIdx)` lets callers
 * attribute a matched token back to its ORIGINAL page for geometry (a
 * claim-anchor box can only live on one page image).
 */
export interface StitchedPage extends PreparedPage {
  boundary: number; // stitched token index where page B begins
  pageOf: (tokenIdx: number) => 1 | 2;
}

export function buildStitchedPage(pageA: PreparedPage, pageB: PreparedPage): StitchedPage {
  const sep = " ";
  const offset = pageA.text.length + sep.length;
  const boundary = pageA.tokens.length;
  return {
    page: pageA.page,
    text: pageA.text + sep + pageB.text,
    spans: [...pageA.spans, ...pageB.spans.map((s) => ({ ...s, start: s.start + offset, end: s.end + offset }))],
    tokens: [...pageA.tokens, ...pageB.tokens.map((t) => ({ ...t, start: t.start + offset, end: t.end + offset }))],
    boundary,
    pageOf: (tokenIdx) => (tokenIdx < boundary ? 1 : 2),
  };
}

/** LCS of two weighted token sequences, restricted to a bounded window (see
 *  candidateWindows) so a single seed match doesn't force an O(claim x page)
 *  scan of the entire page. Tolerant of insertions/deletions on either side
 *  — unlike the old same-length sliding window, a phrase the source inserts
 *  that the claim doesn't quote just isn't part of the LCS, instead of
 *  shifting every later token out of alignment. */
function lcsMatch(
  claimTokens: Token[],
  pageTokens: Token[],
  windowStart: number,
  windowEnd: number,
): { weight: number; pairs: Array<{ claimIdx: number; pageTokenIdx: number }> } {
  const window = pageTokens.slice(windowStart, windowEnd);
  const n = claimTokens.length;
  const m = window.length;
  if (n === 0 || m === 0) return { weight: 0, pairs: [] };

  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      dp[i][j] = claimTokens[i - 1].norm === window[j - 1].norm
        ? dp[i - 1][j - 1] + claimTokens[i - 1].weight
        : Math.max(dp[i - 1][j], dp[i][j - 1]);
    }
  }

  const pairs: Array<{ claimIdx: number; pageTokenIdx: number }> = [];
  let i = n, j = m;
  while (i > 0 && j > 0) {
    if (
      claimTokens[i - 1].norm === window[j - 1].norm &&
      dp[i][j] === dp[i - 1][j - 1] + claimTokens[i - 1].weight
    ) {
      pairs.push({ claimIdx: i - 1, pageTokenIdx: windowStart + j - 1 });
      i--; j--;
    } else if (dp[i - 1][j] >= dp[i][j - 1]) {
      i--;
    } else {
      j--;
    }
  }
  pairs.reverse();
  return { weight: dp[n][m], pairs };
}

/** Candidate window(s) in pageTokens likely to contain a match for
 *  claimTokens, seeded by positions of the claim's non-stopword tokens —
 *  the "coarse seed" that keeps lcsMatch bounded instead of running it over
 *  the whole page for every claim. */
function candidateWindows(claimTokens: Token[], pageTokens: Token[]): Array<[number, number]> {
  const seedNorms = new Set(claimTokens.filter((t) => t.weight === 1).map((t) => t.norm));
  if (seedNorms.size === 0) {
    return pageTokens.length > 0 ? [[0, pageTokens.length]] : [];
  }
  const pad = Math.max(10, Math.ceil(claimTokens.length * 1.5));
  const seedIdx: number[] = [];
  for (let i = 0; i < pageTokens.length; i++) {
    if (seedNorms.has(pageTokens[i].norm)) seedIdx.push(i);
  }
  if (seedIdx.length === 0) return [];

  // Merge seeds close together into one window; isolated seed clusters
  // become separate candidate regions.
  const windows: Array<[number, number]> = [];
  let clusterStart = seedIdx[0];
  let clusterEnd = seedIdx[0];
  for (let k = 1; k < seedIdx.length; k++) {
    if (seedIdx[k] - clusterEnd <= pad * 2) {
      clusterEnd = seedIdx[k];
    } else {
      windows.push([Math.max(0, clusterStart - pad), Math.min(pageTokens.length, clusterEnd + pad + 1)]);
      clusterStart = seedIdx[k];
      clusterEnd = seedIdx[k];
    }
  }
  windows.push([Math.max(0, clusterStart - pad), Math.min(pageTokens.length, clusterEnd + pad + 1)]);
  return windows;
}

function matchTokensOnPageTokens(
  tokens: Token[],
  pageTokens: Token[],
): { weight: number; pairs: Array<{ claimIdx: number; pageTokenIdx: number }> } {
  let best: { weight: number; pairs: Array<{ claimIdx: number; pageTokenIdx: number }> } = { weight: 0, pairs: [] };
  for (const [start, end] of candidateWindows(tokens, pageTokens)) {
    const r = lcsMatch(tokens, pageTokens, start, end);
    if (r.weight > best.weight) best = r;
  }
  return best;
}

export interface MatchIndices {
  /** Indices into the claim's OWN token array that were matched by some
   *  clause — a Set so the same claim token can never count twice even if
   *  two clauses' windows overlap (confidence must come from the
   *  deduplicated set of matches, not a per-clause sum, or a coincidental
   *  overlap can silently inflate confidence past what the evidence
   *  supports). */
  matchedClaimIndices: Set<number>;
  /** Every (claim token index -> matched page token index) pair, used to
   *  build anchor geometry. */
  pageTokenMatches: Array<{ claimIdx: number; pageTokenIdx: number }>;
}

/**
 * Match a claim (whole, or clause-by-clause when it has multiple sentences)
 * against a single prepared page. Clauses are matched independently so a
 * claim quoting two non-adjacent parts of a source paragraph still scores
 * on its real evidence instead of failing as one long contiguous run.
 */
export function computeClaimMatchIndices(
  claimText: string,
  page: Pick<PreparedPage, "tokens">,
  synonyms?: SynonymMap,
): MatchIndices {
  const claimTokens = tokenize(claimText, synonyms);
  const clauses = splitClauses(claimText);
  const matchedClaimIndices = new Set<number>();
  const pageTokenMatches: Array<{ claimIdx: number; pageTokenIdx: number }> = [];

  if (clauses.length <= 1) {
    const r = matchTokensOnPageTokens(claimTokens, page.tokens);
    for (const p of r.pairs) {
      matchedClaimIndices.add(p.claimIdx);
      pageTokenMatches.push(p);
    }
    return { matchedClaimIndices, pageTokenMatches };
  }

  let searchFrom = 0;
  for (const clause of clauses) {
    const clauseStartChar = claimText.indexOf(clause, searchFrom);
    if (clauseStartChar < 0) continue;
    searchFrom = clauseStartChar + clause.length;
    // Clause tokens are 0-based within the clause; offsetIndex maps them
    // back to the full claim's token array (tokenize() is deterministic
    // over the same substring, so char-offset alignment is exact).
    const offsetIndex = claimTokens.findIndex((t) => t.start >= clauseStartChar);
    if (offsetIndex < 0) continue;
    const clauseTokens = tokenize(clause, synonyms);
    const r = matchTokensOnPageTokens(clauseTokens, page.tokens);
    for (const p of r.pairs) {
      const globalIdx = offsetIndex + p.claimIdx;
      matchedClaimIndices.add(globalIdx);
      pageTokenMatches.push({ claimIdx: globalIdx, pageTokenIdx: p.pageTokenIdx });
    }
  }
  return { matchedClaimIndices, pageTokenMatches };
}

/**
 * Ceiling for a claim that quotes only PART of a page sentence: the page goes
 * on (or starts) with content words the claim leaves out, so the claim can
 * match every one of its own tokens and still not say what the page says
 * ("reduces stroke by 40 percent" vs "... by 40 percent in adults with AF").
 * Kept below AUTO_ACCEPT_MIN_CONFIDENCE (claimSuggestions.ts) so such a match
 * is offered to a person, never linked automatically (CMS-275 D275-1).
 * Interior insertions stay tolerated: only the sentence's two ends count.
 */
export const FRAGMENT_MAX_CONFIDENCE = 0.9;

// A sentence ends at . ! ? ; : followed by whitespace (so "1.5 mg" is not a break).
const SENTENCE_BREAK = /[.!?;:]\s/;

function isSentenceFragment(page: Pick<PreparedPage, "text" | "tokens">, pageTokenIdx: number[]): boolean {
  const matched = new Set(pageTokenIdx);
  const first = Math.min(...pageTokenIdx);
  const last = Math.max(...pageTokenIdx);
  const t = page.tokens;
  const breakBetween = (a: number, b: number) => SENTENCE_BREAK.test(page.text.slice(t[a].end, t[b].start));
  for (let i = first - 1; i >= 0 && !breakBetween(i, i + 1); i--) {
    if (!matched.has(i) && t[i].weight === 1) return true;
  }
  for (let i = last + 1; i < t.length && !breakBetween(i - 1, i); i++) {
    if (!matched.has(i) && t[i].weight === 1) return true;
  }
  return false;
}

function capFragment(confidence: number, page: Pick<PreparedPage, "text" | "tokens">, pageTokenIdx: number[]): number {
  return confidence > FRAGMENT_MAX_CONFIDENCE && isSentenceFragment(page, pageTokenIdx)
    ? FRAGMENT_MAX_CONFIDENCE
    : confidence;
}

function confidenceFromMatchIndices(claimTokens: Token[], matched: Set<number>): number {
  const total = claimTokens.reduce((s, t) => s + t.weight, 0);
  if (total === 0) return 0;
  let got = 0;
  for (const idx of matched) got += claimTokens[idx]?.weight ?? 0;
  return Math.min(1, got / total);
}

export interface RectGeom {
  kind: "rect";
  x: number;
  y: number;
  w: number;
  h: number;
}

function rectFromSpanRange(page: Pick<PreparedPage, "spans">, startChar: number, endChar: number): RectGeom | null {
  let x0 = 1, y0 = 1, x1 = 0, y1 = 0, found = false;
  for (const s of page.spans) {
    if (s.end <= startChar || s.start >= endChar) continue;
    found = true;
    x0 = Math.min(x0, s.x);
    y0 = Math.min(y0, s.y);
    x1 = Math.max(x1, s.x + s.w);
    y1 = Math.max(y1, s.y + s.h);
  }
  if (!found) return null;
  return {
    kind: "rect",
    x: clamp01(x0),
    y: clamp01(y0),
    w: Math.max(0.005, Math.min(1 - clamp01(x0), x1 - x0)),
    h: Math.max(0.005, Math.min(1 - clamp01(y0), y1 - y0)),
  };
}

/**
 * Group matched page-token positions into contiguous "runs" (small gaps
 * tolerated — an inserted word the claim doesn't quote) instead of one loose
 * box spanning every gap between the first and last matched token.
 */
export function buildMatchRegions(
  page: Pick<PreparedPage, "tokens" | "spans">,
  pageTokenMatches: Array<{ claimIdx: number; pageTokenIdx: number }>,
  maxGapTokens = 3,
): RectGeom[] {
  const sortedIdx = Array.from(new Set(pageTokenMatches.map((m) => m.pageTokenIdx))).sort((a, b) => a - b);
  if (sortedIdx.length === 0) return [];

  const runs: Array<[number, number]> = [];
  let runStart = sortedIdx[0];
  let runEnd = sortedIdx[0];
  for (let k = 1; k < sortedIdx.length; k++) {
    if (sortedIdx[k] - runEnd <= maxGapTokens) {
      runEnd = sortedIdx[k];
    } else {
      runs.push([runStart, runEnd]);
      runStart = sortedIdx[k];
      runEnd = sortedIdx[k];
    }
  }
  runs.push([runStart, runEnd]);

  const regions: RectGeom[] = [];
  for (const [s, e] of runs) {
    const startChar = page.tokens[s]?.start ?? 0;
    const endChar = page.tokens[e]?.end ?? startChar;
    const rect = rectFromSpanRange(page, startChar, endChar);
    if (rect) regions.push(rect);
  }
  return regions;
}

function unionRects(rects: RectGeom[]): RectGeom | null {
  if (rects.length === 0) return null;
  let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
  for (const r of rects) {
    x0 = Math.min(x0, r.x);
    y0 = Math.min(y0, r.y);
    x1 = Math.max(x1, r.x + r.w);
    y1 = Math.max(y1, r.y + r.h);
  }
  return {
    kind: "rect",
    x: clamp01(x0),
    y: clamp01(y0),
    w: Math.max(0.005, Math.min(1 - clamp01(x0), x1 - x0)),
    h: Math.max(0.005, Math.min(1 - clamp01(y0), y1 - y0)),
  };
}

function snippetFor(text: string, startChar: number, endChar: number): string {
  const raw = text.slice(startChar, endChar).replace(/\s+/g, " ").trim();
  return raw.length > 300 ? `${raw.slice(0, 300)}...` : raw;
}

export interface PageMatch {
  page: number;
  confidence: number; // 0..1
  matched_snippet: string;
  // Union of `regions` — single anchor-row geometry (accept flow creates
  // exactly one claim_anchors row per suggestion).
  geometry: RectGeom;
  // Tighter per-run boxes; informational only, not acted on by the accept
  // flow (kept for possible future multi-box UI use).
  regions: RectGeom[];
}

/** Match a claim against an already-`preparePage`'d page — the entry point
 *  the scan route uses directly so page tokenization is reused across every
 *  claim in the scan instead of repeated per claim. */
export function matchClaimOnPreparedPage(
  claimText: string,
  page: PreparedPage,
  minConfidence: number = DEFAULT_MIN_CONFIDENCE,
  synonyms?: SynonymMap,
): PageMatch | null {
  const claimTokens = tokenize(claimText, synonyms);
  if (claimTokens.length === 0 || page.tokens.length === 0) return null;

  const { matchedClaimIndices, pageTokenMatches } = computeClaimMatchIndices(claimText, page, synonyms);
  if (pageTokenMatches.length === 0) return null;
  const positions = pageTokenMatches.map((m) => m.pageTokenIdx).sort((a, b) => a - b);
  const confidence = capFragment(confidenceFromMatchIndices(claimTokens, matchedClaimIndices), page, positions);
  if (confidence < minConfidence) return null;

  const regions = buildMatchRegions(page, pageTokenMatches);
  const geometry = unionRects(regions);
  if (!geometry) return null;

  const startChar = page.tokens[positions[0]]?.start ?? 0;
  const endChar = page.tokens[positions[positions.length - 1]]?.end ?? startChar;

  return {
    page: page.page,
    confidence: Math.round(confidence * 100) / 100,
    matched_snippet: snippetFor(page.text, startChar, endChar),
    geometry,
    regions,
  };
}

/**
 * Match a claim against a stitched page pair, for evidence split across a
 * page break. Confidence reflects the full cross-page match, but the
 * visible box is attributed to whichever real page holds the majority of
 * matched tokens — a claim-anchor box can only live on one page image.
 */
export function matchClaimOnStitchedPage(
  claimText: string,
  stitched: StitchedPage,
  minConfidence: number = DEFAULT_MIN_CONFIDENCE,
  synonyms?: SynonymMap,
): PageMatch | null {
  const claimTokens = tokenize(claimText, synonyms);
  if (claimTokens.length === 0) return null;

  const { matchedClaimIndices, pageTokenMatches } = computeClaimMatchIndices(claimText, stitched, synonyms);
  if (pageTokenMatches.length === 0) return null;
  const confidence = capFragment(
    confidenceFromMatchIndices(claimTokens, matchedClaimIndices),
    stitched,
    pageTokenMatches.map((m) => m.pageTokenIdx),
  );
  if (confidence < minConfidence) return null;

  let side1 = 0, side2 = 0;
  for (const m of pageTokenMatches) (stitched.pageOf(m.pageTokenIdx) === 1 ? side1++ : side2++);
  const majoritySide = side1 >= side2 ? 1 : 2;
  const majorityMatches = pageTokenMatches.filter((m) => stitched.pageOf(m.pageTokenIdx) === majoritySide);
  if (majorityMatches.length === 0) return null;

  const regions = buildMatchRegions(stitched, majorityMatches);
  const geometry = unionRects(regions);
  if (!geometry) return null;

  const positions = majorityMatches.map((m) => m.pageTokenIdx).sort((a, b) => a - b);
  const startChar = stitched.tokens[positions[0]]?.start ?? 0;
  const endChar = stitched.tokens[positions[positions.length - 1]]?.end ?? startChar;

  return {
    page: majoritySide === 1 ? stitched.page : stitched.page + 1,
    confidence: Math.round(confidence * 100) / 100,
    matched_snippet: snippetFor(stitched.text, startChar, endChar),
    geometry,
    regions,
  };
}

/**
 * Find the best match for `claimText` on a single page. Kept as the stable
 * public entry point — original signature unchanged, existing callers are
 * unaffected — composing the pieces above internally (tokenizes the page
 * itself; callers scanning many claims against the same pages should use
 * `preparePage` + `matchClaimOnPreparedPage` instead to avoid re-tokenizing
 * per claim).
 */
export function matchClaimOnPage(
  claimText: string,
  pageData: PageText,
  minConfidence: number = DEFAULT_MIN_CONFIDENCE,
  synonyms?: SynonymMap,
): PageMatch | null {
  return matchClaimOnPreparedPage(claimText, preparePage(pageData, synonyms), minConfidence, synonyms);
}

// -- rendition selection -------------------------------------------------------

export interface ScannableAssetRow {
  id: number;
  file_name: string;
  file_path: string;
  watermarked_file_path: string | null;
  converted_pdf_path: string | null;
  conversion_status: string | null;
  is_locked: number;
  storage_provider: string | null;
}

/**
 * Pick the PDF rendition path for scanning, mirroring the viewer's selection
 * rules (locked -> watermarked; Office -> converted PDF; PDFs -> original).
 * Returns null when the asset has no PDF rendition (images, video, ...).
 */
export function resolveScanPdfPath(asset: ScannableAssetRow): string | null {
  const isPdfName = (p: string | null): boolean => !!p && p.toLowerCase().endsWith(".pdf");
  if (asset.is_locked === 1) {
    // Fail closed like the viewer: locked without watermark serves nothing.
    return isPdfName(asset.watermarked_file_path) ? asset.watermarked_file_path : null;
  }
  if (asset.conversion_status === "completed" && isPdfName(asset.converted_pdf_path)) {
    return asset.converted_pdf_path;
  }
  return isPdfName(asset.file_path) || asset.file_name.toLowerCase().endsWith(".pdf")
    ? asset.file_path
    : null;
}

export const SCAN_PATH_EXISTS = (relPath: string, uploadsRoot: string): boolean =>
  fs.existsSync(path.join(uploadsRoot, relPath));
