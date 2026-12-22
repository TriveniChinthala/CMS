// "Generate from Brief" — the flagship integration: a marketing brief +
// hand-picked approved claims turns into a structured, compliance-aware
// first draft loaded straight into a real document's Design Editor.
//
// Ties together pieces that existed separately until now:
//   - claims / claim_pi_sections / claim_pairings (pre-existing claims
//     library — NOT built this session) for approved, PI-referenced,
//     safety-paired source material.
//   - brand_voice_guidelines + regulatory_rules (Phase 1/2) for tone and
//     country rules in the AI prompt.
//   - design_templates / design_template_zones (Section A/D) as the
//     structure the draft is assembled into.
//   - createDocument (pre-existing) + design_instances (Section B/D) so the
//     draft is a real document already in the review workflow, not a
//     floating text blob.
//   - complianceScreen + mlrChecklist's runRuleBasedPreCheck (Phase 3 /
//     Section C) for the compliance read on the finished draft.
//
// Deliberate design choice: the AI only drafts the "creative" zones
// (headline/subheadline/body_text/cta_zone). claims_zone and safety_info are
// filled DETERMINISTICALLY from the real claim text and its real paired
// safety claim — never paraphrased by the model — so every substantiated
// claim in the draft is byte-identical to what Medical/Legal already
// approved, not an AI restatement of it.
import type { Db } from "../db/pg/index.js";
import { canonicalCountryCode } from "../lib/countryCodes.js";
import type { TenantDb } from "../db/pg/tenantDb.js";
import { completeTextWithUsage, isAiAvailable, AiUnavailableError } from "./aiClient.js";
import { linkAiInteractionResult, recordAiInteraction } from "./ai/audit-trail.js";
import { markDocumentAiGenerated } from "./ai/influence.js";
import { buildPersonaPromptBlock, resolvePersona, type HcpPersonaRow } from "./ai/personas.js";
import { screenClaimText, type ComplianceFinding } from "./complianceScreen.js";
import { listScreeningTermStrings } from "./complianceScreeningTerms.js";
import { createDocument } from "./document.js";
import { getDesignTemplateWithZones, type DesignTemplateRow, type DesignTemplateZoneRow } from "./designTemplates.js";
import { createDesignInstance, saveDesignInstance } from "./designInstances.js";
import { runRuleBasedPreCheck } from "./mlrChecklist.js";
import { tryParseJsonObject } from "./aiLocalization.js";

const CREATIVE_ZONE_TYPES = ["headline", "subheadline", "body_text", "cta_zone"] as const;

interface ClaimRow {
  id: number;
  claim_text: string;
  claim_type: string;
}
interface ClaimReference {
  claimId: number;
  claimText: string;
  sectionName: string | null;
  pageReference: string | null;
}

export interface GenerateFromBriefArgs {
  brandId: number;
  countryCode: string;
  objectTypeId: number;
  documentTypeId: number; // content_taxonomy row id — resolves which design_templates.subtype_code to use
  brief: string;
  claimIds: number[];
  actingUserId: number;
  /**
   * F2 — an hcp_personas.persona_code, or a legacy free-text audience string
   * (resolvePersona matches both). Omitted leaves the prompt exactly as it was.
   */
  audience?: string | null;
  /** F4/F1 — set by the multi-variant path; see generateBriefVariants. */
  campaignId?: number | null;
  titleOverride?: string | null;
  /** F1 — extra per-content-type constraints appended to the system prompt. */
  typeGuidance?: string | null;
}

export interface GenerateFromBriefResult {
  documentId: number;
  documentNumber: string;
  /** F2 — which persona shaped the prompt, or null when none matched. */
  personaApplied: { id: number; code: string; name: string } | null;
  designInstanceId: number;
  claimsUsed: ClaimReference[];
  safetyClaimsPaired: ClaimReference[];
  unpairedClaimIds: number[];
  complianceFindings: ComplianceFinding[];
  passed: boolean;
  preCheckSuggested: number;
  disclaimer: string;
}

export async function fetchApprovedClaims(tdb: TenantDb, claimIds: number[]): Promise<ClaimRow[]> {
  if (claimIds.length === 0) return [];
  return tdb.all<ClaimRow>(
    "SELECT id, claim_text, claim_type FROM claims WHERE approval_status = 'approved' AND id = ANY(?)",
    [claimIds],
  );
}

export async function fetchClaimPiReferences(tdb: TenantDb, claimIds: number[]): Promise<ClaimReference[]> {
  if (claimIds.length === 0) return [];
  const rows = await tdb.all<{ claim_id: number; claim_text: string; section_name: string; page_reference: string | null }>(
    `SELECT c.id AS claim_id, c.claim_text, ps.section_name, cps.page_reference
       FROM claim_pi_sections cps
       JOIN claims c ON c.id = cps.claim_id
       JOIN pi_sections ps ON ps.id = cps.pi_section_id
      WHERE cps.claim_id = ANY(?) AND cps.document_id IS NULL`,
    [claimIds],
  );
  return rows.map((r) => ({
    claimId: r.claim_id, claimText: r.claim_text, sectionName: r.section_name, pageReference: r.page_reference,
  }));
}

// The real "safety paired with efficacy" mechanism (claim_pairings), not an
// AI inference — for each selected efficacy claim, find its already-paired
// safety claim.
export async function fetchPairedSafetyClaims(
  tdb: TenantDb,
  efficacyClaimIds: number[],
): Promise<{ paired: ClaimReference[]; unpairedClaimIds: number[] }> {
  if (efficacyClaimIds.length === 0) return { paired: [], unpairedClaimIds: [] };
  const rows = await tdb.all<{ efficacy_claim_id: number; safety_claim_id: number; claim_text: string }>(
    `SELECT cp.efficacy_claim_id, cp.safety_claim_id, c.claim_text
       FROM claim_pairings cp
       JOIN claims c ON c.id = cp.safety_claim_id
      WHERE cp.efficacy_claim_id = ANY(?)`,
    [efficacyClaimIds],
  );
  const pairedEfficacyIds = new Set(rows.map((r) => r.efficacy_claim_id));
  return {
    paired: rows.map((r) => ({ claimId: r.safety_claim_id, claimText: r.claim_text, sectionName: null, pageReference: null })),
    unpairedClaimIds: efficacyClaimIds.filter((id) => !pairedEfficacyIds.has(id)),
  };
}

// Zones carry no seeded character budget (design_template_zones.constraints
// is `{}` for most standard templates), and the AI has no visibility into
// zone geometry — so nothing stopped it from writing a 500-character
// paragraph for a ~320px-wide, two-line box, which then overflows into
// neighboring zones. Estimate a realistic budget from the zone's own
// width/height and the font size it will actually render at, so the prompt
// can ask for copy that fits instead of copy that overflows.
export function estimateCharBudget(width: number, height: number, fontSize: number): number {
  const avgCharWidth = fontSize * 0.55;
  const lineHeight = fontSize * 1.3;
  const charsPerLine = Math.max(1, Math.floor(width / avgCharWidth));
  const lines = Math.max(1, Math.floor(height / lineHeight));
  return charsPerLine * lines;
}

// Truncate at a word boundary rather than mid-word, and only if the AI
// ignored the requested budget — this is a hard backstop, not the primary
// mechanism (the prompt asking for a realistic length is).
export function truncateToBudget(text: string, budget: number): string {
  if (text.length <= budget) return text;
  const cut = text.slice(0, Math.max(0, budget - 1));
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > budget * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

function buildSystemPrompt(opts: {
  brandName: string;
  countryCode: string;
  brief: string;
  tone: string | null;
  preferredTerms: string[];
  prohibitedTerms: string[];
  rules: { rule_text: string; severity: string }[];
  claimRefs: ClaimReference[];
  charBudgets: Partial<Record<(typeof CREATIVE_ZONE_TYPES)[number], number>>;
  persona: HcpPersonaRow | null;
  typeGuidance: string | null;
}): string {
  const lines = [
    `You are drafting the CREATIVE copy for a pharmaceutical promotional piece for the brand "${opts.brandName}", for the ${opts.countryCode} market.`,
    `Marketing brief: ${opts.brief}`,
    "Respond with ONLY a JSON object with these exact keys: headline, subheadline, body_text, cta_zone. All values are strings.",
    "The claims/safety text below are handled separately and already approved — do NOT repeat them verbatim in your output, and do NOT invent new efficacy or safety claims of your own. Your job is only the surrounding framing copy (headline, subheadline, supporting body copy, call to action) that introduces and contextualizes those approved claims.",
    "Each field below MUST fit within its character budget (this is the actual space available in the design — going over means the text gets cut off or overlaps other content). Write to the space, don't just aim under the limit:",
  ];
  for (const zoneType of CREATIVE_ZONE_TYPES) {
    const budget = opts.charBudgets[zoneType];
    if (budget) lines.push(`- ${zoneType}: max ${budget} characters.`);
  }
  if (opts.tone) lines.push(`Brand tone: ${opts.tone}.`);
  if (opts.preferredTerms.length) lines.push(`Prefer these terms where natural: ${opts.preferredTerms.join(", ")}.`);
  if (opts.prohibitedTerms.length) lines.push(`Never use these terms: ${opts.prohibitedTerms.join(", ")}.`);
  for (const rule of opts.rules) lines.push(`Regulatory constraint (${rule.severity}): ${rule.rule_text}`);
  if (opts.typeGuidance) lines.push(`Content-type guidance: ${opts.typeGuidance}`);
  if (opts.claimRefs.length) {
    lines.push("Approved claims this piece is built around (for context only, do not restate verbatim):");
    for (const c of opts.claimRefs) lines.push(`- ${c.claimText}${c.sectionName ? ` [PI ref: ${c.sectionName}]` : ""}`);
  }
  // F2 — persona block last, after the claims and the regulatory constraints,
  // so it can only shape HOW the framing copy reads and never what it asserts.
  const personaBlock = buildPersonaPromptBlock(opts.persona);
  if (personaBlock) lines.push(personaBlock);
  return lines.join("\n");
}

function zoneFromTemplate(
  zone: DesignTemplateZoneRow,
  content: { fill: string; body_size: number } ,
  text: string,
): Record<string, unknown> {
  const isLocked = zone.is_editable !== 1;
  return {
    type: "textbox",
    left: zone.x, top: zone.y, width: zone.width,
    fontSize: zone.constraints?.min_font_size ?? content.body_size,
    fill: isLocked ? "#6b7280" : content.fill,
    text,
    selectable: zone.is_editable === 1, evented: zone.is_editable === 1, editable: zone.is_editable === 1,
    zoneType: zone.zone_type, zoneName: zone.zone_name, pageNumber: zone.page_number,
    isRequired: zone.is_required === 1, maxChars: zone.constraints?.max_chars, mlrChecks: zone.mlr_checks ?? [],
  };
}

// Everything else (image/logo/chart/table/locked-boilerplate zones) falls
// back to the same rect+label placeholder DesignEditor.tsx's objsFromZone
// renders for a brand-new instance — kept in sync deliberately, not
// literally shared code (one's a React/Fabric client module, this is a
// server-side JSON generator).
function placeholderZone(zone: DesignTemplateZoneRow, guidelinesPrimary: string): Record<string, unknown> {
  const isHeaderFooter = zone.zone_type === "brand_header" || zone.zone_type === "brand_footer";
  return {
    type: "rect",
    left: zone.x, top: zone.y, width: zone.width, height: zone.height,
    fill: isHeaderFooter ? guidelinesPrimary : "#e5e7eb",
    stroke: "#9ca3af", strokeDashArray: zone.is_editable === 1 ? undefined : [4, 4],
    selectable: false, evented: false,
    zoneType: zone.zone_type, zoneName: zone.zone_name, pageNumber: zone.page_number,
    isRequired: zone.is_required === 1, mlrChecks: zone.mlr_checks ?? [],
  };
}

export async function generateFromBrief(
  db: Db,
  tdb: TenantDb,
  tenantId: number,
  args: GenerateFromBriefArgs,
): Promise<GenerateFromBriefResult> {
  if (!isAiAvailable()) throw new AiUnavailableError();

  const brand = await tdb.get<{ id: number; name: string }>("SELECT id, name FROM brands WHERE id = ?", [args.brandId]);
  if (!brand) throw new Error(`brand ${args.brandId} not found`);

  const taxonomy = await tdb.get<{ type_code: string }>("SELECT type_code FROM content_taxonomy WHERE id = ?", [args.documentTypeId]);
  if (!taxonomy) throw new Error(`content taxonomy ${args.documentTypeId} not found`);

  // Two separate tables, on purpose: brand_voice_guidelines (Phase 1/2 —
  // tone/preferred/prohibited terms, no tenant-wide default, may not exist
  // for this brand yet) and brand_design_guidelines (Section B — colors/
  // fonts/typography, always has at least the tenant-wide default row).
  const [voice, design, rules, claims] = await Promise.all([
    tdb.get<{ tone: string | null; preferred_terms: string[]; prohibited_terms: string[] }>(
      "SELECT tone, preferred_terms, prohibited_terms FROM brand_voice_guidelines WHERE brand_id = ?",
      [args.brandId],
    ),
    tdb.get<{ primary_color: string; body_size: number }>(
      "SELECT COALESCE(specific.primary_color, tenantwide.primary_color) AS primary_color, COALESCE(specific.body_size, tenantwide.body_size) AS body_size FROM brand_design_guidelines tenantwide LEFT JOIN brand_design_guidelines specific ON specific.brand_id = ? WHERE tenantwide.brand_id IS NULL",
      [args.brandId],
    ),
    tdb.all<{ rule_key: string; rule_text: string; severity: string }>(
      "SELECT rule_key, rule_text, severity FROM regulatory_rules WHERE country_code = ?",
      [args.countryCode.toUpperCase()],
    ),
    fetchApprovedClaims(tdb, args.claimIds),
  ]);
  const guideline = { tone: voice?.tone ?? null, preferred_terms: voice?.preferred_terms ?? [], prohibited_terms: voice?.prohibited_terms ?? [], primary_color: design?.primary_color ?? "#0B2545", body_size: design?.body_size ?? 18 };
  if (claims.length === 0) throw new Error("no approved claims found for the given claim ids");

  const efficacyClaimIds = claims.filter((c) => c.claim_type === "efficacy").map((c) => c.id);
  const [claimRefs, safetyPairing] = await Promise.all([
    fetchClaimPiReferences(tdb, claims.map((c) => c.id)),
    fetchPairedSafetyClaims(tdb, efficacyClaimIds),
  ]);

  // Design template: prefer a brand-specific one, fall back to the
  // tenant-wide standard. WHERE excludes other brands' specific templates
  // entirely (same filter as listDesignTemplates' brandId filter) rather
  // than trying to rank them all in one ORDER BY — a `(brand_id = ?) DESC`
  // ranking looked right but breaks on ties: `NULL = x` is NULL, not false,
  // so a plain boolean ORDER BY sorts a non-matching OTHER brand's template
  // ahead of the correct tenant-wide fallback once the exact-match column
  // ties. Caught by a direct query test before this shipped.
  const template = await tdb.get<DesignTemplateRow>(
    `SELECT * FROM design_templates WHERE subtype_code = ? AND is_active = 1 AND (brand_id = ? OR brand_id IS NULL)
      ORDER BY brand_id NULLS LAST LIMIT 1`,
    [taxonomy.type_code, args.brandId],
  );
  if (!template) throw new Error(`no design template found for subtype ${taxonomy.type_code}`);
  const withZones = await getDesignTemplateWithZones(tdb, template.id);
  if (!withZones) throw new Error(`template ${template.id} has no zones`);

  // One budget per creative zone TYPE, not per zone instance: the same
  // AI-drafted text is reused everywhere that zone type appears (e.g. a
  // recap headline on pages 2-4 of a multi-page template), so the budget
  // must be the smallest — most constrained — placement of that type.
  const charBudgets: Partial<Record<(typeof CREATIVE_ZONE_TYPES)[number], number>> = {};
  for (const zone of withZones.zones) {
    if (!(CREATIVE_ZONE_TYPES as readonly string[]).includes(zone.zone_type)) continue;
    const zoneType = zone.zone_type as (typeof CREATIVE_ZONE_TYPES)[number];
    const minFontSize = zone.constraints?.min_font_size;
    const fontSize = typeof minFontSize === "number" ? minFontSize : guideline.body_size;
    const budget = estimateCharBudget(zone.width, zone.height, fontSize);
    charBudgets[zoneType] = charBudgets[zoneType] != null ? Math.min(charBudgets[zoneType]!, budget) : budget;
  }

  const persona = await resolvePersona(tdb, args.audience);

  const system = buildSystemPrompt({
    brandName: brand.name, countryCode: args.countryCode.toUpperCase(), brief: args.brief,
    tone: guideline?.tone ?? null, preferredTerms: guideline?.preferred_terms ?? [], prohibitedTerms: guideline?.prohibited_terms ?? [],
    rules, claimRefs, charBudgets,
    persona,
    typeGuidance: args.typeGuidance ?? null,
  });
  const MAX_TOKENS = 1024;
  const completion = await completeTextWithUsage({
    system, prompt: args.brief, maxTokens: MAX_TOKENS,
  });
  const raw = completion.text;
  const parsed = tryParseJsonObject(raw) ?? {};

  // F13 — recorded BEFORE the document exists, so a generation that then fails
  // to assemble still leaves a record of what the model was asked and answered.
  // linkAiInteractionResult attaches the document id once it has one.
  const auditId = await recordAiInteraction(db, {
    tenantId,
    userId: args.actingUserId,
    surface: "brief_generation",
    userPrompt: args.brief,
    systemPrompt: system,
    sourceDataUsed: {
      brand_id: args.brandId,
      brand_name: brand.name,
      country_code: args.countryCode.toUpperCase(),
      document_type_id: args.documentTypeId,
      object_type_id: args.objectTypeId,
      claim_ids: claims.map((c) => c.id),
      // The claim ids are the load-bearing provenance: they name exactly which
      // approved copy this draft was built around.
      paired_safety_claim_ids: safetyPairing.paired.map((s) => s.claimId),
      unpaired_claim_ids: safetyPairing.unpairedClaimIds,
      design_template_id: template.id,
      brand_voice_guidelines_applied: !!voice,
      regulatory_rule_keys: rules.map((r) => r.rule_key),
      persona_id: persona?.id ?? null,
      persona_code: persona?.persona_code ?? null,
      campaign_id: args.campaignId ?? null,
    },
    rawResponse: raw,
    parsedResponse: parsed,
    modelUsed: completion.model,
    maxTokens: MAX_TOKENS,
    inputTokens: completion.inputTokens,
    outputTokens: completion.outputTokens,
    responseTimeMs: completion.responseTimeMs,
  });
  // Backstop: truncate defensively in case the model still overshoots.
  const creative: Record<string, unknown> = { ...parsed };
  for (const zoneType of CREATIVE_ZONE_TYPES) {
    const budget = charBudgets[zoneType];
    const value = creative[zoneType];
    if (budget && typeof value === "string") creative[zoneType] = truncateToBudget(value, budget);
  }

  // Deterministic zone content: real claim/safety text, never AI-touched.
  const claimsZoneText = claims.map((c) => {
    const ref = claimRefs.find((r) => r.claimId === c.id);
    return ref?.sectionName ? `${c.claim_text} [Ref: ${ref.sectionName}${ref.pageReference ? `, ${ref.pageReference}` : ""}]` : c.claim_text;
  }).join("\n\n");
  const safetyZoneText = safetyPairing.paired.length > 0
    ? safetyPairing.paired.map((s) => s.claimText).join("\n\n")
    : "[No paired safety claim found for the selected efficacy claim(s) — Medical review must add safety information manually.]";

  const canvasData: Record<string, unknown>[] = [];
  for (const zone of withZones.zones) {
    if ((CREATIVE_ZONE_TYPES as readonly string[]).includes(zone.zone_type)) {
      const text = typeof creative[zone.zone_type] === "string" ? (creative[zone.zone_type] as string) : `[${zone.zone_name}]`;
      canvasData.push(zoneFromTemplate(zone, { fill: guideline?.primary_color ?? "#111827", body_size: guideline?.body_size ?? 18 }, text));
    } else if (zone.zone_type === "claims_zone") {
      canvasData.push(zoneFromTemplate(zone, { fill: guideline?.primary_color ?? "#111827", body_size: guideline?.body_size ?? 18 }, claimsZoneText));
    } else if (zone.zone_type === "safety_info") {
      canvasData.push(zoneFromTemplate(zone, { fill: "#6b7280", body_size: 12 }, safetyZoneText));
    } else {
      canvasData.push(placeholderZone(zone, guideline?.primary_color ?? "#0B2545"));
    }
  }

  // A real document, already in the review workflow.
  const created = await createDocument(db, tenantId, args.actingUserId, {
    document_type_id: null,
    objectTypeId: args.objectTypeId,
    title: args.titleOverride?.trim() || `${brand.name} — ${args.brief.slice(0, 80)}`,
    data: { brand_id: args.brandId },
  });
  await tdb.run(
    "UPDATE documents SET document_type_id = ?, target_country = ?, campaign_id = ? WHERE id = ?",
    [args.documentTypeId, canonicalCountryCode(args.countryCode) ?? args.countryCode.toUpperCase(), args.campaignId ?? null, created.documentId],
  );
  const instance = await createDesignInstance(tdb, { documentId: created.documentId, templateId: template.id, savedBy: args.actingUserId });
  await saveDesignInstance(tdb, created.documentId, { canvasData, savedBy: args.actingUserId });

  // F14 — this document is AI-drafted, and every approval signed on it from
  // here on records that fact on its own (immutable) transition row.
  await markDocumentAiGenerated(db, tenantId, created.documentId, "brief_generation", auditId);
  await linkAiInteractionResult(db, tenantId, auditId, { documentId: created.documentId });

  const flaggedTerms = await listScreeningTermStrings(tdb);
  const creativeText = Object.values(creative).filter((v): v is string => typeof v === "string").join("\n");
  const screen = screenClaimText(creativeText, rules, flaggedTerms);
  const preCheckSuggested = await runRuleBasedPreCheck(tdb, created.documentId);

  return {
    documentId: created.documentId,
    documentNumber: created.documentNumber,
    personaApplied: persona ? { id: persona.id, code: persona.persona_code, name: persona.persona_name } : null,
    designInstanceId: instance.id,
    // claimRefs (from fetchClaimPiReferences) only contains claims that HAVE a
    // PI section linked — a claim with no PI reference (e.g. a dosing claim)
    // is still assembled into the document's claims_zone, so it must still be
    // reported here. Show every selected claim, filling in a PI reference
    // where one exists and null otherwise, instead of silently dropping
    // claims without one.
    claimsUsed: claims.map((c) => {
      const ref = claimRefs.find((r) => r.claimId === c.id);
      return ref ?? { claimId: c.id, claimText: c.claim_text, sectionName: null, pageReference: null };
    }),
    safetyClaimsPaired: safetyPairing.paired,
    unpairedClaimIds: safetyPairing.unpairedClaimIds,
    complianceFindings: screen.findings,
    passed: screen.passed,
    preCheckSuggested,
    disclaimer: "AI-assisted first draft. Claims and safety text are pulled verbatim from your approved library — headline/body copy is AI-drafted framing and still requires Medical/Legal/Regulatory review.",
  };
}
