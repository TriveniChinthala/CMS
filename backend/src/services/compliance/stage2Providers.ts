/**
 * Stage 2 Providers: PI Document & Sections, Claims Library, Brand Design Guidelines.
 *
 * Implements context collection for the first 3 core providers:
 * 1. pi_document (Prescribing Information label and 5 canonical sections IND, CON, DOS, WAR, ADV)
 * 2. claims_library (approved claims, trial references, and Fair Balance pairings)
 * 3. brand_design_guidelines (typography, palette, margins, safety area %, disclaimers)
 *
 * Adheres strictly to:
 * - Four-state Provider Contract: configured, partially_configured, not_configured, feature_unavailable
 * - Safe table detection via checkTablesExist
 * - Two-tier PI section resolution rule from cms_technical_mapping.md Section 3
 * - Direct service/database access (no HTTP routes)
 */

import type { TenantDb } from "../../db/pg/tenantDb.js";
import {
  type ProviderResult,
  type ProviderStatus,
  checkTablesExist,
  makeConfiguredResult,
  makePartiallyConfiguredResult,
  makeNotConfiguredResult,
  makeFeatureUnavailableResult,
} from "./providerContract.js";
import { getBrandGuidelines, type BrandDesignGuidelinesRow } from "../brandDesignGuidelines.js";
import {
  fetchAssets, fetchBrandVoice, fetchBriefsAndCampaigns, fetchDocumentMetadata,
  fetchLifecycle, fetchPersonas, fetchPublishingChannels, fetchRegulatory, fetchTerminology,
} from "./stage3Providers.js";

// Canonical section codes required by Pre-MLR checks
export const REQUIRED_PI_SECTION_CODES = ["IND", "CON", "DOS", "WAR", "ADV"] as const;
export type PiSectionCode = (typeof REQUIRED_PI_SECTION_CODES)[number];

export interface PiSectionResolved {
  section_id: number | null;
  section_code: string | null;
  section_name: string | null;
  content: string | null;
  matched_by: "section_code" | "section_name_fallback" | "none";
}

export interface PiContextData {
  pi_id: number | null;
  pi_version: string | null;
  status: string | null;
  effective_date: string | null;
  brand_id?: number | null;
  country_code?: string | null;
  sections: Record<PiSectionCode, PiSectionResolved>;
}

export interface ClaimReferenceItem {
  ref_type: string;
  ref_document_id: number | null;
  ref_pi_section_id: number | null;
  version_label: string | null;
  citation_text?: string | null;
}

export interface ClaimPairingItem {
  safety_claim_id: number;
  safety_claim_text: string;
  pairing_reason?: string | null;
}

export interface ClaimItem {
  id: number;
  claim_text: string;
  claim_type: string;
  approval_status: string;
  references: ClaimReferenceItem[];
  pairings: ClaimPairingItem[];
}

export interface ClaimsContextData {
  items: ClaimItem[];
  fair_balance_pairings: Array<{ efficacy_claim_id: number; safety_claim_id: number }>;
}

export interface BrandDesignContextData {
  brand_id: number | null;
  primary_color: string;
  secondary_color: string;
  accent_color: string | null;
  approved_colors: string[];
  background_color: string | null;
  text_color: string | null;
  primary_font: string;
  secondary_font: string | null;
  approved_fonts: string[];
  heading1_size: number;
  heading2_size: number;
  heading3_size: number;
  body_size: number;
  caption_size: number;
  footnote_size: number;
  logo_width_mm: number;
  logo_position: string;
  header_height_mm: number;
  footer_height_mm: number;
  safety_section_min_pct: number;
  approval_code_position: string;
  disclaimer_text: string | null;
  copyright_text: string | null;
}

// ---------------------------------------------------------------------------
// 1. PI Document & Sections Provider
// ---------------------------------------------------------------------------

interface PiRow {
  id: number;
  version: string;
  status: string;
  effective_date: string | null;
  brand_id: number | null;
  country_code: string | null;
}

interface PiSectionRow {
  id: number;
  pi_document_id: number;
  section_code: string | null;
  section_name: string;
  content: string | null;
  ordinal: number;
}

// Regex patterns for Tier 2 fallback matching by section_name
const SECTION_NAME_PATTERNS: Record<PiSectionCode, RegExp> = {
  IND: /indicat/i,
  CON: /contraindicat/i,
  DOS: /dos|administr/i,
  WAR: /warn|precaut|boxed/i,
  ADV: /advers|side effect|undesirable/i,
};

export async function fetchPiDocumentContext(
  tdb: TenantDb,
  params: {
    documentId?: number;
    piDocumentId?: number | null;
    brandId?: number | null;
    targetCountry?: string | null;
  },
): Promise<ProviderResult<PiContextData>> {
  // 1. Check table availability safely
  const tablesCheck = await checkTablesExist(tdb, ["pi_documents", "pi_sections"]);
  if (!tablesCheck.available) {
    return makeFeatureUnavailableResult<PiContextData>(tablesCheck.missingTables, "pi_document");
  }

  let piDoc: PiRow | undefined;

  // Tier A: Direct document link
  let piDocId = params.piDocumentId;
  if (!piDocId && params.documentId) {
    const docRow = await tdb.get<{ pi_document_id: number | null; brand_id: number | null; target_country: string | null }>(
      `SELECT pi_document_id, brand_id, target_country FROM documents WHERE id = ?`,
      [params.documentId],
    );
    if (docRow) {
      piDocId = docRow.pi_document_id;
      if (!params.brandId) params.brandId = docRow.brand_id;
      if (!params.targetCountry) params.targetCountry = docRow.target_country;
    }
  }

  if (piDocId) {
    piDoc = await tdb.get<PiRow>(
      `SELECT id, version, status, effective_date, brand_id, country_code FROM pi_documents WHERE id = ?`,
      [piDocId],
    );
  }

  // Tier B: Brand & Country fallback
  if (!piDoc && params.brandId && params.targetCountry) {
    piDoc = await tdb.get<PiRow>(
      `SELECT id, version, status, effective_date, brand_id, country_code
         FROM pi_documents
        WHERE brand_id = ? AND country_code = ? AND status = 'active'
        ORDER BY id DESC LIMIT 1`,
      [params.brandId, params.targetCountry],
    );
  }

  // Tier C: Brand default fallback
  if (!piDoc && params.brandId) {
    piDoc = await tdb.get<PiRow>(
      `SELECT id, version, status, effective_date, brand_id, country_code
         FROM pi_documents
        WHERE brand_id = ? AND status = 'active'
        ORDER BY id DESC LIMIT 1`,
      [params.brandId],
    );
  }

  if (!piDoc) {
    return makeNotConfiguredResult<PiContextData>(
      `No active Prescribing Information document found (searched linked pi_id=${piDocId ?? "none"}, brand_id=${params.brandId ?? "none"}, country=${params.targetCountry ?? "none"})`,
    );
  }

  // Query raw sections for this PI document
  const rawSections = await tdb.all<PiSectionRow>(
    `SELECT id, pi_document_id, section_code, section_name, content, ordinal
       FROM pi_sections
      WHERE pi_document_id = ?
      ORDER BY ordinal ASC, id ASC`,
    [piDoc.id],
  );

  // Two-tier resolution for each required code: IND, CON, DOS, WAR, ADV
  const resolvedSections = {} as Record<PiSectionCode, PiSectionResolved>;
  let matchedCount = 0;
  const missingCodes: string[] = [];

  for (const code of REQUIRED_PI_SECTION_CODES) {
    // Tier 1: Exact section_code match
    let matched = rawSections.find(
      (s) => s.section_code && s.section_code.trim().toUpperCase() === code,
    );
    let matchedBy: PiSectionResolved["matched_by"] = "section_code";

    // Tier 2: Regex section_name fallback
    if (!matched) {
      const pattern = SECTION_NAME_PATTERNS[code];
      matched = rawSections.find((s) => s.section_name && pattern.test(s.section_name));
      if (matched) {
        matchedBy = "section_name_fallback";
      }
    }

    if (matched && matched.content && matched.content.trim().length > 0) {
      resolvedSections[code] = {
        section_id: matched.id,
        section_code: matched.section_code,
        section_name: matched.section_name,
        content: matched.content,
        matched_by: matchedBy,
      };
      matchedCount++;
    } else {
      resolvedSections[code] = {
        section_id: matched?.id ?? null,
        section_code: matched?.section_code ?? code,
        section_name: matched?.section_name ?? null,
        content: null,
        matched_by: "none",
      };
      missingCodes.push(code);
    }
  }

  const payload: PiContextData = {
    pi_id: piDoc.id,
    pi_version: piDoc.version,
    status: piDoc.status,
    effective_date: piDoc.effective_date,
    brand_id: piDoc.brand_id,
    country_code: piDoc.country_code,
    sections: resolvedSections,
  };

  if (matchedCount === REQUIRED_PI_SECTION_CODES.length) {
    return makeConfiguredResult<PiContextData>(
      payload,
      `Active PI document #${piDoc.id} (v${piDoc.version}) loaded with all 5 canonical sections resolved`,
    );
  }

  if (matchedCount > 0) {
    return makePartiallyConfiguredResult<PiContextData>(
      payload,
      `Active PI document #${piDoc.id} loaded; ${matchedCount}/5 sections resolved (missing: ${missingCodes.join(", ")})`,
    );
  }

  return makeNotConfiguredResult<PiContextData>(
    `PI document #${piDoc.id} exists but contains 0 populated canonical sections`,
  );
}

// ---------------------------------------------------------------------------
// 2. Claims Library & Pairings Provider
// ---------------------------------------------------------------------------

interface RawClaimRow {
  id: number;
  claim_text: string;
  claim_type: string;
  approval_status: string;
}

export async function fetchClaimsContext(
  tdb: TenantDb,
  params: {
    documentId?: number;
    brandId?: number | null;
  },
): Promise<ProviderResult<ClaimsContextData>> {
  const tablesCheck = await checkTablesExist(tdb, [
    "claims",
    "document_claims",
    "claim_references",
    "claim_pairings",
  ]);

  if (!tablesCheck.available) {
    return makeFeatureUnavailableResult<ClaimsContextData>(
      tablesCheck.missingTables,
      "claims_library",
    );
  }

  let claims: RawClaimRow[] = [];

  // 1. Try document-linked claims
  if (params.documentId) {
    claims = await tdb.all<RawClaimRow>(
      `SELECT c.id, c.claim_text, c.claim_type, c.approval_status
         FROM claims c
         JOIN document_claims dc ON c.id = dc.claim_id
        WHERE dc.document_id = ?
        ORDER BY c.id ASC`,
      [params.documentId],
    );
  }

  // 2. Fallback to brand-level approved claims if document has no claims attached
  if (claims.length === 0 && params.brandId) {
    claims = await tdb.all<RawClaimRow>(
      `SELECT c.id, c.claim_text, c.claim_type, c.approval_status
         FROM claims c
        WHERE c.brand_id = ? AND c.approval_status = 'approved'
        ORDER BY c.id ASC`,
      [params.brandId],
    );
  }

  if (claims.length === 0) {
    return makeNotConfiguredResult<ClaimsContextData>(
      `No claims linked to document ${params.documentId ?? "none"} or configured for brand ${params.brandId ?? "none"}`,
    );
  }

  const claimIds = claims.map((c) => c.id);
  const placeholders = claimIds.map(() => "?").join(", ");

  // Query references for these claims
  const rawRefs = await tdb.all<{
    claim_id: number;
    ref_type: string;
    ref_document_id: number | null;
    ref_pi_section_id: number | null;
    version_label: string | null;
    sort_order?: number;
  }>(
    `SELECT claim_id, ref_type, ref_document_id, ref_pi_section_id, version_label, sort_order
       FROM claim_references
      WHERE claim_id IN (${placeholders})
      ORDER BY sort_order ASC, id ASC`,
    claimIds,
  );

  const refsByClaimId = new Map<number, ClaimReferenceItem[]>();
  for (const r of rawRefs) {
    const list = refsByClaimId.get(r.claim_id) ?? [];
    list.push({
      ref_type: r.ref_type,
      ref_document_id: r.ref_document_id,
      ref_pi_section_id: r.ref_pi_section_id,
      version_label: r.version_label,
    });
    refsByClaimId.set(r.claim_id, list);
  }

  // Query pairings for these claims
  const rawPairings = await tdb.all<{
    efficacy_claim_id: number;
    safety_claim_id: number;
    pairing_reason: string | null;
    safety_claim_text: string;
  }>(
    `SELECT cp.efficacy_claim_id, cp.safety_claim_id, cp.pairing_reason, s.claim_text AS safety_claim_text
       FROM claim_pairings cp
       JOIN claims s ON s.id = cp.safety_claim_id
      WHERE cp.efficacy_claim_id IN (${placeholders})`,
    claimIds,
  );

  const pairingsByEfficacyId = new Map<number, ClaimPairingItem[]>();
  for (const p of rawPairings) {
    const list = pairingsByEfficacyId.get(p.efficacy_claim_id) ?? [];
    list.push({
      safety_claim_id: p.safety_claim_id,
      safety_claim_text: p.safety_claim_text,
      pairing_reason: p.pairing_reason,
    });
    pairingsByEfficacyId.set(p.efficacy_claim_id, list);
  }

  const items: ClaimItem[] = claims.map((c) => ({
    id: c.id,
    claim_text: c.claim_text,
    claim_type: c.claim_type,
    approval_status: c.approval_status,
    references: refsByClaimId.get(c.id) ?? [],
    pairings: pairingsByEfficacyId.get(c.id) ?? [],
  }));

  const globalPairings = rawPairings.map((p) => ({
    efficacy_claim_id: p.efficacy_claim_id,
    safety_claim_id: p.safety_claim_id,
  }));

  const payload: ClaimsContextData = {
    items,
    fair_balance_pairings: globalPairings,
  };

  const hasEfficacy = items.some((it) => it.claim_type === "efficacy");
  const hasPairings = globalPairings.length > 0;
  const hasRefs = rawRefs.length > 0;

  if (hasPairings && hasRefs) {
    return makeConfiguredResult<ClaimsContextData>(
      payload,
      `Loaded ${items.length} claims with ${rawRefs.length} references and ${globalPairings.length} Fair Balance pairings`,
    );
  }

  if (hasPairings || !hasEfficacy) {
    return makePartiallyConfiguredResult<ClaimsContextData>(
      payload,
      `Loaded ${items.length} claims; references unconfigured (count=${rawRefs.length})`,
    );
  }

  return makePartiallyConfiguredResult<ClaimsContextData>(
    payload,
    `Loaded ${items.length} claims; efficacy claims present but pairings or references unconfigured`,
  );
}

// ---------------------------------------------------------------------------
// 3. Brand Design Guidelines Provider
// ---------------------------------------------------------------------------

export async function fetchBrandDesignContext(
  tdb: TenantDb,
  params: { brandId: number | null },
): Promise<ProviderResult<BrandDesignContextData>> {
  const tablesCheck = await checkTablesExist(tdb, ["brand_design_guidelines"]);
  if (!tablesCheck.available) {
    return makeFeatureUnavailableResult<BrandDesignContextData>(
      tablesCheck.missingTables,
      "brand_design_guidelines",
    );
  }

  // Brand row first, then the tenant default (brand_id IS NULL), same as brand_context.
  const row: BrandDesignGuidelinesRow | undefined =
    (await getBrandGuidelines(tdb, params.brandId)) ??
    (params.brandId != null ? await getBrandGuidelines(tdb, null) : undefined);

  if (!row) {
    return makeNotConfiguredResult<BrandDesignContextData>(
      `No brand design guidelines found for brand_id=${params.brandId ?? "none"} or tenant default`,
    );
  }

  const payload: BrandDesignContextData = {
    brand_id: row.brand_id,
    primary_color: row.primary_color,
    secondary_color: row.secondary_color,
    accent_color: row.accent_color,
    approved_colors: Array.isArray(row.approved_colors) ? row.approved_colors : [],
    background_color: row.background_color,
    text_color: row.text_color,
    primary_font: row.primary_font,
    secondary_font: row.secondary_font,
    approved_fonts: Array.isArray(row.approved_fonts) ? row.approved_fonts : [],
    heading1_size: row.heading1_size,
    heading2_size: row.heading2_size,
    heading3_size: row.heading3_size,
    body_size: row.body_size,
    caption_size: row.caption_size,
    footnote_size: row.footnote_size,
    logo_width_mm: row.logo_width_mm,
    logo_position: row.logo_position,
    header_height_mm: row.header_height_mm,
    footer_height_mm: row.footer_height_mm,
    safety_section_min_pct: Number(row.safety_section_min_pct),
    approval_code_position: row.approval_code_position,
    disclaimer_text: row.disclaimer_text,
    copyright_text: row.copyright_text,
  };

  // Check if brand-specific row vs tenant default fallback
  const isTenantFallback = params.brandId != null && row.brand_id == null;

  if (isTenantFallback) {
    return makePartiallyConfiguredResult<BrandDesignContextData>(
      payload,
      `Brand design guidelines fell back to tenant-wide default (no brand-specific row for brand ${params.brandId})`,
    );
  }

  return makeConfiguredResult<BrandDesignContextData>(
    payload,
    `Brand design guidelines loaded for brand ${row.brand_id ?? "tenant-default"}`,
  );
}

// ---------------------------------------------------------------------------
// Composite Stage 2 Context Runner
// ---------------------------------------------------------------------------

export interface Stage2ContextResult {
  documentId: number;
  provider_statuses: Record<string, { status: ProviderStatus; reason?: string }>;
  pi: PiContextData | null;
  claims: ClaimsContextData | null;
  brand_design: BrandDesignContextData | null;
  document: Record<string, unknown> | null;
  brand_voice: Record<string, unknown> | null;
  terminology: Record<string, unknown> | null;
  regulatory: Record<string, unknown> | null;
  brief: Record<string, unknown> | null;
  campaign: Record<string, unknown> | null;
  personas: Record<string, unknown> | null;
  assets: Record<string, unknown> | null;
  publishing_channels: Record<string, unknown> | null;
  lifecycle: Record<string, unknown> | null;
  validators: Record<string, unknown> | null;
}

export async function fetchStage2Context(
  tdb: TenantDb,
  documentId: number,
): Promise<Stage2ContextResult> {
  const doc = await tdb.get<{
    id: number;
    tenant_id: number;
    brand_id: number | null;
    target_country: string | null;
    pi_document_id: number | null;
  }>(
    `SELECT id, tenant_id, brand_id, target_country, pi_document_id
       FROM documents
      WHERE id = ?`,
    [documentId],
  );

  if (!doc) {
    throw new Error(`Document #${documentId} not found in tenant database`);
  }

  const [piRes, claimsRes, brandRes, metadataRes, voiceRes, terminologyRes, regulatoryRes, briefsRes, personasRes, assetsRes, channelsRes, lifecycleRes] = await Promise.all([
    fetchPiDocumentContext(tdb, {
      documentId: doc.id,
      piDocumentId: doc.pi_document_id,
      brandId: doc.brand_id,
      targetCountry: doc.target_country,
    }),
    fetchClaimsContext(tdb, {
      documentId: doc.id,
      brandId: doc.brand_id,
    }),
    fetchBrandDesignContext(tdb, {
      brandId: doc.brand_id,
    }),
    fetchDocumentMetadata(tdb, doc.id),
    fetchBrandVoice(tdb, doc.brand_id),
    fetchTerminology(tdb, doc.brand_id, doc.target_country),
    fetchRegulatory(tdb, doc.id, doc.target_country),
    fetchBriefsAndCampaigns(tdb, doc.id),
    fetchPersonas(tdb),
    fetchAssets(tdb, doc.id),
    fetchPublishingChannels(tdb),
    fetchLifecycle(tdb, doc.id),
  ]);

  return {
    documentId: doc.id,
    provider_statuses: {
      pi_document: { status: piRes.status, reason: piRes.reason },
      claims_library: { status: claimsRes.status, reason: claimsRes.reason },
      brand_design_guidelines: { status: brandRes.status, reason: brandRes.reason },
      document_metadata: { status: metadataRes.status, reason: metadataRes.reason },
      brand_voice_guidelines: { status: voiceRes.status, reason: voiceRes.reason },
      terminology_rules: { status: terminologyRes.status, reason: terminologyRes.reason },
      regulatory_rules: { status: regulatoryRes.status, reason: regulatoryRes.reason },
      briefs_and_campaigns: { status: briefsRes.status, reason: briefsRes.reason },
      hcp_personas: { status: personasRes.status, reason: personasRes.reason },
      asset_rights_and_metadata: { status: assetsRes.status, reason: assetsRes.reason },
      publishing_channels: { status: channelsRes.status, reason: channelsRes.reason },
      document_lifecycle_and_re_review: { status: lifecycleRes.status, reason: lifecycleRes.reason },
    },
    pi: piRes.data,
    claims: claimsRes.data,
    brand_design: brandRes.data,
    document: metadataRes.data,
    brand_voice: voiceRes.data,
    terminology: terminologyRes.data,
    regulatory: regulatoryRes.data,
    brief: (briefsRes.data?.brief as Record<string, unknown> | null) ?? null,
    campaign: (briefsRes.data?.campaign as Record<string, unknown> | null) ?? null,
    personas: personasRes.data,
    assets: assetsRes.data,
    publishing_channels: channelsRes.data,
    lifecycle: lifecycleRes.data,
    validators: {
      ...(regulatoryRes.data?.validators as Record<string, unknown> ?? {}),
      ...(assetsRes.data?.validators as Record<string, unknown> ?? {}),
      ...(lifecycleRes.data?.validators as Record<string, unknown> ?? {}),
    },
  };
}
