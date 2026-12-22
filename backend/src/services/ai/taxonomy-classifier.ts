/**
 * AI auto-classification of content against the tenant's own taxonomy (F8),
 * extended with the rest of the metadata a document or brief needs (F5).
 *
 * ---------------------------------------------------------------------------
 * THE ONE RULE THIS MODULE IS BUILT AROUND
 * ---------------------------------------------------------------------------
 * The model may only ever CHOOSE FROM the tenant's existing reference data. It
 * is handed the candidate list for each dimension — the real rows, with their
 * real ids — and every value it returns is checked back against that list
 * before it leaves this module. A brand id, therapy id or indication the model
 * invented is dropped, not stored.
 *
 * That matters more here than it would in a general-purpose classifier: in this
 * system a brand and a molecule are regulatory facts about a medicine, and a
 * hallucinated indication attached to promotional material is precisely the
 * kind of error MLR review exists to catch. Constraining the output to real ids
 * means the worst case is a WRONG suggestion the author corrects, never a
 * FABRICATED entity that did not previously exist.
 *
 * ---------------------------------------------------------------------------
 * SUGGESTIONS, NEVER WRITES
 * ---------------------------------------------------------------------------
 * Nothing here updates a document. It returns suggestions with confidence
 * scores; the author confirms or overrides them in the UI. The caller decides
 * what to do with a low-confidence answer — this module reports the number
 * rather than silently dropping below a threshold, so the threshold stays a
 * product decision and not a hidden one.
 *
 * A dimension with no candidate rows (a tenant that has not populated
 * indications, say) simply yields no suggestion for that dimension.
 */

import type { TenantDb } from "../../db/pg/tenantDb.js";
import { AI_MODEL, AiUnavailableError, completeText, isAiAvailable } from "../aiClient.js";
import { tryParseJsonObject } from "../aiLocalization.js";
import { logger } from "../../lib/logger.js";

export const AUDIENCE_VALUES = [
  "hcp_specialist",
  "hcp_primary_care",
  "pharmacist",
  "nurse",
  "patient",
  "payer",
  "internal",
] as const;

export const PRIORITY_VALUES = ["low", "medium", "high", "urgent"] as const;

export const CONTENT_CLASSES = ["promotional", "non_promotional"] as const;

export interface Suggestion {
  field: string;
  /** Human-readable label for the chosen row (what the UI shows). */
  value: string | null;
  /** The reference-data id, when the field is an id field. */
  value_id: number | null;
  confidence: number;
  rationale?: string | null;
}

export interface TaxonomyClassification {
  suggestions: Suggestion[];
  /** Convenience map of field → value_id/value, for pre-filling a form. */
  values: Record<string, unknown>;
  model_used: string;
  response_time_ms: number;
  /** Everything the model was shown — captured for the AI audit trail (F13). */
  system_prompt: string;
  user_prompt: string;
  raw_response: string;
  source_data_used: Record<string, unknown>;
}

interface Candidate { id: number; label: string; hint?: string | null }

interface Catalogue {
  contentTypes: Candidate[];
  brands: Candidate[];
  therapyAreas: Candidate[];
  molecules: Candidate[];
  indications: Candidate[];
  countries: Candidate[];
  languages: Candidate[];
  channels: Candidate[];
}

async function loadCatalogue(tdb: TenantDb): Promise<Catalogue> {
  const [contentTypes, brands, therapyAreas, molecules, indications, countries, languages, channels] =
    await Promise.all([
      tdb.all<Candidate>(
        `SELECT id, type_label AS label, category AS hint
           FROM content_taxonomy WHERE is_active = 1 ORDER BY display_order`,
      ),
      tdb.all<Candidate>("SELECT id, name AS label FROM brands WHERE status = 'active' ORDER BY name"),
      tdb.all<Candidate>("SELECT id, name AS label FROM therapy_areas WHERE status = 'active' ORDER BY name"),
      tdb.all<Candidate>(
        "SELECT id, inn_name AS label, therapeutic_class AS hint FROM molecules ORDER BY inn_name",
      ),
      // `indications.label` — NOT `name`; the column was checked against the
      // live schema before this query was written.
      tdb.all<Candidate>(
        "SELECT id, label FROM indications WHERE is_active = 1 ORDER BY display_order NULLS LAST, label",
      ),
      tdb.all<Candidate>(
        "SELECT id, country_code AS label, country_name AS hint FROM countries_in_scope ORDER BY country_code",
      ),
      tdb.all<Candidate>("SELECT id, name AS label, slug AS hint FROM languages WHERE status = 'active' ORDER BY sort_order, name"),
      tdb.all<Candidate>("SELECT id, name AS label FROM methods_of_delivery WHERE status = 'active' ORDER BY name"),
    ]);
  return { contentTypes, brands, therapyAreas, molecules, indications, countries, languages, channels };
}

function renderCandidates(name: string, rows: Candidate[]): string {
  if (rows.length === 0) return `${name}: (none configured — return null for this field)`;
  return `${name}:\n${rows.map((r) => `  - id ${r.id}: ${r.label}${r.hint ? ` (${r.hint})` : ""}`).join("\n")}`;
}

const SYSTEM_PREAMBLE = [
  "You classify pharmaceutical content against a company's OWN configured reference data.",
  "",
  "ABSOLUTE RULES:",
  "1. For every id field, you may ONLY return an id that appears in the candidate list given below. Never invent an id. Never invent a brand, molecule, therapy area or indication that is not listed.",
  "2. If the text does not give you enough evidence for a field, return null for it and a confidence of 0. A null is always better than a guess.",
  "3. Never infer a medical indication, a therapy area or a molecule from the brand name alone unless the candidate list makes the association explicit.",
  "4. confidence is a number from 0 to 1 describing how well the TEXT supports the choice — not how plausible the choice is in general.",
  "",
  "Return ONLY a JSON object, with no surrounding prose, using exactly these keys:",
  "{",
  '  "content_type_id": number|null, "content_type_confidence": number,',
  '  "content_class": "promotional"|"non_promotional"|null, "content_class_confidence": number,',
  '  "brand_id": number|null, "brand_confidence": number,',
  '  "therapy_id": number|null, "therapy_confidence": number,',
  '  "molecule_id": number|null, "molecule_confidence": number,',
  '  "indication_id": number|null, "indication_confidence": number,',
  '  "audience": string|null, "audience_confidence": number,',
  '  "language_id": number|null, "language_confidence": number,',
  '  "target_country_ids": number[], "target_countries_confidence": number,',
  '  "distribution_channel_ids": number[], "distribution_channels_confidence": number,',
  '  "priority": "low"|"medium"|"high"|"urgent"|null, "priority_confidence": number,',
  '  "rationale": string',
  "}",
].join("\n");

export function buildClassifierSystemPrompt(cat: Catalogue): string {
  return [
    SYSTEM_PREAMBLE,
    "",
    "CANDIDATE VALUES — you may only choose from these:",
    renderCandidates("Content types", cat.contentTypes),
    renderCandidates("Brands", cat.brands),
    renderCandidates("Therapy areas", cat.therapyAreas),
    renderCandidates("Molecules", cat.molecules),
    renderCandidates("Indications", cat.indications),
    renderCandidates("Countries in scope", cat.countries),
    renderCandidates("Languages", cat.languages),
    renderCandidates("Distribution channels / methods of delivery", cat.channels),
    "",
    `Audience must be one of: ${AUDIENCE_VALUES.join(", ")} — or null.`,
    `Priority must be one of: ${PRIORITY_VALUES.join(", ")} — or null.`,
  ].join("\n");
}

function clampConfidence(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

/** Accept an id ONLY if it is one of the candidates we offered. */
function acceptId(rows: Candidate[], raw: unknown): Candidate | null {
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return rows.find((r) => r.id === n) ?? null;
}

function acceptIdList(rows: Candidate[], raw: unknown): Candidate[] {
  if (!Array.isArray(raw)) return [];
  const out: Candidate[] = [];
  for (const entry of raw) {
    const hit = acceptId(rows, entry);
    if (hit && !out.some((o) => o.id === hit.id)) out.push(hit);
  }
  return out;
}

function acceptEnum<T extends string>(allowed: readonly T[], raw: unknown): T | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  return (allowed as readonly string[]).includes(v) ? (v as T) : null;
}

export interface ClassifyOptions {
  /** Extra context the caller already knows — narrows the model's job. */
  hints?: { brandId?: number | null; countryCode?: string | null; contentType?: string | null };
  maxTokens?: number;
}

export async function classifyContent(
  tdb: TenantDb,
  text: string,
  opts: ClassifyOptions = {},
): Promise<TaxonomyClassification> {
  if (!isAiAvailable()) throw new AiUnavailableError();
  const trimmed = (text ?? "").trim();
  if (!trimmed) throw new Error("no text supplied to classify");

  const cat = await loadCatalogue(tdb);
  const system = buildClassifierSystemPrompt(cat);

  const hintLines: string[] = [];
  if (opts.hints?.brandId != null) hintLines.push(`The author has already selected brand id ${opts.hints.brandId}.`);
  if (opts.hints?.countryCode) hintLines.push(`The author has already selected country ${opts.hints.countryCode}.`);
  if (opts.hints?.contentType) hintLines.push(`The author has already marked this as ${opts.hints.contentType}.`);

  const userPrompt = [
    ...(hintLines.length ? [...hintLines, ""] : []),
    "Classify the following content:",
    "---",
    trimmed.slice(0, 12_000),
    "---",
  ].join("\n");

  const startedAt = Date.now();
  const raw = await completeText({ system, prompt: userPrompt, maxTokens: opts.maxTokens ?? 900 });
  const responseTimeMs = Date.now() - startedAt;

  const parsed = tryParseJsonObject(raw);
  if (!parsed) {
    logger.warn({ responseTimeMs }, "taxonomy-classifier: model did not return parseable JSON");
  }
  const p = (parsed ?? {}) as Record<string, unknown>;

  const suggestions: Suggestion[] = [];
  const values: Record<string, unknown> = {};

  const pushId = (field: string, rows: Candidate[], idKey: string, confKey: string) => {
    if (rows.length === 0) return;
    const hit = acceptId(rows, p[idKey]);
    const confidence = hit ? clampConfidence(p[confKey]) : 0;
    suggestions.push({
      field,
      value: hit?.label ?? null,
      value_id: hit?.id ?? null,
      confidence,
    });
    if (hit) values[field] = hit.id;
  };

  pushId("content_type_id", cat.contentTypes, "content_type_id", "content_type_confidence");
  pushId("brand_id", cat.brands, "brand_id", "brand_confidence");
  pushId("therapy_id", cat.therapyAreas, "therapy_id", "therapy_confidence");
  pushId("molecule_id", cat.molecules, "molecule_id", "molecule_confidence");
  pushId("indication_id", cat.indications, "indication_id", "indication_confidence");
  pushId("language_id", cat.languages, "language_id", "language_confidence");

  const contentClass = acceptEnum(CONTENT_CLASSES, p.content_class);
  suggestions.push({
    field: "content_type",
    value: contentClass,
    value_id: null,
    confidence: contentClass ? clampConfidence(p.content_class_confidence) : 0,
  });
  if (contentClass) values.content_type = contentClass;

  const audience = acceptEnum(AUDIENCE_VALUES, p.audience);
  suggestions.push({
    field: "audience",
    value: audience,
    value_id: null,
    confidence: audience ? clampConfidence(p.audience_confidence) : 0,
  });
  if (audience) values.audience = audience;

  const priority = acceptEnum(PRIORITY_VALUES, p.priority);
  suggestions.push({
    field: "priority",
    value: priority,
    value_id: null,
    confidence: priority ? clampConfidence(p.priority_confidence) : 0,
  });
  if (priority) values.priority = priority;

  if (cat.countries.length > 0) {
    const picked = acceptIdList(cat.countries, p.target_country_ids);
    suggestions.push({
      field: "target_countries",
      value: picked.length ? picked.map((c) => c.label).join(", ") : null,
      value_id: null,
      confidence: picked.length ? clampConfidence(p.target_countries_confidence) : 0,
    });
    if (picked.length) values.target_countries = picked.map((c) => c.label);
  }

  if (cat.channels.length > 0) {
    const picked = acceptIdList(cat.channels, p.distribution_channel_ids);
    suggestions.push({
      field: "distribution_channels",
      value: picked.length ? picked.map((c) => c.label).join(", ") : null,
      value_id: null,
      confidence: picked.length ? clampConfidence(p.distribution_channels_confidence) : 0,
    });
    if (picked.length) values.distribution_channels = picked.map((c) => c.id);
  }

  const rationale = typeof p.rationale === "string" ? p.rationale : null;
  if (rationale) {
    for (const s of suggestions) s.rationale = s.rationale ?? null;
  }

  return {
    suggestions,
    values,
    model_used: AI_MODEL,
    response_time_ms: responseTimeMs,
    system_prompt: system,
    user_prompt: userPrompt,
    raw_response: raw,
    source_data_used: {
      content_type_ids: cat.contentTypes.map((c) => c.id),
      brand_ids: cat.brands.map((c) => c.id),
      therapy_area_ids: cat.therapyAreas.map((c) => c.id),
      molecule_ids: cat.molecules.map((c) => c.id),
      indication_ids: cat.indications.map((c) => c.id),
      country_ids: cat.countries.map((c) => c.id),
      language_ids: cat.languages.map((c) => c.id),
      channel_ids: cat.channels.map((c) => c.id),
      rationale,
    },
  };
}
