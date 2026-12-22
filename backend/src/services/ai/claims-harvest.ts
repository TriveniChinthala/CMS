// ---------------------------------------------------------------------------
// AI-assisted claims harvesting (Roadmap #29) — "extract claims from existing
// documents using AI. Reverse of suggest links."
//
// The relationship to Roadmap #26 is worth stating precisely, because the
// roadmap's "reverse of suggest links" makes them sound symmetrical and they
// are not:
//
//   * SUGGEST LINKS (#26) matches a document's text against claims that ALREADY
//     EXIST in the approved library. It is deterministic on purpose — reusing
//     services/claimScan.ts's weighted-LCS matcher — because linking a document
//     to an approved claim is a regulated assertion and a reviewer must be able
//     to see exactly why the match was made.
//
//   * HARVESTING (#29) proposes claim text that does NOT yet exist anywhere.
//     There is nothing to match against, so no deterministic matcher could do
//     this job; reading prose and recognising "this sentence is making an
//     efficacy claim" is the thing a model is actually for.
//
// That difference is also why the safety properties differ. A #26 auto-accept
// creates a link to something a human already approved. A harvested claim is
// brand new text, so NOTHING here can approve anything: accepting a proposal
// creates a DRAFT claim through the same createClaimDraft every other claim
// goes through, and it then faces the identical submit/approve gates. The model
// proposes; the existing lifecycle disposes.
//
// Text extraction reuses gatherDocumentText — the same gatherer the pre-review
// agents use — rather than a third PDF-reading path.
// ---------------------------------------------------------------------------

import type { TenantDb } from "../../db/pg/tenantDb.js";
import { config } from "../../config/env.js";
import { logger } from "../../lib/logger.js";
import { AI_PROVIDER_UNAVAILABLE_MESSAGE, AiUnavailableError, isAiAvailable } from "../aiClient.js";
import {
  createClaimDraft,
  validatePiSectionLinksForBrand,
  type ClaimPiLinkInput,
} from "../claimLibrary.js";
import { gatherDocumentText, type DocumentText, type TextSegment } from "./document-content.js";
import { asString, completeJson, tryParseJsonArray, type LlmCallResult } from "./llm-json.js";
import {
  loadPiSections,
  locateSource,
  suggestPiSections,
  suggestSafetyPairings,
  type PairingSuggestion,
  type PiSectionOption,
  type PiSuggestion,
} from "./claims-harvest-enrich.js";

export { AiUnavailableError };

/** Claim types the harvester may propose — the same vocabulary
 *  routes/admin/claims.ts accepts. A proposal with anything else is coerced to
 *  the safest reading rather than silently dropped. */
const CLAIM_TYPES = [
  "efficacy", "safety", "mechanism", "patient_population", "comparative", "economic",
] as const;
export type HarvestClaimType = (typeof CLAIM_TYPES)[number];

export interface HarvestedClaimProposal {
  claim_text: string;
  claim_type: HarvestClaimType;
  /** Where in the document the model says it found this. Free text, shown to
   *  the reviewer as context — never parsed or trusted for anything. */
  source_excerpt: string | null;
  /** The model's own confidence, 0..1, purely advisory. Deliberately NOT used
   *  to gate anything: unlike #26's deterministic match score there is no
   *  auditable basis for it, so it must never drive an automatic decision. */
  confidence: number | null;
  /** True when this proposal duplicates a claim already in the library. */
  already_in_library: boolean;
  existing_claim_id: number | null;
  /** Harvest extension. Page the quote was found on, worked out from the
   *  extracted text (never taken from the model). Null when not locatable. */
  source_page: number | null;
  source_asset_id: number | null;
  source_location: string | null;
  /** Ranked PI sections of the document's brand. Deterministic; advisory. */
  pi_suggestions: PiSuggestion[];
  /** Approved safety claims an efficacy claim could be paired with. */
  pairing_suggestions: PairingSuggestion[];
  /** Indexes (into `proposals`) of safety proposals from the same document an
   *  efficacy proposal could be paired with once both are created. */
  batch_pair_candidates: number[];
}

export interface HarvestResult {
  document_id: number;
  proposals: HarvestedClaimProposal[];
  assets_scanned: string[];
  assets_skipped: { asset_id: number; file_name: string; reason: string }[];
  /** True when the model replied with something unparseable even after the
   *  strict retry. The caller still gets a valid, empty result. */
  model_unparseable: boolean;
  /** Harvest extension. */
  brand_id: number | null;
  molecule_id: number | null;
  /** Every PI section the reviewer may pick from (brand's active PI). */
  pi_options: PiSectionOption[];
  chunks_read: number;
  /** True when the document was longer than we read, or the proposal cap hit. */
  truncated: boolean;
}

const SYSTEM_PROMPT = `You are assisting a pharmaceutical Medical/Legal/Regulatory (MLR) reviewer.

You will be given the text of an existing piece of pharmaceutical content. Your job is to
identify the distinct CLAIMS it makes about a medicine, so a human reviewer can decide
whether each one belongs in the organisation's formal claims library.

A claim is a specific, checkable assertion about a medicine. Examples of the KINDS of
statement that are claims: a statement about how well the medicine works, about its safety
or tolerability, about how it works, about which patients it is for, about how it compares
to an alternative, or about cost.

Do NOT propose:
  - marketing copy that asserts nothing checkable ("A new era in care")
  - headings, navigation text, legal boilerplate, references or footnotes
  - safety information copied verbatim from prescribing information
  - anything that is not an assertion about the medicine

Rules:
  - Quote the claim as the document states it. Do not rewrite, strengthen or soften it.
  - Do not invent claims the text does not make. If the text makes no claims, return [].
  - One entry per distinct claim. Do not repeat the same claim in different words.

Reply with ONLY a JSON array, no prose and no markdown fences. Each element:
{
  "claim_text": "the claim exactly as the document states it",
  "claim_type": one of ${CLAIM_TYPES.map((t) => `"${t}"`).join(" | ")},
  "source_excerpt": "a short surrounding quote showing where it appears",
  "confidence": a number between 0 and 1
}`;

function coerceClaimType(v: unknown): HarvestClaimType {
  const s = typeof v === "string" ? v.trim().toLowerCase().replace(/[\s-]+/g, "_") : "";
  if ((CLAIM_TYPES as readonly string[]).includes(s)) return s as HarvestClaimType;
  // An unrecognised type becomes 'efficacy' rather than being dropped: the
  // proposal is a human's to triage, and losing a real claim because the model
  // invented a category name is worse than showing it under a type the
  // reviewer can correct. The reviewer picks the final type on accept.
  return "efficacy";
}

function coerceConfidence(v: unknown): number | null {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(1, n));
}

/** Normalise for duplicate detection only — never for storage. */
function normalizeForCompare(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** Test seam: the model call and the text gatherer, injectable so the whole
 *  pipeline can be exercised without an API key. Production passes nothing. */
export interface HarvestDeps {
  complete?: typeof completeJson;
  gather?: typeof gatherDocumentText;
}

export interface HarvestOptions {
  deps?: HarvestDeps;
  /** Read the document's PDF assets as well as its fields. Default true —
   *  for most promotional material the claims are IN the artwork, so a
   *  harvest that skipped assets would usually find nothing. */
  includeAssets?: boolean;
  maxProposals?: number;
}

const completeSyntheticHarvest: typeof completeJson = async (opts) => {
  const claim = "Synthetic example";
  const raw = JSON.stringify(opts.prompt.includes(claim) ? [{
    claim_text: claim, claim_type: "mechanism", source_excerpt: claim, confidence: 1,
  }] : []);
  const value = opts.parse(raw);
  return { value: value ?? opts.fallback, raw, model: "fixture-legacy-harvest", attempts: 1, parsed: value !== null };
};

// Raised from 25: Wockhardt's source documents carry 25-30 claims each, and a
// cap equal to the typical count silently drops the tail. The review screen is
// paginated by scrolling, and nothing is created until the reviewer ticks it.
const DEFAULT_MAX_PROPOSALS = 100;
/** Characters of document text per model call. A PI is long; one call per ~14k
 *  keeps each reply well inside maxTokens so claims are not cut off mid-array. */
const CHUNK_CHARS = 14_000;
const MAX_CHUNKS = 12;
const GATHER_MAX_CHARS = CHUNK_CHARS * MAX_CHUNKS;
const GATHER_MAX_PAGES = 80;

/**
 * Ask the model which claims a document makes.
 *
 * Read-only: creates nothing. Throws AiUnavailableError when there is no API
 * key, exactly as every other AI feature does — callers turn that into a 503
 * `ai_unavailable`, never a 500.
 */
/** Split gathered text into model-sized chunks on segment boundaries (each
 *  keeps its [ASSET:n pP] marker so the model's quotes stay attributable). A
 *  single over-long segment is cut on paragraph breaks. */
export function chunkSegments(segments: Pick<TextSegment, "marker" | "text">[], chunkChars = CHUNK_CHARS): string[] {
  const chunks: string[] = [];
  let cur = "";
  const flush = () => { if (cur.trim()) chunks.push(cur); cur = ""; };
  for (const seg of segments) {
    const pieces: string[] = [];
    if (seg.text.length <= chunkChars) {
      pieces.push(seg.text);
    } else {
      let buf = "";
      for (const para of seg.text.split(/\n{2,}|(?<=\.)\s+/)) {
        if (buf.length + para.length + 2 > chunkChars && buf) { pieces.push(buf); buf = ""; }
        buf += (buf ? "\n\n" : "") + para;
      }
      if (buf) pieces.push(buf);
    }
    for (const piece of pieces) {
      const block = `${seg.marker}\n${piece}`;
      if (cur && cur.length + block.length + 2 > chunkChars) flush();
      cur += (cur ? "\n\n" : "") + block;
    }
  }
  flush();
  return chunks;
}

export async function harvestClaimsFromDocument(
  tdb: TenantDb,
  tenantId: number,
  documentId: number,
  opts: HarvestOptions = {},
): Promise<HarvestResult> {
  const fixture = config.agentStudio.legacyHarvestFixtureTenantId === tenantId && tdb.tenantId === tenantId &&
    !!await tdb.get("SELECT id FROM documents WHERE id = ? AND document_number = ?", [documentId, "SYN-1"]);
  const injected = opts.deps?.complete ?? (fixture ? completeSyntheticHarvest : undefined);
  const complete = injected ?? completeJson;
  const gather = opts.deps?.gather ?? gatherDocumentText;

  // Fail fast and identically to the other AI services, before doing the
  // genuinely expensive work of extracting PDF text. (A test that injects its
  // own `complete` has no use for a key.)
  if (!injected && !isAiAvailable()) throw new AiUnavailableError();

  const docRow = await tdb.get<{ brand_id: number | null; molecule_id: number | null }>(
    "SELECT brand_id, molecule_id FROM documents WHERE id = ?", [documentId],
  );
  const brandId = docRow?.brand_id ?? null;
  const moleculeId = docRow?.molecule_id ?? null;

  const text: DocumentText = await gather(tdb, tenantId, documentId, {
    includeAssets: opts.includeAssets !== false,
    maxChars: GATHER_MAX_CHARS,
    maxPagesPerAsset: GATHER_MAX_PAGES,
  });

  const piRows = await loadPiSections(tdb, brandId);
  const piOptions: PiSectionOption[] = piRows.map(({ content: _c, ...o }) => o);

  const empty = (extra: Partial<HarvestResult> = {}): HarvestResult => ({
    document_id: documentId,
    proposals: [],
    assets_scanned: text.assetsScanned,
    assets_skipped: text.assetsSkipped,
    model_unparseable: false,
    brand_id: brandId,
    molecule_id: moleculeId,
    pi_options: piOptions,
    chunks_read: 0,
    truncated: false,
    ...extra,
  });

  if (!text.combined.trim()) return empty();

  const chunks = chunkSegments(text.segments).slice(0, MAX_CHUNKS);
  const maxProposals = opts.maxProposals ?? DEFAULT_MAX_PROPOSALS;
  const seen = new Set<string>();
  const proposals: HarvestedClaimProposal[] = [];
  let failedChunks = 0;
  let truncated = false;

  const blank = (): Pick<HarvestedClaimProposal,
    "source_page" | "source_asset_id" | "source_location" | "pi_suggestions" | "pairing_suggestions" | "batch_pair_candidates"> => ({
    source_page: null, source_asset_id: null, source_location: null,
    pi_suggestions: [], pairing_suggestions: [], batch_pair_candidates: [],
  });

  for (let c = 0; c < chunks.length && !truncated; c++) {
    let result: LlmCallResult<Record<string, unknown>[]>;
    try {
      result = await complete<Record<string, unknown>[]>({
        system: SYSTEM_PROMPT,
        prompt: `Document text follows. Markers like [TITLE], [DESCRIPTION:x] and [ASSET:3 p2] indicate where each part came from; ignore them when quoting.\n\n${chunks[c]}`,
        parse: tryParseJsonArray,
        fallback: [],
        label: `claims-harvest:${documentId}:${c + 1}/${chunks.length}`,
        maxTokens: 4096,
      });
    } catch (err) {
      // CMS-278: a provider failure (quota, 429, 5xx, bad key, network) is the
      // same 503 ai_unavailable as a missing key. The provider's message and
      // request id are logged here and never reach the client.
      if (err instanceof AiUnavailableError) throw err;
      const e = err as { message?: string; status?: number; requestID?: string };
      logger.error(
        { err: e.message, status: e.status, requestId: e.requestID, documentId, tenantId },
        "claims-harvest: AI provider call failed",
      );
      throw new AiUnavailableError(AI_PROVIDER_UNAVAILABLE_MESSAGE);
    }
    if (!result.parsed) failedChunks++;

    for (const raw of result.value) {
      const claimText = asString(raw.claim_text, 2000);
      if (!claimText) continue;
      const key = normalizeForCompare(claimText);
      if (!key || seen.has(key)) continue; // the model repeats itself, across chunks too
      seen.add(key);
      proposals.push({
        claim_text: claimText,
        claim_type: coerceClaimType(raw.claim_type),
        source_excerpt: asString(raw.source_excerpt, 600),
        confidence: coerceConfidence(raw.confidence),
        already_in_library: false,
        existing_claim_id: null,
        ...blank(),
      });
      if (proposals.length >= maxProposals) { truncated = true; break; }
    }
  }
  // Fewer chunks read than the text held, or segments dropped at the gather cap.
  if (chunkSegments(text.segments).length > MAX_CHUNKS) truncated = true;

  // Flag proposals that already exist, so a reviewer is not invited to create a
  // duplicate of a claim the library already holds. Compared on normalised
  // text; an exact-ish match is all that is claimed here, and the flag is
  // advisory — accepting a flagged proposal is still allowed, because the
  // reviewer may be looking at a genuinely different claim that happens to
  // normalise the same way.
  if (proposals.length > 0) {
    const existing = await tdb.all<{ id: number; claim_text: string }>(
      "SELECT id, claim_text FROM claims",
    );
    const byNorm = new Map<string, number>();
    for (const c of existing) {
      const k = normalizeForCompare(c.claim_text);
      if (k && !byNorm.has(k)) byNorm.set(k, c.id);
    }
    for (const p of proposals) {
      const hit = byNorm.get(normalizeForCompare(p.claim_text));
      if (hit != null) {
        p.already_in_library = true;
        p.existing_claim_id = hit;
      }
    }

    // Harvest extension: source page, PI sections, safety pairings.
    const safetyIdx = proposals.flatMap((p, i) => (p.claim_type === "safety" ? [i] : []));
    const libraryPairings = proposals.some((p) => p.claim_type === "efficacy")
      ? await suggestSafetyPairings(tdb, brandId)
      : [];
    proposals.forEach((p, i) => {
      const loc = locateSource(p.claim_text, p.source_excerpt, text.segments);
      p.source_page = loc.page;
      p.source_asset_id = loc.asset_id;
      p.source_location = loc.location;
      p.pi_suggestions = suggestPiSections(p.claim_text, p.claim_type, piRows);
      if (p.claim_type === "efficacy") {
        p.pairing_suggestions = libraryPairings;
        p.batch_pair_candidates = safetyIdx;
      }
    });
  }

  logger.info(
    { documentId, proposals: proposals.length, chunks: chunks.length, failedChunks, truncated },
    "claims harvest completed",
  );

  return empty({
    proposals,
    model_unparseable: chunks.length > 0 && failedChunks === chunks.length,
    chunks_read: chunks.length,
    truncated,
  });
}

export class HarvestAcceptError extends Error {}

export interface AcceptHarvestedClaimInput {
  claimText: string;
  claimType: string;
  brandId?: number | null;
  moleculeId?: number | null;
  indicationId?: number | null;
  /** Optional at accept time — see createClaimDraft's doc comment for why a
   *  harvested claim may legitimately start with no PI link. */
  piLinks?: ClaimPiLinkInput[];
  /** Approved opposite-type claims to pair with. Validated by the caller with
   *  validatePairedClaims; written through the same writeClaimRelations. */
  pairedClaimIds?: number[];
  /** Free text recorded on the provenance reference, e.g. "harvested from p.4".
   *  Defaults to "harvested from". */
  sourceLabel?: string | null;
  /** The document the claim was harvested from, linked so the provenance of
   *  the claim is recoverable. Never auto-linked as a document_claims row: the
   *  claim is a DRAFT and document_claims may only hold approved claims. */
  sourceDocumentId?: number | null;
}

/**
 * Turn an accepted proposal into a real claim.
 *
 * ALWAYS a draft, and there is no parameter that changes that — it goes
 * through createClaimDraft, the same function POST /api/admin/claims uses, and
 * approval_status is not something either caller can set. A harvested claim
 * then faces the identical submit and approve routes, with their identical
 * gates (at least one PI section link to submit; a paired safety claim for an
 * efficacy claim; re-authentication and a snapshotted approver to approve).
 *
 * Nothing about a harvested claim is marked as special downstream, because
 * downstream it is not special: it is a claim a human chose to create, from
 * text a model suggested, and it earns its approval the same way as any other.
 */
export async function acceptHarvestedClaim(
  tdb: TenantDb,
  input: AcceptHarvestedClaimInput,
  userId: number,
): Promise<number> {
  const claimText = input.claimText.trim();
  if (!claimText) throw new HarvestAcceptError("claim_text is required");
  if (!(CLAIM_TYPES as readonly string[]).includes(input.claimType)) {
    throw new HarvestAcceptError("invalid claim_type");
  }

  // Every foreign id is existence-checked through the TENANT-SCOPED db before
  // it is written.
  //
  // This is not belt and braces. The tenantDb wrapper injects a tenant_id
  // predicate into SELECTs and a tenant_id VALUE into INSERTs — it does NOT
  // verify that the FK values inside an INSERT belong to that tenant. Without
  // these checks, tenant B could attach tenant A's pi_section to its own
  // claim, or point a claim's provenance at tenant A's document, and the
  // database would accept both. Tests caught exactly that; this is the same
  // thing routes/admin/claims.ts's validatePiSectionLinks does for the manual
  // creation path, and the harvest path needs it for the same reason.
  const brandId = input.brandId ?? null;
  const moleculeId = input.moleculeId ?? null;
  const indicationId = input.indicationId ?? null;
  // CMS-278: brand / molecule / indication scope is checked by assertClaimScope
  // inside createClaimDraft, the same check POST /api/admin/claims gets. The
  // PI-section rule (tenant, same brand) is the one the manual and batch paths use.
  const piLinks = input.piLinks ?? [];
  const piCheck = await validatePiSectionLinksForBrand(tdb, brandId, piLinks);
  if (!piCheck.ok) throw new HarvestAcceptError(piCheck.error);
  if (input.sourceDocumentId != null) {
    const doc = await tdb.get<{ id: number }>(
      "SELECT id FROM documents WHERE id = ?", [input.sourceDocumentId],
    );
    if (!doc) throw new HarvestAcceptError("source document not found");
  }

  const claimId = await createClaimDraft(tdb, {
    claimText,
    claimType: input.claimType,
    brandId,
    moleculeId,
    indicationId,
    piLinks,
    pairedClaimIds: input.pairedClaimIds ?? [],
  }, userId);

  // Provenance: record the document the text came from as a claim reference.
  // claim_references already exists for exactly this ("which material
  // substantiates or sources this claim") and is managed on claims in any
  // status, so no new storage is needed.
  if (input.sourceDocumentId != null) {
    await tdb.run(
      `INSERT INTO claim_references (claim_id, ref_type, ref_document_id, version_label, sort_order)
       VALUES (?, 'document', ?, ?, 0)`,
      [claimId, input.sourceDocumentId, (input.sourceLabel ?? "harvested from").slice(0, 120)],
    );
  }

  return claimId;
}
