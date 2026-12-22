/**
 * CMS-side Pre-MLR Integration Service Boundary.
 *
 * Prepares and packages document metadata, validation checks, and Stage 2
 * compliance context (PI document, claims library, brand design guidelines)
 * for handoff to the Pre-MLR Review system.
 *
 * Adheres strictly to:
 * - API Boundary constraint: does NOT invent the external HTTP API contract
 *   being developed independently by the team lead.
 * - Provides internal service functions that assemble validated payloads
 *   ready to connect to the external API once delivered.
 * - Direct database access via TenantDb (no HTTP self-calls).
 */

import type { TenantDb } from "../../db/pg/tenantDb.js";
import {
  fetchStage2Context,
  type Stage2ContextResult,
  type PiContextData,
  type ClaimsContextData,
  type BrandDesignContextData,
} from "./stage2Providers.js";
import { isEuOrEeaMember } from "../../config/euCountries.js";

export interface PreMlrInternalRequestPayload {
  document_id: number;
  tenant_id: number;
  brand_id: number;
  target_country: string;
  document_title: string;
  material_type: string;
  is_eu_or_eea: boolean;
  cms_context: {
    provider_statuses: Record<string, { status: string; reason?: string }>;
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
  };
}

export interface EligibilityResult {
  eligible: boolean;
  reasons: string[];
  document?: {
    id: number;
    title: string;
    brand_id: number | null;
    target_country: string | null;
  };
}

/**
 * Validates whether a CMS document meets the baseline requirements for Pre-MLR review.
 */
export async function validatePreMlrDocumentEligibility(
  tdb: TenantDb,
  documentId: number,
): Promise<EligibilityResult> {
  const reasons: string[] = [];

  const doc = await tdb.get<{
    id: number;
    tenant_id: number;
    brand_id: number | null;
    target_country: string | null;
    title: string | null;
    is_disabled: boolean | null;
  }>(
    `SELECT id, tenant_id, brand_id, target_country, title, is_disabled
       FROM documents
      WHERE id = ?`,
    [documentId],
  );

  if (!doc) {
    return { eligible: false, reasons: [`Document #${documentId} does not exist`] };
  }

  if (doc.is_disabled) {
    reasons.push("Document has been disabled");
  }

  if (!doc.brand_id) {
    reasons.push("Document has no brand assigned");
  }

  if (!doc.target_country || doc.target_country.trim().length === 0) {
    reasons.push("Document has no target country specified");
  } else if (doc.target_country.trim().length !== 3) {
    reasons.push(`Target country code '${doc.target_country}' is not a 3-letter ISO code`);
  }

  return {
    eligible: reasons.length === 0,
    reasons,
    document: {
      id: doc.id,
      title: doc.title ?? `Document #${doc.id}`,
      brand_id: doc.brand_id,
      target_country: doc.target_country,
    },
  };
}

/**
 * Assembles document metadata and gathers Stage 2 compliance context.
 * Serves as the clean internal boundary to hand off to Pre-MLR review.
 */
export async function preparePreMlrReviewPayload(
  tdb: TenantDb,
  documentId: number,
  options?: {
    materialTypeFallback?: string;
  },
): Promise<PreMlrInternalRequestPayload> {
  const eligibility = await validatePreMlrDocumentEligibility(tdb, documentId);
  if (!eligibility.eligible) {
    throw new Error(
      `Document #${documentId} is not eligible for Pre-MLR review: ${eligibility.reasons.join("; ")}`,
    );
  }

  const doc = await tdb.get<{
    id: number;
    tenant_id: number;
    brand_id: number;
    target_country: string;
    title: string | null;
    document_number: string | null;
    type_code: string | null;
  }>(
    `SELECT d.id, d.tenant_id, d.brand_id, d.target_country, d.title, d.document_number, ct.type_code
       FROM documents d
       LEFT JOIN content_taxonomy ct ON ct.id = d.document_type_id
      WHERE d.id = ?`,
    [documentId],
  );

  if (!doc) {
    throw new Error(`Document #${documentId} not found`);
  }

  // Gather Stage 2 Context (PI, Claims, Brand Design)
  const stage2Context: Stage2ContextResult = await fetchStage2Context(tdb, documentId);

  const country = doc.target_country.trim().toUpperCase();
  // A missing type is configuration absence, never an invented CMS value.
  const materialType = doc.type_code || options?.materialTypeFallback || "";

  const docMeta = (stage2Context.document && (stage2Context.document as Record<string, unknown>).document_number)
    ? stage2Context.document
    : {
        ...(stage2Context.document || {}),
        id: doc.id,
        document_number: doc.document_number || `DOC-${doc.id}`,
        title: doc.title ?? `Document #${doc.id}`,
        brand_id: doc.brand_id,
        target_country: country,
      };

  return {
    document_id: doc.id,
    tenant_id: doc.tenant_id,
    brand_id: doc.brand_id,
    target_country: country,
    document_title: doc.title ?? `Document #${doc.id}`,
    material_type: materialType,
    is_eu_or_eea: isEuOrEeaMember(country),
    cms_context: {
      provider_statuses: stage2Context.provider_statuses,
      pi: stage2Context.pi,
      claims: stage2Context.claims,
      brand_design: stage2Context.brand_design,
      document: docMeta,
      brand_voice: stage2Context.brand_voice,
      terminology: stage2Context.terminology,
      regulatory: stage2Context.regulatory,
      brief: stage2Context.brief,
      campaign: stage2Context.campaign,
      personas: stage2Context.personas,
      assets: stage2Context.assets,
      publishing_channels: stage2Context.publishing_channels,
      lifecycle: stage2Context.lifecycle,
      validators: stage2Context.validators,
    },
  };
}

