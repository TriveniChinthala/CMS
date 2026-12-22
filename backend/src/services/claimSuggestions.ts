// ---------------------------------------------------------------------------
// Automated Claims Linking (Roadmap #26) — "scan document text, match against
// approved claims, suggestion UI, auto-accept on exact match".
//
// READ THIS BEFORE ADDING ANYTHING HERE.
//
// There is exactly ONE text-matching engine in this codebase
// (services/claimScan.ts) and exactly one scan orchestration (the function
// below). Before this file existed, the orchestration lived inline in
// routes/documents.ts's POST /:id/auto-claim-scan. It was moved here, not
// copied: that route now calls scanDocumentForClaimMatches too, so the
// anchor-suggestion flow and the link-suggestion flow cannot drift apart.
//
// The matching itself is deliberately deterministic — coarse seed + weighted
// LCS over tokens, with brand/generic synonym normalisation. NO semantic or
// embedding similarity, for the reason claimScan.ts already states at length:
// in a regulated MLR context a reviewer must be able to see WHY something
// matched. "These words overlap, in this order, with these insertions" is
// auditable; "a model scored these as similar" is not. That constraint is not
// negotiable for this feature either, and it is what makes an auto-accept
// threshold defensible at all.
// ---------------------------------------------------------------------------
import type { TenantDb } from "../db/pg/tenantDb.js";
import {
  DEFAULT_MIN_CONFIDENCE,
  buildStitchedPage,
  buildSynonymMap,
  extractPdfText,
  matchClaimOnPreparedPage,
  matchClaimOnStitchedPage,
  preparePage,
  resolveScanPdfPath,
  type RectGeom,
  type ScannableAssetRow,
  type SynonymMap,
} from "./claimScan.js";
import { fetchToLocal, getDriverForAsset } from "./storageConfig.js";
import fs from "node:fs";
import type { PageText } from "./claimScan.js";
import { plainText } from "./crmEmailTemplates.js";

/** An HTML asset (an Approved Email's frozen email): scanned as its visible text, one page. */
const isHtmlAsset = (a: { file_name: string }) => /\.html?$/i.test(a.file_name);

/** The email's visible text as one page; the whole page is its box (an email has no page image). */
function htmlPage(html: string): PageText {
  const text = plainText(html.replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, " "));
  return { page: 1, text, spans: text ? [{ str: text, start: 0, end: text.length, x: 0, y: 0, w: 1, h: 1 }] : [] };
}

// ---------------------------------------------------------------------------
// The auto-accept threshold
// ---------------------------------------------------------------------------
/**
 * Confidence at or above which a match is treated as "the document contains
 * this claim essentially verbatim" and the document_claims link is created
 * WITHOUT a human deciding. Everything from DEFAULT_MIN_CONFIDENCE (0.35) up
 * to — but not including — this number is a suggestion a person must accept.
 *
 * Why 0.95, concretely.
 *
 * `confidence` here is not a similarity score in the fuzzy sense. It is the
 * weighted fraction of the CLAIM's own tokens that were found, in order, on
 * the page (see confidenceFromMatchIndices in claimScan.ts), where ordinary
 * content words weigh 1 and grammatical filler weighs 0.3. So 0.95 means: at
 * most about one content word in twenty of the claim is unaccounted for.
 *
 * The obvious candidate, 1.0, is wrong in practice rather than in principle.
 * It demands a byte-perfect token sequence, and real PDF text extraction
 * routinely loses one token to things that have nothing to do with meaning —
 * hyphenation across a line break, ligatures, a glyph emitted as its own text
 * item, a footnote marker spliced mid-sentence. claimScan.ts already carries
 * two separate layers of repair for exactly this class of damage
 * (normalizeSpacedGlyphText and the word-gap heuristic in extractPdfText),
 * which is the strongest available evidence that assuming clean extraction is
 * a mistake. A 1.0 threshold would therefore auto-accept almost nothing and
 * quietly make the feature pointless, which is a worse failure than being
 * slightly conservative.
 *
 * Going the other way, the gap to DEFAULT_MIN_CONFIDENCE has to stay wide.
 * 0.35 exists to surface loose paraphrases for a human to judge; anything in
 * the 0.5-0.9 band is routinely a DIFFERENT claim about the same drug that
 * shares most of its vocabulary — exactly the case where a wrong automatic
 * link is most damaging and least visible. 0.95 sits far enough above that
 * band that reaching it essentially requires the claim to be quoted.
 *
 * This is a judgement call, not a measured optimum, and it is deliberately on
 * the conservative side: the cost of a missed auto-accept is one extra click,
 * and the cost of a wrong one is an unreviewed claim attached to promotional
 * material. Those are not symmetric. Changing this number is a compliance
 * decision, not a tuning exercise.
 *
 * A claim that quotes only part of a page sentence is capped at
 * FRAGMENT_MAX_CONFIDENCE (claimScan.ts, below this number), so reaching it
 * also requires the claim to be the page's whole sentence (CMS-275 D275-1).
 */
export const AUTO_ACCEPT_MIN_CONFIDENCE = 0.95;

// ---------------------------------------------------------------------------
// Scan
// ---------------------------------------------------------------------------

/** One (claim, asset, page) match — the granularity the anchor-suggestion
 *  flow needs. The link-suggestion flow collapses these per claim. */
export interface ClaimPageMatch {
  claim_id: number;
  claim_text: string;
  claim_type: string;
  /** NULL when the claim's own claim_text matched; otherwise the
   *  claim_text_variations row (migration 071) that matched more strongly. */
  matched_variation_id: number | null;
  /** The exact text that produced this match — base claim text or variation. */
  matched_text: string;
  asset_id: number;
  asset_file_name: string;
  page: number;
  matched_snippet: string;
  confidence: number;
  geometry: RectGeom;
  regions: RectGeom[];
}

export interface ScanSkippedAsset {
  asset_id: number;
  file_name: string;
  reason: "time_budget_exceeded" | "no_pdf_rendition" | "extraction_failed";
}

export interface ScanResult {
  matches: ClaimPageMatch[];
  scanned_file_names: string[];
  skipped_assets: ScanSkippedAsset[];
  claims_considered: number;
}

export interface ScanDocumentInput {
  tenantId: number;
  tdb: TenantDb;
  documentId: number;
  brandId: number | null;
  moleculeId: number | null;
  /** Restrict the scan to one asset (the existing route's `asset_id` body
   *  field). NULL scans every latest-version asset on the document. */
  onlyAssetId?: number | null;
  onWarn?: (err: unknown, assetId: number) => void;
}

const SCAN_TIME_BUDGET_MS = 20_000;
const SCAN_MAX_PAGES_PER_ASSET = 300;

/**
 * Extract the document's PDF text and match every approved in-scope claim
 * against it. Read-only: this function creates nothing and mutates nothing.
 *
 * Claim scope matches the rule POST /:id/claim-anchors already uses — approved
 * only, brand-scoped with NULL brand meaning "global / in scope", and molecule
 * deliberately NOT required (seeded claims often carry a different molecule
 * under the same brand, and requiring a match emptied the candidate set).
 */
export async function scanDocumentForClaimMatches(input: ScanDocumentInput): Promise<ScanResult> {
  const { tenantId, tdb, documentId, brandId, moleculeId, onlyAssetId = null } = input;

  // Latest asset version per family.
  const assets = await tdb.all<ScannableAssetRow & { document_id: number }>(
    `SELECT a.id, a.document_id, a.file_name, a.file_path, a.watermarked_file_path,
            a.converted_pdf_path, a.conversion_status, a.is_locked, a.storage_provider
       FROM assets a
      WHERE a.document_id = ?
        AND a.asset_version = (
          SELECT MAX(v.asset_version) FROM assets v
           WHERE v.document_id = a.document_id
             AND COALESCE(v.root_asset_id, v.id) = COALESCE(a.root_asset_id, a.id))
        ${onlyAssetId !== null ? "AND a.id = ?" : ""}
      ORDER BY a.id`,
    onlyAssetId !== null ? [documentId, onlyAssetId] : [documentId],
  );

  const claimScopeSql: string[] = ["c.approval_status = 'approved'"];
  const claimScopeParams: unknown[] = [];
  if (brandId != null) {
    claimScopeSql.push("(c.brand_id IS NULL OR c.brand_id = ?)");
    claimScopeParams.push(brandId);
  }
  const claims = await tdb.all<{ id: number; claim_text: string; claim_type: string }>(
    `SELECT c.id, c.claim_text, c.claim_type
       FROM claims c
      WHERE ${claimScopeSql.join(" AND ")}
      ORDER BY c.id`,
    claimScopeParams,
  );

  // Roadmap #25 text variations participate in the scan: they are alternative
  // wordings of the SAME claim carrying the same approval and substantiation,
  // so a document that paraphrases a claim the way the library already records
  // should match it. The variation that matched is reported back, because
  // "paraphrased this way" and "quoted verbatim" are different statements to a
  // reviewer auditing an auto-accepted link.
  const variations = claims.length === 0 ? [] : await tdb.all<{
    id: number; claim_id: number; variant_text: string;
  }>(
    `SELECT v.id, v.claim_id, v.variant_text
       FROM claim_text_variations v
      WHERE v.claim_id IN (${claims.map(() => "?").join(",")})
      ORDER BY v.claim_id, v.order_index`,
    claims.map((c) => c.id),
  );
  const variationsByClaim = new Map<number, Array<{ id: number; variant_text: string }>>();
  for (const v of variations) {
    const list = variationsByClaim.get(v.claim_id) ?? [];
    list.push({ id: v.id, variant_text: v.variant_text });
    variationsByClaim.set(v.claim_id, list);
  }

  // Brand <-> generic single-token synonyms, so "Emrok" in a claim matches
  // "Levonadifloxacin" in the source PDF (or the reverse) without a literal miss.
  let synonyms: SynonymMap = new Map();
  if (brandId != null && moleculeId != null) {
    const brandRow = await tdb.get<{ name: string }>("SELECT name FROM brands WHERE id = ?", [brandId]);
    const moleculeRow = await tdb.get<{ inn_name: string }>(
      "SELECT inn_name FROM molecules WHERE id = ?", [moleculeId],
    );
    if (brandRow && moleculeRow) {
      synonyms = buildSynonymMap([{ brandName: brandRow.name, moleculeName: moleculeRow.inn_name }]);
    }
  }

  const deadline = Date.now() + SCAN_TIME_BUDGET_MS;
  const matches: ClaimPageMatch[] = [];
  const skipped: ScanSkippedAsset[] = [];
  const scannedNames: string[] = [];

  // PDF-capable assets first, so a large video/image can never starve the
  // time budget before any PDF is reached.
  const ordered = [...assets].sort((a, b) => {
    const aPdf = resolveScanPdfPath(a) || isHtmlAsset(a) ? 0 : 1;
    const bPdf = resolveScanPdfPath(b) || isHtmlAsset(b) ? 0 : 1;
    return aPdf - bPdf || a.id - b.id;
  });

  for (const asset of ordered) {
    if (Date.now() > deadline) {
      skipped.push({ asset_id: asset.id, file_name: asset.file_name, reason: "time_budget_exceeded" });
      continue;
    }
    const html = !resolveScanPdfPath(asset) && isHtmlAsset(asset);
    const relPath = html ? asset.file_path : resolveScanPdfPath(asset);
    if (!relPath) {
      skipped.push({ asset_id: asset.id, file_name: asset.file_name, reason: "no_pdf_rendition" });
      continue;
    }
    let local: { absPath: string; cleanup: () => void } | null = null;
    try {
      const driver = await getDriverForAsset(tenantId, tdb, asset.storage_provider ?? "local");
      local = await fetchToLocal(driver, relPath);
      const allPages = html ? [htmlPage(fs.readFileSync(local.absPath, "utf8"))] : await extractPdfText(local.absPath);
      const rawPages = allPages.slice(0, SCAN_MAX_PAGES_PER_ASSET);
      scannedNames.push(asset.file_name);

      // Tokenize + synonym-canonicalize each page (and each adjacent pair, for
      // cross-page stitching) exactly ONCE per asset, reused across every
      // candidate text below.
      const prepared = rawPages.map((p) => preparePage(p, synonyms));
      const stitchedPairs = prepared.slice(1).map((p, i) => buildStitchedPage(prepared[i], p));

      for (const claim of claims) {
        if (Date.now() > deadline) break;

        // Candidate texts: the claim itself plus each of its variations. The
        // best-scoring one per page wins — a claim is linked once regardless
        // of which of its wordings the document happens to use.
        const candidates: Array<{ variationId: number | null; text: string }> = [
          { variationId: null, text: claim.claim_text },
          ...(variationsByClaim.get(claim.id) ?? []).map((v) => ({
            variationId: v.id, text: v.variant_text,
          })),
        ];

        const bestPerPage = new Map<number, ClaimPageMatch>();
        const consider = (
          m: { page: number; confidence: number; matched_snippet: string; geometry: RectGeom; regions: RectGeom[] } | null,
          candidate: { variationId: number | null; text: string },
        ): void => {
          if (!m) return;
          const existing = bestPerPage.get(m.page);
          if (existing && existing.confidence >= m.confidence) return;
          bestPerPage.set(m.page, {
            claim_id: claim.id,
            claim_text: claim.claim_text,
            claim_type: claim.claim_type,
            matched_variation_id: candidate.variationId,
            matched_text: candidate.text,
            asset_id: asset.id,
            asset_file_name: asset.file_name,
            page: m.page,
            matched_snippet: m.matched_snippet,
            confidence: m.confidence,
            geometry: m.geometry,
            regions: m.regions,
          });
        };

        for (const candidate of candidates) {
          for (const page of prepared) {
            consider(matchClaimOnPreparedPage(candidate.text, page, DEFAULT_MIN_CONFIDENCE, synonyms), candidate);
          }
          for (const sp of stitchedPairs) {
            consider(matchClaimOnStitchedPage(candidate.text, sp, DEFAULT_MIN_CONFIDENCE, synonyms), candidate);
          }
        }
        matches.push(...bestPerPage.values());
      }
    } catch (e) {
      input.onWarn?.(e, asset.id);
      skipped.push({ asset_id: asset.id, file_name: asset.file_name, reason: "extraction_failed" });
    } finally {
      local?.cleanup();
    }
  }

  matches.sort((a, b) => a.asset_id - b.asset_id || a.page - b.page || b.confidence - a.confidence);
  return {
    matches,
    scanned_file_names: scannedNames,
    skipped_assets: skipped,
    claims_considered: claims.length,
  };
}

// ---------------------------------------------------------------------------
// Link suggestions: persistence, auto-accept, accept, dismiss
// ---------------------------------------------------------------------------

export interface StoredClaimSuggestion {
  id: number;
  document_id: number;
  claim_id: number;
  asset_id: number | null;
  page: number | null;
  confidence: number;
  matched_snippet: string | null;
  matched_variation_id: number | null;
  status: "suggested" | "accepted" | "dismissed";
  auto_accepted: boolean;
  accepted_at: string | null;
  dismissed_at: string | null;
  /** Set when a person removed the link this suggestion created; such a row is
   *  offered again but never auto-accepted (CMS-275 D275-3). */
  unlinked_at: string | null;
  created_at: string;
  // Denormalised for the UI.
  claim_text: string;
  claim_type: string;
  approval_status: string;
  matched_variation_text: string | null;
}

export class ClaimSuggestionError extends Error {}

const SUGGESTION_SELECT = `
  SELECT s.id, s.document_id, s.claim_id, s.asset_id, s.page, s.confidence,
         s.matched_snippet, s.matched_variation_id, s.status, s.auto_accepted,
         s.accepted_at, s.dismissed_at, s.unlinked_at, s.created_at,
         c.claim_text, c.claim_type, c.approval_status,
         (SELECT v.variant_text FROM claim_text_variations v WHERE v.id = s.matched_variation_id)
           AS matched_variation_text
    FROM document_claim_suggestions s
    JOIN claims c ON c.id = s.claim_id
`;

export async function listStoredClaimSuggestions(
  tdb: TenantDb,
  documentId: number,
): Promise<StoredClaimSuggestion[]> {
  return tdb.all<StoredClaimSuggestion>(
    `${SUGGESTION_SELECT} WHERE s.document_id = ? ORDER BY s.confidence DESC, s.claim_id`,
    [documentId],
  );
}

/**
 * Collapse a scan's per-page matches to one best match per claim, and upsert
 * them as suggestions.
 *
 * Two rules do the real work here:
 *
 *   * A claim ALREADY linked to the document is not suggested. There is
 *     nothing to accept.
 *
 *   * A row a human has already ACCEPTED or DISMISSED is never rewritten. The
 *     upsert's WHERE clause restricts the update to rows still in 'suggested',
 *     so a rescan refreshes live suggestions but cannot resurrect a dismissed
 *     one. This is the same rule content_reuse_suggestions follows and is the
 *     entire reason suggestions are stored rather than derived on read.
 */
export async function persistClaimSuggestions(
  tdb: TenantDb,
  documentId: number,
  matches: ClaimPageMatch[],
): Promise<void> {
  const linked = new Set(
    (await tdb.all<{ claim_id: number }>(
      "SELECT claim_id FROM document_claims WHERE document_id = ?", [documentId],
    )).map((r) => r.claim_id),
  );

  const bestPerClaim = new Map<number, ClaimPageMatch>();
  for (const m of matches) {
    if (linked.has(m.claim_id)) continue;
    const existing = bestPerClaim.get(m.claim_id);
    if (!existing || m.confidence > existing.confidence) bestPerClaim.set(m.claim_id, m);
  }

  for (const m of bestPerClaim.values()) {
    const existing = await tdb.get<{ id: number; status: string }>(
      "SELECT id, status FROM document_claim_suggestions WHERE document_id = ? AND claim_id = ?",
      [documentId, m.claim_id],
    );
    if (!existing) {
      await tdb.run(
        `INSERT INTO document_claim_suggestions
           (document_id, claim_id, asset_id, page, confidence, matched_snippet, matched_variation_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [documentId, m.claim_id, m.asset_id, m.page, m.confidence, m.matched_snippet, m.matched_variation_id],
      );
      continue;
    }
    if (existing.status !== "suggested") continue; // decided by a human — leave it alone
    await tdb.run(
      `UPDATE document_claim_suggestions
          SET asset_id = ?, page = ?, confidence = ?, matched_snippet = ?, matched_variation_id = ?
        WHERE id = ? AND status = 'suggested'`,
      [m.asset_id, m.page, m.confidence, m.matched_snippet, m.matched_variation_id, existing.id],
    );
  }
}

export interface AcceptResult {
  claim_id: number;
  linked: boolean;
  auto_accepted: boolean;
  already_linked: boolean;
}

/**
 * Create the document_claims link for a suggestion and mark it accepted.
 *
 * `auto` distinguishes the system doing it because the match cleared
 * AUTO_ACCEPT_MIN_CONFIDENCE from a person clicking Accept. Both produce the
 * same link; only the record differs, and it has to.
 *
 * The claim's approval status is re-checked at accept time rather than trusted
 * from the scan. A claim can be withdrawn between the scan and the accept, and
 * linking a withdrawn claim is exactly the kind of thing this system exists to
 * prevent. Mirrors POST /:id/claims, which makes the same check.
 */
export async function acceptClaimSuggestion(
  tdb: TenantDb,
  documentId: number,
  claimId: number,
  userId: number,
  opts: { auto?: boolean } = {},
): Promise<AcceptResult> {
  const suggestion = await tdb.get<{ id: number; status: string }>(
    "SELECT id, status FROM document_claim_suggestions WHERE document_id = ? AND claim_id = ?",
    [documentId, claimId],
  );
  if (!suggestion) throw new ClaimSuggestionError("suggestion_not_found");
  if (suggestion.status === "dismissed") throw new ClaimSuggestionError("suggestion_dismissed");

  const claim = await tdb.get<{ id: number; approval_status: string }>(
    "SELECT id, approval_status FROM claims WHERE id = ?", [claimId],
  );
  if (!claim) throw new ClaimSuggestionError("claim_not_found");
  if (claim.approval_status !== "approved") throw new ClaimSuggestionError("claim_not_approved");

  const alreadyLinked = await tdb.get<{ id: number }>(
    "SELECT id FROM document_claims WHERE document_id = ? AND claim_id = ?",
    [documentId, claimId],
  );
  if (!alreadyLinked) {
    await tdb.run(
      "INSERT INTO document_claims (document_id, claim_id, added_by) VALUES (?, ?, ?)",
      [documentId, claimId, userId],
    );
    // Mirror library-level PI-section substantiation to document scope, the
    // same best-effort step linkClaimToDocument performs.
    try {
      await tdb.run(
        `INSERT INTO claim_pi_sections (claim_id, pi_section_id, document_id, page_reference)
         SELECT claim_id, pi_section_id, ?, page_reference
           FROM claim_pi_sections
          WHERE claim_id = ? AND document_id IS NULL
         ON CONFLICT DO NOTHING`,
        [documentId, claimId],
      );
    } catch { /* non-fatal, exactly as in routes/documents.ts */ }
  }

  await tdb.run(
    `UPDATE document_claim_suggestions
        SET status = 'accepted', accepted_at = NOW(), accepted_by = ?, auto_accepted = ?
      WHERE id = ?`,
    [userId, opts.auto === true, suggestion.id],
  );

  return {
    claim_id: claimId,
    linked: !alreadyLinked,
    auto_accepted: opts.auto === true,
    already_linked: Boolean(alreadyLinked),
  };
}

export async function dismissClaimSuggestion(
  tdb: TenantDb,
  documentId: number,
  claimId: number,
  userId: number,
): Promise<void> {
  const suggestion = await tdb.get<{ id: number; status: string }>(
    "SELECT id, status FROM document_claim_suggestions WHERE document_id = ? AND claim_id = ?",
    [documentId, claimId],
  );
  if (!suggestion) throw new ClaimSuggestionError("suggestion_not_found");
  if (suggestion.status === "accepted") throw new ClaimSuggestionError("suggestion_already_accepted");
  await tdb.run(
    `UPDATE document_claim_suggestions
        SET status = 'dismissed', dismissed_at = NOW(), dismissed_by = ?
      WHERE id = ?`,
    [userId, suggestion.id],
  );
}

/**
 * The claim was unlinked from the document: an ACCEPTED suggestion for it goes
 * back to 'suggested' (no longer shown as linked or "Linked automatically"),
 * so a rescan refreshes and offers it again. unlinked_at keeps the scan from
 * re-linking it on its own. Dismissed rows are left alone (CMS-275 D275-3).
 */
export async function reopenSuggestionOnUnlink(
  tdb: TenantDb,
  documentId: number,
  claimId: number,
): Promise<void> {
  await tdb.run(
    `UPDATE document_claim_suggestions
        SET status = 'suggested', auto_accepted = false, accepted_at = NULL, accepted_by = NULL,
            unlinked_at = NOW()
      WHERE document_id = ? AND claim_id = ? AND status = 'accepted'`,
    [documentId, claimId],
  );
}

export interface ScanAndSuggestResult extends ScanResult {
  auto_accepted: AcceptResult[];
  suggestions: StoredClaimSuggestion[];
}

/**
 * The full scan-and-suggest pass: scan, persist, auto-accept everything at or
 * above AUTO_ACCEPT_MIN_CONFIDENCE, return what is left for a human.
 *
 * Auto-accept lives HERE — behind a caller that has already passed the
 * claim-modification gate — and deliberately NOT in the read path. Creating a
 * document_claims link is a mutation with real downstream consequences (the
 * Fair Balance gate, the Where-Used index, the claim-withdrawal cascade), so a
 * user with read-only access listing suggestions must never cause one. The
 * read endpoint therefore returns stored suggestions without scanning.
 */
export async function scanAndSuggest(
  tdb: TenantDb,
  input: ScanDocumentInput,
  userId: number,
): Promise<ScanAndSuggestResult> {
  const scan = await scanDocumentForClaimMatches(input);
  await persistClaimSuggestions(tdb, input.documentId, scan.matches);
  const autoAccepted = await autoAcceptEligibleSuggestions(tdb, input.documentId, userId);

  return {
    ...scan,
    auto_accepted: autoAccepted,
    suggestions: await listStoredClaimSuggestions(tdb, input.documentId),
  };
}

/**
 * Accept every still-suggested row whose confidence is at or above
 * AUTO_ACCEPT_MIN_CONFIDENCE. Split out from scanAndSuggest so the threshold
 * behaviour can be tested against persisted rows without driving a real PDF
 * through the extractor — the boundary condition is the part that matters and
 * it deserves to be exercised exactly, not approximately.
 *
 * A row that cannot be accepted (the claim was withdrawn between the scan and
 * this call) is left as a suggestion for a human rather than failing the scan.
 */
export async function autoAcceptEligibleSuggestions(
  tdb: TenantDb,
  documentId: number,
  userId: number,
): Promise<AcceptResult[]> {
  const stored = await listStoredClaimSuggestions(tdb, documentId);
  const accepted: AcceptResult[] = [];
  for (const s of stored) {
    if (s.status !== "suggested") continue;
    if (s.unlinked_at) continue; // a person removed this link; only a person re-adds it
    if (s.confidence < AUTO_ACCEPT_MIN_CONFIDENCE) continue;
    try {
      accepted.push(await acceptClaimSuggestion(tdb, documentId, s.claim_id, userId, { auto: true }));
    } catch {
      // Deliberately swallowed — see the doc comment above.
    }
  }
  return accepted;
}
