// ---------------------------------------------------------------------------
// Advanced Claims Library (Roadmap #25) — text variations, country/language
// localizations, indication linkage.
//
// Scope note, because the roadmap line is misleading: the claim LIFECYCLE
// (draft -> under_review -> approved -> withdrawn, with re-authentication,
// snapshotted approver identity and the needs_re_review cascade) already
// exists in routes/admin/claims.ts and is NOT touched by this module. See
// pg-migrations/071_advanced_claims_library.sql for the full reasoning.
//
// Everything here takes a TenantDb, so every statement is automatically
// tenant-scoped by the wrapper — there is no tenant_id predicate written by
// hand in this file, and there must not be one.
// ---------------------------------------------------------------------------
import type { TenantDb } from "../db/pg/tenantDb.js";
import { canonicalCountrySql } from "../lib/countryCodes.js";

/**
 * Product-policy violations that callers turn into a 400 with the message
 * shown verbatim to the user. Mirrors RelationalReferenceValidationError's
 * role in services/relationalReferenceData.ts: a sentence a human can act on,
 * not a constraint name.
 */
export class ClaimLibraryValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaimLibraryValidationError";
  }
}

/**
 * Roles allowed to WRITE to the approvable libraries (claims, and by the same
 * rule text assets). Reads are deliberately open to any authenticated tenant
 * user — see routes/admin/claims.ts's header for that policy.
 *
 * Defined here rather than repeated per route file because three surfaces now
 * need it: the Claims Library, the Text Assets library, and AI claims
 * harvesting, which creates claims from outside /api/admin entirely. A third
 * copy of the same query would be the point at which they start to drift.
 */
export const CLAIMS_LIBRARY_WRITE_ROLE_SLUGS = ["tenant-admin", "medical-reviewer"];

export async function hasClaimsLibraryWriteRole(tdb: TenantDb, userId: number): Promise<boolean> {
  const rows = await tdb.all<{ slug: string }>(
    `SELECT r.slug FROM user_roles ur
       JOIN roles r ON r.id = ur.role_id
      WHERE ur.user_id = ?`,
    [userId],
  );
  return rows.some((r) => CLAIMS_LIBRARY_WRITE_ROLE_SLUGS.includes(r.slug));
}

// ---------------------------------------------------------------------------
// Claim creation
// ---------------------------------------------------------------------------
//
// Moved here from routes/admin/claims.ts (where writeRelations lived inline)
// so that there is exactly ONE way a claim row comes into existence. Roadmap
// #29's AI harvesting creates claims too, and a second INSERT with its own
// idea of the default status would be the exact bug that feature must not
// have: a harvested claim has to be an ordinary draft claim, indistinguishable
// downstream from a hand-written one.
//
// Note what is NOT a parameter: approval_status. Every claim starts in 'draft'
// by the column default, and nothing here can override it.

export interface ClaimPiLinkInput {
  pi_section_id: number;
  page_reference?: string | null;
}

/**
 * Replace-strategy write of a claim's PI-section links and safety pairings.
 *
 * Migration 052: claim_pi_sections holds BOTH the library-level row
 * (document_id IS NULL) and a per-document mirror row used for Where-Used
 * tracking. The delete below must only touch the library-level rows it owns,
 * or saving a claim would wipe out other documents' mirror rows as a side
 * effect.
 *
 * Takes a TenantDb bound to the caller's transaction so the writes commit
 * atomically with the claim row.
 */
export async function writeClaimRelations(
  tdb: TenantDb,
  claimId: number,
  claimType: string,
  piLinks: ClaimPiLinkInput[],
  pairedIds: number[],
): Promise<void> {
  await tdb.run("DELETE FROM claim_pi_sections WHERE claim_id = ? AND document_id IS NULL", [claimId]);
  for (const link of piLinks) {
    await tdb.run(
      "INSERT INTO claim_pi_sections (claim_id, pi_section_id, page_reference) VALUES (?, ?, ?)",
      [claimId, link.pi_section_id, link.page_reference ?? null],
    );
  }
  // Canonical pairing direction: efficacy_claim_id, safety_claim_id.
  await tdb.run(
    "DELETE FROM claim_pairings WHERE efficacy_claim_id = ? OR safety_claim_id = ?",
    [claimId, claimId],
  );
  for (const otherId of pairedIds) {
    const [effId, safId] = claimType === "efficacy" ? [claimId, otherId] : [otherId, claimId];
    await tdb.run(
      "INSERT INTO claim_pairings (efficacy_claim_id, safety_claim_id) VALUES (?, ?)",
      [effId, safId],
    );
  }
}

// ---------------------------------------------------------------------------
// Shared validation + submit gate
//
// These three functions were private to routes/admin/claims.ts. The Harvest
// extension creates, pairs and submits claims in bulk from outside /api/admin,
// and a second copy of "what makes a pairing or a submit legal" is exactly how
// the two paths would drift apart. The routes now call these; the rules and the
// error strings are unchanged.
// ---------------------------------------------------------------------------

export type ClaimValidation = { ok: true } | { ok: false; error: string };

/**
 * paired_claim_ids: same tenant, exist, opposite type, approved, same brand.
 * CMS-177: the brand check is null-tolerant both ways — a claim with no brand
 * (global) can pair with any brand; two branded claims must match.
 */
export async function validatePairedClaims(
  tdb: TenantDb,
  claimType: string,
  claimBrandId: number | null,
  pairedIds: number[],
): Promise<ClaimValidation> {
  if (pairedIds.length === 0) return { ok: true };
  if (claimType !== "efficacy" && claimType !== "safety") {
    return { ok: false, error: "paired_claim_ids only valid for efficacy/safety claims" };
  }
  const required = claimType === "efficacy" ? "safety" : "efficacy";
  if (!pairedIds.every(isDbIntId)) return { ok: false, error: "one or more paired_claim_ids not found" }; // CMS-276
  const placeholders = pairedIds.map(() => "?").join(",");
  const rows = await tdb.all<{ id: number; claim_type: string; approval_status: string; brand_id: number | null }>(
    `SELECT id, claim_type, approval_status, brand_id FROM claims WHERE id IN (${placeholders})`,
    pairedIds,
  );
  if (rows.length !== pairedIds.length) return { ok: false, error: "one or more paired_claim_ids not found" };
  for (const r of rows) {
    if (r.claim_type !== required) {
      return { ok: false, error: `paired_claim_id ${r.id} must be of type '${required}', got '${r.claim_type}'` };
    }
    if (r.approval_status !== "approved") {
      return { ok: false, error: `paired_claim_id ${r.id} must be approved (currently '${r.approval_status}')` };
    }
    if (claimBrandId != null && r.brand_id != null && r.brand_id !== claimBrandId) {
      return { ok: false, error: `paired_claim_id ${r.id} belongs to a different brand` };
    }
  }
  return { ok: true };
}

/**
 * pi_section_links: sections exist in the tenant and belong to the same brand
 * as the claim (same null-tolerant rule as validatePairedClaims).
 */
export async function validatePiSectionLinksForBrand(
  tdb: TenantDb,
  claimBrandId: number | null,
  piLinks: Array<{ pi_section_id: number; page_reference?: string | null }>,
): Promise<ClaimValidation> {
  if (piLinks.length === 0) return { ok: true };
  const placeholders = piLinks.map(() => "?").join(",");
  const ids = piLinks.map((l) => l.pi_section_id);
  if (!ids.every(isDbIntId)) return { ok: false, error: "one or more pi_section_id not found" }; // CMS-276
  const rows = await tdb.all<{ id: number; brand_id: number | null }>(
    `SELECT ps.id, pd.brand_id
       FROM pi_sections ps
       JOIN pi_documents pd ON pd.id = ps.pi_document_id
      WHERE ps.id IN (${placeholders})`,
    ids,
  );
  if (rows.length !== new Set(ids).size) return { ok: false, error: "one or more pi_section_id not found" };
  for (const r of rows) {
    if (claimBrandId != null && r.brand_id != null && r.brand_id !== claimBrandId) {
      return { ok: false, error: `pi_section_id ${r.id} belongs to a different brand` };
    }
  }
  return { ok: true };
}

export type SubmitClaimResult =
  | { ok: true; approval_status: "under_review" }
  | { ok: false; status: 404 | 409 | 400; error: string };

/**
 * draft -> under_review, behind the two gates every claim faces:
 *   - at least one library-level PI section link;
 *   - an efficacy claim needs at least one paired safety claim (PhRMA Code §6).
 * Safety claims may stand alone, mirroring the Fair Balance validator.
 */
export async function submitClaimForReview(tdb: TenantDb, claimId: number): Promise<SubmitClaimResult> {
  const claim = await tdb.get<{ id: number; claim_type: string; approval_status: string }>(
    "SELECT id, claim_type, approval_status FROM claims WHERE id = ?", [claimId],
  );
  if (!claim) return { ok: false, status: 404, error: "not_found" };
  if (claim.approval_status !== "draft") {
    return { ok: false, status: 409, error: `Cannot submit claim in ${claim.approval_status} status` };
  }
  const links = await tdb.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM claim_pi_sections WHERE claim_id = ? AND document_id IS NULL", [claimId],
  );
  if (!links || Number(links.n) === 0) {
    return { ok: false, status: 400, error: "at least one PI section link required to submit" };
  }
  if (claim.claim_type === "efficacy") {
    const pairs = await tdb.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM claim_pairings WHERE efficacy_claim_id = ?", [claimId],
    );
    if (!pairs || Number(pairs.n) === 0) {
      return { ok: false, status: 400, error: "efficacy claim must have at least one paired safety claim" };
    }
  }
  await tdb.run(
    "UPDATE claims SET approval_status = 'under_review', updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    [claimId],
  );
  return { ok: true, approval_status: "under_review" };
}

export interface CreateClaimDraftInput {
  name?: string | null;
  claimText: string;
  claimType: string;
  brandId?: number | null;
  moleculeId?: number | null;
  indicationId?: number | null;
  piLinks?: ClaimPiLinkInput[];
  pairedClaimIds?: number[];
  textVariations?: string[];
}

/**
 * Insert a claim and its relations. ALWAYS lands in 'draft'.
 *
 * Callers are responsible for their own authorization and for the
 * business-rule validation their surface requires — POST /api/admin/claims
 * demands at least one PI section link before it will create a claim at all,
 * whereas AI harvesting does not, because a harvested claim's substantiation
 * is not known at the moment the text is proposed.
 *
 * That difference is deliberate and costs nothing in rigour: the EXISTING
 * submit gate (POST /api/admin/claims/:id/submit) already refuses to move a
 * claim out of draft without at least one claim_pi_sections row, and it is
 * untouched by this work. So a harvested claim with no PI link is a legal
 * draft that literally cannot progress until a human substantiates it — which
 * is the correct behaviour, and is enforced by the same code path that
 * enforces it for every other claim rather than by a special case.
 */
export async function createClaimDraft(
  tdb: TenantDb,
  input: CreateClaimDraftInput,
  userId: number,
): Promise<number> {
  const claimText = input.claimText.trim();
  if (!claimText) throw new ClaimLibraryValidationError("claim_text is required.");
  await assertClaimScope(tdb, {
    brandId: input.brandId ?? null,
    moleculeId: input.moleculeId ?? null,
    indicationId: input.indicationId ?? null,
  });

  const r = await tdb.run(
    `INSERT INTO claims (name, claim_text, claim_type, brand_id, molecule_id, indication_id, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      input.name ?? null,
      claimText,
      input.claimType,
      input.brandId ?? null,
      input.moleculeId ?? null,
      input.indicationId ?? null,
      userId,
    ],
  );
  const claimId = Number(r.lastInsertRowid);
  await writeClaimRelations(
    tdb, claimId, input.claimType, input.piLinks ?? [], input.pairedClaimIds ?? [],
  );
  if (input.textVariations && input.textVariations.length > 0) {
    await replaceClaimTextVariations(tdb, claimId, input.textVariations);
  }
  return claimId;
}

// ---------------------------------------------------------------------------
// Text variations
// ---------------------------------------------------------------------------

/**
 * Roadmap #25's "9 per claim". Enforced here rather than as a DB constraint —
 * see the migration header for why. Exported so the route, the tests and any
 * future importer all assert against one number.
 */
export const MAX_CLAIM_TEXT_VARIATIONS = 9;

export interface ClaimTextVariation {
  id: number;
  claim_id: number;
  variant_text: string;
  order_index: number;
  created_at: string;
}

export async function listClaimTextVariations(
  tdb: TenantDb,
  claimId: number,
): Promise<ClaimTextVariation[]> {
  return tdb.all<ClaimTextVariation>(
    `SELECT id, claim_id, variant_text, order_index, created_at
       FROM claim_text_variations
      WHERE claim_id = ?
      ORDER BY order_index, id`,
    [claimId],
  );
}

/**
 * Replace-strategy write, matching how routes/admin/claims.ts's writeRelations
 * already handles pi_section_links and paired_claim_ids: the client sends the
 * full desired list, we delete and re-insert. Keeps order_index dense and
 * contiguous (0..n-1) so the UNIQUE (claim_id, order_index) constraint holds
 * and the display order is the array order the caller sent.
 *
 * MUST be called with a TenantDb bound to the caller's transaction so the
 * delete and the inserts commit together.
 */
export async function replaceClaimTextVariations(
  tdb: TenantDb,
  claimId: number,
  variantTexts: string[],
): Promise<void> {
  const cleaned = variantTexts
    .map((t) => (typeof t === "string" ? t.trim() : ""))
    .filter((t) => t.length > 0);

  if (cleaned.length > MAX_CLAIM_TEXT_VARIATIONS) {
    throw new ClaimLibraryValidationError(
      `A claim may have at most ${MAX_CLAIM_TEXT_VARIATIONS} text variations; ` +
        `this save would create ${cleaned.length}.`,
    );
  }

  await tdb.run("DELETE FROM claim_text_variations WHERE claim_id = ?", [claimId]);
  for (let i = 0; i < cleaned.length; i++) {
    await tdb.run(
      "INSERT INTO claim_text_variations (claim_id, variant_text, order_index) VALUES (?, ?, ?)",
      [claimId, cleaned[i], i],
    );
  }
}

// ---------------------------------------------------------------------------
// Localizations
// ---------------------------------------------------------------------------

export type ClaimLocalizationStatus = "draft" | "under_review" | "approved" | "withdrawn";

export interface ClaimLocalization {
  id: number;
  claim_id: number;
  target_language_code: string;
  target_language_label: string;
  target_country_code: string;
  localized_text: string;
  approval_status: ClaimLocalizationStatus;
  approved_at: string | null;
  approved_by: number | null;
  withdrawn_at: string | null;
  withdrawn_by: number | null;
  withdrawn_reason: string | null;
  source_version_at_localization: number;
  requires_update: boolean;
  update_reason: string | null;
  created_by: number;
  created_at: string;
  updated_at: string;
}

export async function listClaimLocalizations(
  tdb: TenantDb,
  claimId: number,
): Promise<ClaimLocalization[]> {
  return tdb.all<ClaimLocalization>(
    `SELECT * FROM claim_localizations
      WHERE claim_id = ?
      ORDER BY target_country_code, target_language_code, id`,
    [claimId],
  );
}

export interface CreateClaimLocalizationInput {
  targetLanguageCode: string;
  targetLanguageLabel: string;
  targetCountryCode: string;
  localizedText: string;
}

/**
 * Create a localized version of a claim.
 *
 * The localization ALWAYS starts at 'draft', regardless of the source claim's
 * status. This is the load-bearing rule of the whole feature: a claim approved
 * in the US is not thereby approved in Brazil, so an approved source must
 * never seed an approved localization. There is deliberately no code path,
 * parameter or override that lets a caller create one in any other status.
 */
export async function createClaimLocalization(
  tdb: TenantDb,
  claimId: number,
  input: CreateClaimLocalizationInput,
  userId: number,
): Promise<number> {
  const languageCode = input.targetLanguageCode.trim();
  const countryCode = input.targetCountryCode.trim().toUpperCase();
  const localizedText = input.localizedText.trim();
  const languageLabel = input.targetLanguageLabel.trim();

  if (!languageCode) throw new ClaimLibraryValidationError("target_language_code is required.");
  if (!countryCode) throw new ClaimLibraryValidationError("target_country_code is required.");
  if (!localizedText) throw new ClaimLibraryValidationError("localized_text is required.");

  const claim = await tdb.get<{ id: number; version: number }>(
    "SELECT id, version FROM claims WHERE id = ?",
    [claimId],
  );
  if (!claim) throw new ClaimLibraryValidationError("Claim not found.");

  // M13 — "IN" and "IND" are one country: no second localization under the other spelling.
  const existing = await tdb.get<{ id: number }>(
    `SELECT id FROM claim_localizations
      WHERE claim_id = ? AND target_language_code = ?
        AND ${canonicalCountrySql("target_country_code")} = ${canonicalCountrySql("?")}`,
    [claimId, languageCode, countryCode],
  );
  if (existing) {
    throw new ClaimLibraryValidationError(
      `This claim already has a ${languageCode} localization for ${countryCode}.`,
    );
  }

  const r = await tdb.run(
    `INSERT INTO claim_localizations
       (claim_id, target_language_code, target_language_label, target_country_code,
        localized_text, approval_status, source_version_at_localization, created_by)
     VALUES (?, ?, ?, ?, ?, 'draft', ?, ?)`,
    [claimId, languageCode, languageLabel || languageCode, countryCode,
     localizedText, claim.version, userId],
  );
  return Number(r.lastInsertRowid);
}

/** Edit the text of a localization. Only mutable while it is not yet decided —
 *  the same immutability rule routes/admin/claims.ts applies to claims. */
export async function updateClaimLocalizationText(
  tdb: TenantDb,
  localizationId: number,
  localizedText: string,
): Promise<void> {
  const loc = await tdb.get<{ id: number; approval_status: string }>(
    "SELECT id, approval_status FROM claim_localizations WHERE id = ?",
    [localizationId],
  );
  if (!loc) throw new ClaimLibraryValidationError("Localization not found.");
  if (loc.approval_status !== "draft" && loc.approval_status !== "under_review") {
    throw new ClaimLibraryValidationError(
      `Cannot edit a localization in ${loc.approval_status} status.`,
    );
  }
  const text = localizedText.trim();
  if (!text) throw new ClaimLibraryValidationError("localized_text is required.");
  // Editing clears the drift flag: somebody has now looked at it (same rule
  // as updateTextAssetLocalization).
  await tdb.run(
    `UPDATE claim_localizations
        SET localized_text = ?, requires_update = false, update_reason = NULL, updated_at = NOW()
      WHERE id = ?`,
    [text, localizationId],
  );
}

/**
 * FLAG every localization of a claim whose source moved on (text or variations
 * edited, or the claim withdrawn): migration 071's requires_update. A flag
 * only, no text is rewritten; mirrors flagLocalizationsForSourceUpdate in
 * textAssets.ts (CMS-274 D274-2).
 */
export async function flagClaimLocalizationsForSourceUpdate(
  tdb: TenantDb,
  claimId: number,
  updateReason: string,
): Promise<number> {
  const r = await tdb.run(
    `UPDATE claim_localizations
        SET requires_update = true, update_reason = ?, updated_at = NOW()
      WHERE claim_id = ?`,
    [updateReason, claimId],
  );
  return r.changes;
}

/**
 * The localization's own lifecycle transitions. Same status vocabulary and
 * same legal moves as the source claim's, evaluated against the
 * localization's OWN current status; the source's status is read only to
 * refuse approving while the source itself is not approved.
 */
const LOCALIZATION_TRANSITIONS: Record<string, ClaimLocalizationStatus[]> = {
  draft: ["under_review"],
  under_review: ["approved", "draft"],
  approved: ["withdrawn"],
  withdrawn: [],
};

export async function transitionClaimLocalization(
  tdb: TenantDb,
  localizationId: number,
  to: ClaimLocalizationStatus,
  userId: number,
  reason?: string,
): Promise<ClaimLocalization> {
  const loc = await tdb.get<ClaimLocalization>(
    "SELECT * FROM claim_localizations WHERE id = ?",
    [localizationId],
  );
  if (!loc) throw new ClaimLibraryValidationError("Localization not found.");

  const allowed = LOCALIZATION_TRANSITIONS[loc.approval_status] ?? [];
  if (!allowed.includes(to)) {
    throw new ClaimLibraryValidationError(
      `Cannot move a localization from ${loc.approval_status} to ${to}.`,
    );
  }
  if (to === "withdrawn" && !(reason ?? "").trim()) {
    throw new ClaimLibraryValidationError("A reason is required to withdraw a localization.");
  }

  if (to === "approved") {
    // The one place the source is read (CMS-274 D274-3): a market version of a
    // claim that is not itself approved has nothing approved to translate.
    const source = await tdb.get<{ approval_status: string }>(
      "SELECT approval_status FROM claims WHERE id = ?", [loc.claim_id],
    );
    if (source?.approval_status !== "approved") {
      throw new ClaimLibraryValidationError(
        `Cannot approve a localization while its source claim is ${source?.approval_status ?? "missing"}. Approve the source claim first.`,
      );
    }
    await tdb.run(
      `UPDATE claim_localizations
          SET approval_status = 'approved', approved_at = NOW(), approved_by = ?,
              updated_at = NOW()
        WHERE id = ? AND approval_status = 'under_review'`,
      [userId, localizationId],
    );
  } else if (to === "withdrawn") {
    await tdb.run(
      `UPDATE claim_localizations
          SET approval_status = 'withdrawn', withdrawn_at = NOW(), withdrawn_by = ?,
              withdrawn_reason = ?, updated_at = NOW()
        WHERE id = ? AND approval_status = 'approved'`,
      [userId, (reason ?? "").trim(), localizationId],
    );
  } else {
    await tdb.run(
      "UPDATE claim_localizations SET approval_status = ?, updated_at = NOW() WHERE id = ?",
      [to, localizationId],
    );
  }

  return (await tdb.get<ClaimLocalization>(
    "SELECT * FROM claim_localizations WHERE id = ?",
    [localizationId],
  ))!;
}

// ---------------------------------------------------------------------------
// Indication linkage
// ---------------------------------------------------------------------------

/**
 * A claim's indication must belong to the claim's own molecule.
 *
 * `indications` is molecule-scoped by its own UNIQUE (tenant_id, molecule_id,
 * code), so the check is a single lookup. Mirrors the shape of
 * validateRelationalSelection's "The selected Brand does not belong to the
 * selected Molecule." rule in services/relationalReferenceData.ts, including
 * throwing a user-readable sentence rather than returning a boolean.
 *
 * Null-handling, stated explicitly because it is the part that is easy to get
 * wrong: a NULL indication is always fine (the claim is not
 * indication-specific). A non-NULL indication on a claim with NO molecule is
 * REJECTED — an indication only means anything relative to a molecule, so
 * accepting one here would record a link that cannot be validated now or
 * later. That is stricter than the document-level chain, which tolerates a
 * missing intermediate level because an Object Type may legitimately not
 * define that picker; a claim has no such excuse.
 */
/**
 * CMS-276: a usable row id, i.e. a positive integer within a Postgres
 * `integer` (2147483647). Anything else is "not found" for the caller; handed
 * to the database it would be a 500 carrying the Postgres error text.
 */
export function isDbIntId(v: unknown): v is number {
  return Number.isInteger(v) && (v as number) > 0 && (v as number) <= 2147483647;
}

export async function assertIndicationMatchesMolecule(
  tdb: TenantDb,
  indicationId: number | null,
  moleculeId: number | null,
): Promise<void> {
  if (indicationId == null) return;
  if (!isDbIntId(indicationId)) {
    throw new ClaimLibraryValidationError("Please select a valid Indication.");
  }

  const indication = await tdb.get<{ id: number; molecule_id: number; is_active: number }>(
    "SELECT id, molecule_id, is_active FROM indications WHERE id = ?",
    [indicationId],
  );
  if (!indication) {
    throw new ClaimLibraryValidationError("Please select a valid Indication.");
  }
  if (indication.is_active !== 1) {
    throw new ClaimLibraryValidationError("The selected Indication is not active.");
  }
  if (moleculeId == null) {
    throw new ClaimLibraryValidationError(
      "A claim must name a Molecule before it can be linked to an Indication.",
    );
  }
  if (indication.molecule_id !== moleculeId) {
    throw new ClaimLibraryValidationError(
      "The selected Indication does not belong to the selected Molecule.",
    );
  }
}

export interface ClaimScope {
  brandId: number | null;
  moleculeId: number | null;
  indicationId: number | null;
}

/**
 * CMS-274/278: the ONE product-scope check for a claim (Molecule -> Brand,
 * Molecule -> Indication), used by every create path (via createClaimDraft:
 * Claims Library, harvest accept, harvest batch) and by PUT /claims/:id.
 *
 *   - brand exists in this tenant;
 *   - molecule exists in this tenant;
 *   - brand belongs to the molecule when both are given;
 *   - indication: assertIndicationMatchesMolecule.
 *
 * Existence only, not status, like the indication FK check. Claims carry no
 * therapy area, so the Therapy -> Molecule link is not checked here.
 *
 * `previous` (edit path): a rule is only checked when one of its ids is being
 * set or changed, so a claim whose stored scope is already inconsistent can
 * still be edited when its scope is left alone.
 */
export async function assertClaimScope(
  tdb: TenantDb,
  next: ClaimScope,
  previous?: ClaimScope,
): Promise<void> {
  const num = (v: unknown) => (v == null ? null : Number(v));
  const brandId = num(next.brandId);
  const moleculeId = num(next.moleculeId);
  const indicationId = num(next.indicationId);
  const brandChanged = !previous || num(previous.brandId) !== brandId;
  const moleculeChanged = !previous || num(previous.moleculeId) !== moleculeId;
  const indicationChanged = !previous || num(previous.indicationId) !== indicationId;

  // A non-integer or out-of-range id (e.g. Number("abc"), 99999999999) is "not
  // found", not a database error (CMS-276).
  const brand = brandId != null && (brandChanged || moleculeChanged) && isDbIntId(brandId)
    ? await tdb.get<{ molecule_id: number | null }>("SELECT molecule_id FROM brands WHERE id = ?", [brandId])
    : undefined;
  if (brandId != null && (brandChanged || moleculeChanged) && !brand) {
    throw new ClaimLibraryValidationError("Please select a valid Brand.");
  }
  if (moleculeId != null && moleculeChanged) {
    if (!isDbIntId(moleculeId) || !(await tdb.get("SELECT id FROM molecules WHERE id = ?", [moleculeId]))) {
      throw new ClaimLibraryValidationError("Please select a valid Molecule.");
    }
  }
  // A brand that has a molecule of its own (the brand form requires one) is held to it. A brand stored without one gives
  // nothing to compare the claim's molecule with.
  if (brand && brand.molecule_id != null && moleculeId != null && brand.molecule_id !== moleculeId) {
    throw new ClaimLibraryValidationError("The selected Brand does not belong to the selected Molecule.");
  }
  if (indicationChanged || moleculeChanged) {
    await assertIndicationMatchesMolecule(tdb, indicationId, moleculeId);
  }
}

/** Denormalised indication label for claim reads. */
export async function loadClaimIndication(
  tdb: TenantDb,
  claimId: number,
): Promise<{ indication_id: number | null; indication_code: string | null; indication_label: string | null }> {
  const row = await tdb.get<{
    indication_id: number | null; indication_code: string | null; indication_label: string | null;
  }>(
    `SELECT c.indication_id,
            (SELECT code  FROM indications i WHERE i.id = c.indication_id) AS indication_code,
            (SELECT label FROM indications i WHERE i.id = c.indication_id) AS indication_label
       FROM claims c WHERE c.id = ?`,
    [claimId],
  );
  return row ?? { indication_id: null, indication_code: null, indication_label: null };
}
