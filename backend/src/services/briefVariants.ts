/**
 * One brief to many variants (F1).
 *
 * A brief carries one message for one audience. In practice that message ships
 * as an email AND a leave-behind AND a social post, and today each of those is a
 * separate trip through the wizard that re-states the same brief. This generates
 * one real document per requested content type, from the SAME brief and the SAME
 * approved claims, and groups them under one campaign.
 *
 * ---------------------------------------------------------------------------
 * WHAT IT REUSES RATHER THAN REIMPLEMENTS
 * ---------------------------------------------------------------------------
 * Every variant goes through services/briefGenerator.ts `generateFromBrief`
 * unchanged — the same claim fetch, the same deterministic claims/safety zone
 * fill, the same design template resolution, the same compliance screen, the
 * same ai_audit_trail row, the same AI-provenance flag, the same createDocument
 * so the variant enters the workflow at the first stage. This module only
 * decides WHICH types to generate, supplies each one's per-type guidance, and
 * files the results under a campaign.
 *
 * That matters because generateFromBrief is where the "claims are inserted
 * byte-identically, never paraphrased" guarantee lives. A second generator that
 * assembled documents its own way would be a second place for that guarantee to
 * be got wrong.
 *
 * ---------------------------------------------------------------------------
 * PER-VARIANT FAILURE IS NORMAL
 * ---------------------------------------------------------------------------
 * A content type with no matching design template legitimately cannot be
 * generated, and that must not abort the four types that can. Each variant is
 * attempted independently and reported per row, the same arrangement
 * documentBulk and the meeting batch use.
 */

import type { Db } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { generateFromBrief } from "./briefGenerator.js";
import {
  addDocumentToCampaign,
  ensureCampaignForBrief,
  type CampaignRow,
} from "./campaign.js";
import { BriefError, composeBriefLine, type BriefRow } from "./briefs.js";
import { getBriefTypeGuidance } from "./briefTypeGuidance.js";

/** Hard ceiling per request. One brief legitimately fans out to a handful of
 *  channels; a hundred would be a runaway loop of paid model calls. */
export const MAX_VARIANTS_PER_REQUEST = 8;

export interface VariantRequest {
  /** content_taxonomy ids — the same thing briefs.document_type_id holds. */
  documentTypeIds: number[];
  /** Overrides the brief's own claim set when supplied. */
  claimIds?: number[];
  tone?: string | null;
  /** hcp_personas.persona_code, or a legacy free-text audience string. */
  audience?: string | null;
  campaignId?: number | null;
}

export interface VariantOutcome {
  document_type_id: number;
  content_type_label: string | null;
  ok: boolean;
  document_id?: number;
  document_number?: string;
  persona_applied?: { id: number; code: string; name: string } | null;
  compliance_passed?: boolean;
  error?: string;
}

export interface GenerateVariantsResult {
  campaign: CampaignRow;
  variants: VariantOutcome[];
  succeeded: number;
  failed: number;
}

/**
 * The per-content-type constraints handed to the model.
 *
 * Built from a real brief_type_guidance row when one exists for the type (this
 * tenant has twelve), and from a short sensible default when it does not — the
 * defaults are format constraints, not claims, so inventing them is safe in a
 * way inventing clinical content would not be.
 */
const DEFAULT_TYPE_GUIDANCE: Record<string, string> = {
  email: "A single-screen email. One headline, one short paragraph, one call to action. Assume it is read on a phone.",
  social_media: "A very short social post. Two sentences at most, no headers, no bullet lists.",
  text_communication: "An SMS-length message. Under 160 characters including the call to action.",
  print_advertising: "A print advertisement. One dominant headline, minimal body copy, everything scannable in three seconds.",
  brochure: "A multi-page brochure. Room for a headline, a developed body section and a closing call to action.",
  presentation: "Slide copy. Short declarative lines, not paragraphs.",
  video: "Voiceover and on-screen copy. Written to be heard, so short sentences and no parenthetical asides.",
  electronic_detail_aid: "A detail aid used face to face by a representative. Copy supports a conversation rather than replacing it.",
  website: "Web copy. A clear page headline, a short intro, then scannable sections.",
  promotional_aid: "A small promotional item. Space for a few words only.",
  mailing_letter: "A direct mail letter. Personal register, opens with the reason for writing.",
  press_release: "Press release style. Factual, third person, no promotional adjectives.",
};

export async function buildTypeGuidanceText(
  tdb: TenantDb, typeCode: string | null,
): Promise<string | null> {
  if (!typeCode) return null;
  const row = await getBriefTypeGuidance(tdb, typeCode);
  const parts: string[] = [];
  if (row?.channel_guidance) parts.push(row.channel_guidance);
  if (row?.compliance_reminders) parts.push(`Compliance reminders: ${row.compliance_reminders}`);
  if (parts.length === 0 && DEFAULT_TYPE_GUIDANCE[typeCode]) {
    parts.push(DEFAULT_TYPE_GUIDANCE[typeCode]);
  }
  return parts.length > 0 ? parts.join(" ") : null;
}

export async function generateBriefVariants(
  rawDb: Db,
  tdb: TenantDb,
  tenantId: number,
  brief: BriefRow,
  userId: number,
  request: VariantRequest,
): Promise<GenerateVariantsResult> {
  const requested = [...new Set(request.documentTypeIds)].filter((n) => Number.isInteger(n) && n > 0);
  if (requested.length === 0) {
    throw new BriefError("missing_required_fields", "Select at least one content type to generate.");
  }
  if (requested.length > MAX_VARIANTS_PER_REQUEST) {
    throw new BriefError(
      "missing_required_fields",
      `At most ${MAX_VARIANTS_PER_REQUEST} variants can be generated in one request.`,
    );
  }
  if (brief.brand_id == null || brief.country_code == null || brief.object_type_id == null) {
    throw new BriefError(
      "missing_required_fields",
      "The brief needs a brand, a target country and an object type before variants can be generated.",
    );
  }

  const claimIds = (request.claimIds?.length ? request.claimIds : brief.claim_ids) ?? [];
  if (claimIds.length === 0) {
    throw new BriefError(
      "claims_required_for_generation",
      "Generating variants needs at least one approved claim to build from.",
    );
  }

  const brand = await tdb.get<{ name: string }>("SELECT name FROM brands WHERE id = ?", [brief.brand_id]);
  const brandName = brand?.name ?? "Brand";

  const campaign = await ensureCampaignForBrief(
    rawDb, tenantId, userId,
    { id: brief.id, brand_id: brief.brand_id, country_code: brief.country_code },
    `${brandName} — brief #${brief.id} variant set`,
    request.campaignId ?? null,
  );

  // The audience the persona resolves from: the caller's explicit choice, else
  // whatever the brief's own audience step holds.
  const audience = request.audience
    ?? brief.audience.specialty
    ?? brief.audience.segment
    ?? null;

  const variants: VariantOutcome[] = [];
  for (const documentTypeId of requested) {
    const taxonomy = await tdb.get<{ type_code: string; type_label: string }>(
      "SELECT type_code, type_label FROM content_taxonomy WHERE id = ? AND is_active = 1",
      [documentTypeId],
    );
    if (!taxonomy) {
      variants.push({
        document_type_id: documentTypeId,
        content_type_label: null,
        ok: false,
        error: "content type not found or inactive",
      });
      continue;
    }

    const typeGuidance = await buildTypeGuidanceText(tdb, taxonomy.type_code);
    const line = composeBriefLine(brief, `${brandName} ${taxonomy.type_code}`);
    const briefLine = request.tone?.trim()
      ? `${line}\nRequested tone: ${request.tone.trim()}.`
      : line;

    try {
      const generated = await generateFromBrief(rawDb, tdb, tenantId, {
        brandId: brief.brand_id,
        countryCode: brief.country_code,
        objectTypeId: brief.object_type_id,
        documentTypeId,
        brief: briefLine,
        claimIds,
        actingUserId: userId,
        audience,
        campaignId: campaign.id,
        titleOverride: `${brandName} — ${taxonomy.type_label}`,
        typeGuidance,
      });

      await addDocumentToCampaign(tdb, campaign.id, generated.documentId, userId, {
        contentType: taxonomy.type_code,
        channel: taxonomy.type_label,
      });

      variants.push({
        document_type_id: documentTypeId,
        content_type_label: taxonomy.type_label,
        ok: true,
        document_id: generated.documentId,
        document_number: generated.documentNumber,
        persona_applied: generated.personaApplied,
        compliance_passed: generated.passed,
      });
    } catch (e) {
      // A content type with no matching design template is the common case
      // here, and it is a configuration fact rather than a bug — report it
      // against the row and carry on with the others.
      variants.push({
        document_type_id: documentTypeId,
        content_type_label: taxonomy.type_label,
        ok: false,
        error: (e as Error).message,
      });
    }
  }

  // Keep the brief pointing at the first variant, so the wizard's existing
  // "resulting document" link still leads somewhere sensible. The full set is
  // reachable through the campaign, which is what the variant view uses.
  const first = variants.find((v) => v.ok);
  if (first?.document_id && brief.resulting_document_id == null) {
    await tdb.run(
      `UPDATE briefs
          SET resulting_document_id = ?, status = 'submitted',
              submitted_at = COALESCE(submitted_at, NOW()), updated_at = NOW()
        WHERE id = ?`,
      [first.document_id, brief.id],
    );
  }

  const refreshed = await getTenantDb(rawDb, tenantId).get<CampaignRow>(
    `SELECT c.id, c.name, c.description, c.brand_id, c.therapy_id, c.objective,
            c.target_audience, c.start_date, c.end_date, c.status, c.created_by,
            c.created_at, c.updated_at
       FROM campaigns c WHERE c.id = ?`,
    [campaign.id],
  );

  return {
    campaign: refreshed ?? campaign,
    variants,
    succeeded: variants.filter((v) => v.ok).length,
    failed: variants.filter((v) => !v.ok).length,
  };
}
