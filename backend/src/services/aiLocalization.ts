// Phase 6 — AI localization agent. Translates an approved document's title
// and text fields into a target language for a target country, screens the
// result against that country's regulatory rules, and saves it as a new
// draft document linked back to the source.
//
// This flow intentionally writes both layers of the relationship:
// - document_translations stores translation-workflow state for the source
//   document / target language pair and drives the translation UI
// - document_references keeps the generic “localization” edge for cross-linking
//   and “Where Used” lookups.
import type { Db } from "../db/pg/index.js";
import type { TenantDb } from "../db/pg/tenantDb.js";
import { canonicalCountryCode } from "../lib/countryCodes.js";
import { completeTextWithUsage, isAiAvailable, AiUnavailableError } from "./aiClient.js";
import { linkAiInteractionResult, recordAiInteraction } from "./ai/audit-trail.js";
import { markDocumentAiGenerated } from "./ai/influence.js";
import { screenClaimText, type ComplianceFinding } from "./complianceScreen.js";
import { listScreeningTermStrings } from "./complianceScreeningTerms.js";
import { createDocument } from "./document.js";
import { extractTextFields } from "./documentText.js";
import { listRegulatoryRules } from "./regulatoryRules.js";

export interface ClaimMappingEntry {
  source_claim_id: number;
  source_claim_text: string;
  target_claim_id: number | null;
  target_claim_text: string | null;
  mapping_status: "mapped" | "different_wording" | "not_approved";
}

export interface RegulatoryDifference {
  rule_type: "added" | "removed" | "different";
  source_rule: string | null;
  target_rule: string | null;
  action_needed: string;
}

export interface LocalizeDocumentArgs {
  documentId: number;
  targetLanguageName: string; // e.g. "French", "Hindi" — a display name, not a code, so the model gets an unambiguous instruction
  targetCountryCode: string;
  actingUserId: number;
}

export interface LocalizeDocumentResult {
  sourceDocumentId: number;
  targetDocumentId: number;
  targetDocumentNumber: string;
  targetTitle: string;
  complianceFindings: ComplianceFinding[];
  passed: boolean;
  disclaimer: string;
}

export interface TranslateDocumentContentResult {
  targetTitle: string;
  data: Record<string, unknown>;
  auditId: number | null;
}

interface SourceDocRow {
  id: number;
  tenant_id: number;
  object_type_id: number;
  document_type_id: number;
  title: string;
  brand_id: number | null;
  molecule_id: number | null;
  therapy_area_id: number | null;
  sku_id: number | null;
  product_id: number | null;
  content_type: string | null;
  target_country: string | null;
  current_version_id: number | null;
  version_number: number;
}

function languageCodeFromName(value: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized || "untitled";
}

export function tryParseJsonObject(text: string): Record<string, unknown> | null {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Generate localized copy without creating a document or translation link. */
export async function translateDocumentContent(
  db: Db, tdb: TenantDb, tenantId: number, args: LocalizeDocumentArgs,
): Promise<TranslateDocumentContentResult> {
  if (!isAiAvailable()) throw new AiUnavailableError();
  const doc = await tdb.get<SourceDocRow>(
    "SELECT id, tenant_id, object_type_id, title, document_type_id, current_version_id, version_number FROM documents WHERE id = ?",
    [args.documentId],
  );
  if (!doc) throw new Error(`document ${args.documentId} not found`);
  const version = doc.current_version_id
    ? await tdb.get<{ data_json: string }>("SELECT data_json FROM document_versions WHERE id = ?", [doc.current_version_id])
    : undefined;
  const originalData: Record<string, unknown> = version ? JSON.parse(version.data_json) : {};
  const rules = await tdb.all<{ rule_key: string; rule_text: string; severity: string }>(
    "SELECT rule_key, rule_text, severity FROM regulatory_rules WHERE country_code = ?", [args.targetCountryCode.toUpperCase()],
  );
  const translatable = { title: doc.title, ...extractTextFields(originalData) };
  const system = [
    `You translate pharmaceutical promotional content into ${args.targetLanguageName} for the ${args.targetCountryCode.toUpperCase()} market.`,
    "Input is a JSON object mapping field names to English text. Respond with ONLY a JSON object with the exact same keys, values replaced by their translation.",
    "Preserve any {{merge_field}} tokens exactly as written — never translate the text inside {{ }}.",
    "Do not add, remove, or reinterpret clinical claims — translate meaning faithfully, do not invent content.",
    ...rules.map((r) => `Regulatory constraint (${r.severity}): ${r.rule_text}`),
  ].join("\n");
  const maxTokens = 2048;
  const userPrompt = JSON.stringify(translatable);
  const completion = await completeTextWithUsage({ system, prompt: userPrompt, maxTokens });
  const auditId = await recordAiInteraction(db, {
    tenantId, userId: args.actingUserId, surface: "localization", documentId: doc.id,
    userPrompt, systemPrompt: system,
    sourceDataUsed: {
      source_document_id: doc.id, source_version_id: doc.current_version_id,
      target_language: args.targetLanguageName, target_country_code: args.targetCountryCode.toUpperCase(),
      translated_field_keys: Object.keys(translatable), regulatory_rule_keys: rules.map((r) => r.rule_key),
    },
    rawResponse: completion.text, modelUsed: completion.model, maxTokens,
    inputTokens: completion.inputTokens, outputTokens: completion.outputTokens, responseTimeMs: completion.responseTimeMs,
  });
  const translated = tryParseJsonObject(completion.text);
  if (!translated) throw new Error("AI did not return a parseable translation");
  const { title: rawTitle, ...translatedFields } = translated;
  return {
    targetTitle: typeof rawTitle === "string" && rawTitle.trim() ? rawTitle : doc.title,
    data: { ...originalData, ...translatedFields },
    auditId,
  };
}

export async function computeClaimsMappingAndRegulatoryDiff(
  tdb: TenantDb,
  sourceDocumentId: number,
  source: Pick<SourceDocRow, "id" | "target_country" | "brand_id" | "molecule_id">,
  targetCountryCode: string,
): Promise<{ claimsMapping: ClaimMappingEntry[]; regulatoryDifferences: RegulatoryDifference[] }> {
  const sourceClaims = await tdb.all<{ id: number; claim_text: string; claim_type: string; molecule_id: number | null; brand_id: number | null }>(
    `SELECT c.id, c.claim_text, c.claim_type, c.molecule_id, c.brand_id
       FROM document_claims dc JOIN claims c ON c.id = dc.claim_id
      WHERE dc.document_id = ?`,
    [sourceDocumentId],
  );

  const claimsMapping: ClaimMappingEntry[] = [];
  const usedTargetIds = new Set<number>();
  for (const sc of sourceClaims) {
    let target: { id: number; claim_text: string } | undefined;
    let status: ClaimMappingEntry["mapping_status"] = "not_approved";
    const productClause = sc.molecule_id != null ? "c2.molecule_id = ?" : sc.brand_id != null ? "c2.brand_id = ?" : null;
    const productParam = sc.molecule_id ?? sc.brand_id;
    if (productClause) {
      const candidates = await tdb.all<{ id: number; claim_text: string }>(
        `SELECT DISTINCT c2.id, c2.claim_text
           FROM claims c2
           JOIN document_claims dc2 ON dc2.claim_id = c2.id
           JOIN documents d2 ON d2.id = dc2.document_id
          WHERE ${productClause} AND c2.claim_type = ? AND c2.approval_status = 'approved'
            AND ${"d2.target_country"} = ?
          ORDER BY c2.id`,
        [productParam, sc.claim_type, targetCountryCode.toUpperCase()],
      );
      const available = candidates.filter((c) => !usedTargetIds.has(c.id));
      target = available.find((c) => c.claim_text === sc.claim_text);
      if (target) {
        status = "mapped";
      } else if (available.length > 0) {
        target = available[0];
        status = "different_wording";
      }
      if (target) usedTargetIds.add(target.id);
    }
    claimsMapping.push({
      source_claim_id: sc.id,
      source_claim_text: sc.claim_text,
      target_claim_id: target?.id ?? null,
      target_claim_text: target?.claim_text ?? null,
      mapping_status: status,
    });
  }

  const regulatoryDifferences: RegulatoryDifference[] = [];
  if (source.target_country) {
    const [sourceRules, targetRules] = await Promise.all([
      listRegulatoryRules(tdb, { countryCode: source.target_country }),
      listRegulatoryRules(tdb, { countryCode: targetCountryCode }),
    ]);
    const byKeySource = new Map(sourceRules.map((r) => [r.rule_key, r]));
    const byKeyTarget = new Map(targetRules.map((r) => [r.rule_key, r]));
    for (const [key, rule] of byKeyTarget) {
      if (!byKeySource.has(key)) {
        regulatoryDifferences.push({
          rule_type: "added",
          source_rule: null,
          target_rule: rule.rule_text,
          action_needed: `Add: ${rule.rule_text} (${targetCountryCode} requirement)`,
        });
      } else if (byKeySource.get(key)!.rule_text !== rule.rule_text) {
        regulatoryDifferences.push({
          rule_type: "different",
          source_rule: byKeySource.get(key)!.rule_text,
          target_rule: rule.rule_text,
          action_needed: `Update: ${rule.rule_text}`,
        });
      }
    }
    for (const [key, rule] of byKeySource) {
      if (!byKeyTarget.has(key)) {
        regulatoryDifferences.push({
          rule_type: "removed",
          source_rule: rule.rule_text,
          target_rule: null,
          action_needed: `Remove: ${rule.rule_text} (${source.target_country}-specific)`,
        });
      }
    }
  }

  return { claimsMapping, regulatoryDifferences };
}

export async function localizeDocument(
  db: Db,
  tdb: TenantDb,
  tenantId: number,
  args: LocalizeDocumentArgs,
): Promise<LocalizeDocumentResult> {
  if (!isAiAvailable()) throw new AiUnavailableError();

  const doc = await tdb.get<SourceDocRow>(
    "SELECT id, tenant_id, object_type_id, title, brand_id, molecule_id, therapy_area_id, sku_id, product_id, content_type, target_country, document_type_id, current_version_id, version_number FROM documents WHERE id = ?",
    [args.documentId],
  );
  if (!doc) throw new Error(`document ${args.documentId} not found`);

  const version = doc.current_version_id
    ? await tdb.get<{ data_json: string }>("SELECT data_json FROM document_versions WHERE id = ?", [doc.current_version_id])
    : undefined;
  const originalData: Record<string, unknown> = version ? JSON.parse(version.data_json) : {};

  const rules = await tdb.all<{ rule_key: string; rule_text: string; severity: string }>(
    "SELECT rule_key, rule_text, severity FROM regulatory_rules WHERE country_code = ?",
    [args.targetCountryCode.toUpperCase()],
  );

  const translatable = { title: doc.title, ...extractTextFields(originalData) };
  const system = [
    `You translate pharmaceutical promotional content into ${args.targetLanguageName} for the ${args.targetCountryCode.toUpperCase()} market.`,
    "Input is a JSON object mapping field names to English text. Respond with ONLY a JSON object with the exact same keys, values replaced by their translation.",
    "Preserve any {{merge_field}} tokens exactly as written — never translate the text inside {{ }}.",
    "Do not add, remove, or reinterpret clinical claims — translate meaning faithfully, do not invent content.",
    ...rules.map((r) => `Regulatory constraint (${r.severity}): ${r.rule_text}`),
  ].join("\n");

  const MAX_TOKENS = 2048;
  const userPrompt = JSON.stringify(translatable);
  const completion = await completeTextWithUsage({ system, prompt: userPrompt, maxTokens: MAX_TOKENS });
  const raw = completion.text;

  // F13 — recorded before parsing, so an unparseable reply (which throws just
  // below) still leaves evidence of what the model was asked and what it said.
  const auditId = await recordAiInteraction(db, {
    tenantId,
    userId: args.actingUserId,
    surface: "localization",
    documentId: doc.id,
    userPrompt,
    systemPrompt: system,
    sourceDataUsed: {
      source_document_id: doc.id,
      source_version_id: doc.current_version_id,
      target_language: args.targetLanguageName,
      target_country_code: args.targetCountryCode.toUpperCase(),
      translated_field_keys: Object.keys(translatable),
      regulatory_rule_keys: rules.map((r) => r.rule_key),
    },
    rawResponse: raw,
    modelUsed: completion.model,
    maxTokens: MAX_TOKENS,
    inputTokens: completion.inputTokens,
    outputTokens: completion.outputTokens,
    responseTimeMs: completion.responseTimeMs,
  });

  const translated = tryParseJsonObject(raw);
  if (!translated) throw new Error("AI did not return a parseable translation");

  const { title: rawTitle, ...translatedFields } = translated;
  const targetTitle = typeof rawTitle === "string" && rawTitle.trim() ? rawTitle : doc.title;
  const mergedData = { ...originalData, ...translatedFields };

  const allTranslatedText = Object.values(translated).filter((v): v is string => typeof v === "string").join(" \n ");
  const flaggedTerms = await listScreeningTermStrings(tdb);
  const screen = screenClaimText(allTranslatedText, rules, flaggedTerms);

  const created = await createDocument(db, tenantId, args.actingUserId, {
    objectTypeId: doc.object_type_id,
    document_type_id: doc.document_type_id,
    title: targetTitle,
    data: mergedData,
  });

  const targetCountry = canonicalCountryCode(args.targetCountryCode) ?? args.targetCountryCode.toUpperCase();
  const targetLanguageCode = languageCodeFromName(args.targetLanguageName);

  await tdb.run(
    "UPDATE documents SET brand_id = ?, molecule_id = ?, therapy_area_id = ?, sku_id = ?, product_id = ?, document_type_id = ?, content_type = ?, target_country = ? WHERE id = ?",
    [doc.brand_id, doc.molecule_id, doc.therapy_area_id, doc.sku_id, doc.product_id, doc.document_type_id, doc.content_type, targetCountry, created.documentId],
  );

  const { claimsMapping, regulatoryDifferences } = await computeClaimsMappingAndRegulatoryDiff(
    tdb, doc.id, doc, targetCountry,
  );

  for (const m of claimsMapping) {
    if (m.target_claim_id != null) {
      await tdb.run(
        "INSERT INTO document_claims (document_id, claim_id, added_by) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
        [created.documentId, m.target_claim_id, args.actingUserId],
      );
    }
  }

  await tdb.run(
    `INSERT INTO document_translations (
       source_document_id, translated_document_id,
       target_language_code, target_language_label, target_country_code,
       translation_status, source_version_at_translation, created_by,
       claims_mapping, regulatory_differences, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, now())
     ON CONFLICT (source_document_id, target_language_code) DO UPDATE SET
       translated_document_id = excluded.translated_document_id,
       target_language_label = excluded.target_language_label,
       target_country_code = excluded.target_country_code,
       translation_status = excluded.translation_status,
       source_version_at_translation = excluded.source_version_at_translation,
       claims_mapping = excluded.claims_mapping,
       regulatory_differences = excluded.regulatory_differences,
       updated_at = now()`,
    [
      doc.id, created.documentId, targetLanguageCode, args.targetLanguageName,
      targetCountry, "assigned", doc.version_number, args.actingUserId,
      JSON.stringify(claimsMapping), JSON.stringify(regulatoryDifferences),
    ],
  );

  await tdb.run(
    `INSERT INTO document_references (source_document_id, target_document_id, reference_type)
     VALUES (?, ?, 'localization') ON CONFLICT DO NOTHING`,
    [doc.id, created.documentId],
  );

  // F14 — the localized document is AI-drafted in its own right.
  await markDocumentAiGenerated(db, tenantId, created.documentId, "localization", auditId);
  await linkAiInteractionResult(db, tenantId, auditId, { documentId: created.documentId });

  return {
    sourceDocumentId: doc.id,
    targetDocumentId: created.documentId,
    targetDocumentNumber: created.documentNumber,
    targetTitle,
    complianceFindings: screen.findings,
    passed: screen.passed,
    disclaimer: "AI-generated localization draft. Requires Medical/Legal/Regulatory + native-speaker review before use.",
  };
}