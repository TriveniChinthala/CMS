/**
 * HCP personas (F2, F10) — the audience half of a generation prompt.
 *
 * WHAT CHANGED AND WHY IT MATTERS
 * -------------------------------
 * Audience used to reach the prompt as a bare string the author typed. A model
 * told "Endocrinologist" has to infer what that implies about clinical depth,
 * tone and terminology, and it infers differently on every call — so two pieces
 * for the same audience came back pitched differently for no reason anybody
 * chose. A persona states it once, as tenant configuration an MLR team can
 * review and version like any other rulebook.
 *
 * THE HARD LINE THIS MODULE KEEPS
 * -------------------------------
 * `ai_instructions` is guidance about HOW TO COMMUNICATE, never about what is
 * true of a medicine. buildPersonaPromptBlock emits it under a heading that says
 * so, immediately followed by the standing constraint that claims and safety
 * text come only from the approved source material in the prompt. That ordering
 * is deliberate: the persona block is the LAST thing to influence style and must
 * never be read as licence to introduce content.
 */

import type { TenantDb } from "../../db/pg/tenantDb.js";

export const CLINICAL_DEPTHS = ["basic", "standard", "deep"] as const;
export const PREFERRED_TONES = [
  "clinical", "practical", "technical", "supportive", "promotional",
] as const;
export const TERMINOLOGY_LEVELS = ["lay", "general", "specialist"] as const;

export interface HcpPersonaRow {
  id: number;
  persona_code: string;
  persona_name: string;
  specialty: string;
  sub_specialty: string | null;
  practice_setting: string | null;
  clinical_depth: string;
  preferred_tone: string;
  terminology_level: string;
  content_preferences: Record<string, unknown>;
  ai_instructions: string | null;
  is_active: boolean;
  created_at?: string;
  updated_at?: string;
}

const PERSONA_COLUMNS = `id, persona_code, persona_name, specialty, sub_specialty,
        practice_setting, clinical_depth, preferred_tone, terminology_level,
        content_preferences, ai_instructions, is_active, created_at, updated_at`;

export async function listPersonas(
  tdb: TenantDb, opts: { activeOnly?: boolean } = {},
): Promise<HcpPersonaRow[]> {
  return tdb.all<HcpPersonaRow>(
    `SELECT ${PERSONA_COLUMNS} FROM hcp_personas
      ${opts.activeOnly ? "WHERE is_active = true" : ""}
      ORDER BY persona_name`,
  );
}

export async function getPersona(tdb: TenantDb, id: number): Promise<HcpPersonaRow | null> {
  const row = await tdb.get<HcpPersonaRow>(
    `SELECT ${PERSONA_COLUMNS} FROM hcp_personas WHERE id = ?`, [id],
  );
  return row ?? null;
}

export async function getPersonaByCode(
  tdb: TenantDb, code: string,
): Promise<HcpPersonaRow | null> {
  const row = await tdb.get<HcpPersonaRow>(
    `SELECT ${PERSONA_COLUMNS} FROM hcp_personas WHERE persona_code = ? AND is_active = true`,
    [code],
  );
  return row ?? null;
}

/**
 * Best-effort resolution from whatever the caller has.
 *
 * Tries the persona code first, then a case-insensitive match on the persona
 * name or specialty — because the brief wizard's audience field was free text
 * for a long time and existing briefs say things like "Endocrinologists". A
 * miss returns null and the caller falls back to its previous bare-string
 * behaviour, so nothing breaks for a tenant with no personas configured.
 */
export async function resolvePersona(
  tdb: TenantDb, hint: string | null | undefined,
): Promise<HcpPersonaRow | null> {
  const value = (hint ?? "").trim();
  if (!value) return null;

  const byCode = await getPersonaByCode(tdb, value);
  if (byCode) return byCode;

  const rows = await listPersonas(tdb, { activeOnly: true });
  const needle = value.toLowerCase().replace(/s$/, "");
  return (
    rows.find((r) => r.persona_name.toLowerCase().replace(/s$/, "") === needle)
    ?? rows.find((r) => r.specialty.toLowerCase().replace(/s$/, "") === needle)
    ?? rows.find((r) => r.persona_name.toLowerCase().includes(needle))
    ?? null
  );
}

export class PersonaValidationError extends Error {
  constructor(message: string) { super(message); this.name = "PersonaValidationError"; }
}

export interface PersonaInput {
  persona_code?: unknown;
  persona_name?: unknown;
  specialty?: unknown;
  sub_specialty?: unknown;
  practice_setting?: unknown;
  clinical_depth?: unknown;
  preferred_tone?: unknown;
  terminology_level?: unknown;
  content_preferences?: unknown;
  ai_instructions?: unknown;
  is_active?: unknown;
}

function str(v: unknown): string { return typeof v === "string" ? v.trim() : ""; }

function enumOr<T extends string>(
  allowed: readonly T[], v: unknown, fallback: T, field: string,
): T {
  const s = str(v).toLowerCase();
  if (!s) return fallback;
  if (!(allowed as readonly string[]).includes(s)) {
    throw new PersonaValidationError(`${field} must be one of: ${allowed.join(", ")}`);
  }
  return s as T;
}

function normalise(input: PersonaInput, existing?: HcpPersonaRow) {
  const code = str(input.persona_code) || existing?.persona_code || "";
  const name = str(input.persona_name) || existing?.persona_name || "";
  const specialty = str(input.specialty) || existing?.specialty || "";
  if (!code) throw new PersonaValidationError("persona_code is required");
  if (!/^[a-z0-9_]+$/.test(code)) {
    throw new PersonaValidationError("persona_code must be lower-case letters, digits and underscores");
  }
  if (!name) throw new PersonaValidationError("persona_name is required");
  if (!specialty) throw new PersonaValidationError("specialty is required");

  let prefs: Record<string, unknown> = existing?.content_preferences ?? {};
  if (input.content_preferences !== undefined) {
    const raw = input.content_preferences;
    if (typeof raw === "string") {
      if (raw.trim()) {
        try { prefs = JSON.parse(raw) as Record<string, unknown>; }
        catch { throw new PersonaValidationError("content_preferences must be valid JSON"); }
      } else prefs = {};
    } else if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
      prefs = raw as Record<string, unknown>;
    } else {
      throw new PersonaValidationError("content_preferences must be a JSON object");
    }
  }

  return {
    code,
    name,
    specialty,
    subSpecialty: input.sub_specialty !== undefined
      ? (str(input.sub_specialty) || null) : (existing?.sub_specialty ?? null),
    practiceSetting: input.practice_setting !== undefined
      ? (str(input.practice_setting) || null) : (existing?.practice_setting ?? null),
    clinicalDepth: enumOr(
      CLINICAL_DEPTHS, input.clinical_depth,
      (existing?.clinical_depth as typeof CLINICAL_DEPTHS[number]) ?? "standard", "clinical_depth",
    ),
    preferredTone: enumOr(
      PREFERRED_TONES, input.preferred_tone,
      (existing?.preferred_tone as typeof PREFERRED_TONES[number]) ?? "clinical", "preferred_tone",
    ),
    terminologyLevel: enumOr(
      TERMINOLOGY_LEVELS, input.terminology_level,
      (existing?.terminology_level as typeof TERMINOLOGY_LEVELS[number]) ?? "specialist", "terminology_level",
    ),
    prefs,
    aiInstructions: input.ai_instructions !== undefined
      ? (str(input.ai_instructions) || null) : (existing?.ai_instructions ?? null),
    isActive: input.is_active !== undefined
      ? input.is_active !== false : (existing?.is_active ?? true),
  };
}

export async function createPersona(tdb: TenantDb, input: PersonaInput): Promise<HcpPersonaRow> {
  const n = normalise(input);
  const clash = await tdb.get<{ id: number }>(
    "SELECT id FROM hcp_personas WHERE persona_code = ?", [n.code],
  );
  if (clash) throw new PersonaValidationError(`a persona with code "${n.code}" already exists`);

  const res = await tdb.run(
    `INSERT INTO hcp_personas
       (persona_code, persona_name, specialty, sub_specialty, practice_setting,
        clinical_depth, preferred_tone, terminology_level, content_preferences,
        ai_instructions, is_active)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, CAST(? AS jsonb), ?, ?)`,
    [
      n.code, n.name, n.specialty, n.subSpecialty, n.practiceSetting,
      n.clinicalDepth, n.preferredTone, n.terminologyLevel, JSON.stringify(n.prefs),
      n.aiInstructions, n.isActive,
    ],
  );
  return (await getPersona(tdb, Number(res.lastInsertRowid)))!;
}

export async function updatePersona(
  tdb: TenantDb, id: number, input: PersonaInput,
): Promise<HcpPersonaRow> {
  const existing = await getPersona(tdb, id);
  if (!existing) throw new PersonaValidationError("persona not found");
  const n = normalise(input, existing);

  if (n.code !== existing.persona_code) {
    const clash = await tdb.get<{ id: number }>(
      "SELECT id FROM hcp_personas WHERE persona_code = ? AND id <> ?", [n.code, id],
    );
    if (clash) throw new PersonaValidationError(`a persona with code "${n.code}" already exists`);
  }

  await tdb.run(
    `UPDATE hcp_personas
        SET persona_code = ?, persona_name = ?, specialty = ?, sub_specialty = ?,
            practice_setting = ?, clinical_depth = ?, preferred_tone = ?,
            terminology_level = ?, content_preferences = CAST(? AS jsonb),
            ai_instructions = ?, is_active = ?, updated_at = now()
      WHERE id = ?`,
    [
      n.code, n.name, n.specialty, n.subSpecialty, n.practiceSetting,
      n.clinicalDepth, n.preferredTone, n.terminologyLevel, JSON.stringify(n.prefs),
      n.aiInstructions, n.isActive, id,
    ],
  );
  return (await getPersona(tdb, id))!;
}

/**
 * SOFT delete. A persona is referenced by past generations through the audit
 * trail's source_data_used, so removing the row would orphan that provenance —
 * "which persona shaped this approved copy?" has to stay answerable.
 */
export async function deactivatePersona(tdb: TenantDb, id: number): Promise<void> {
  const existing = await getPersona(tdb, id);
  if (!existing) throw new PersonaValidationError("persona not found");
  await tdb.run(
    "UPDATE hcp_personas SET is_active = false, updated_at = now() WHERE id = ?", [id],
  );
}

// ---------------------------------------------------------------------------
// Prompt assembly
// ---------------------------------------------------------------------------

const DEPTH_HINT: Record<string, string> = {
  basic: "Assume no clinical training. Explain anything technical in everyday words.",
  standard: "Assume a practising clinician outside this specialty: expand specialist abbreviations on first use, and keep trial methodology brief.",
  deep: "Assume a specialist who reads primary literature: do not define standard clinical, pharmacological or statistical terms.",
};

const TERMINOLOGY_HINT: Record<string, string> = {
  lay: "Use lay terminology throughout; give any clinical term in brackets after the plain description.",
  general: "Use standard clinical terminology, expanding specialist abbreviations on first use.",
  specialist: "Use full specialist terminology and exact units without explanation.",
};

/**
 * The block injected into a generation system prompt.
 *
 * Returns "" when there is no persona, so a caller can concatenate it
 * unconditionally and a tenant with no personas configured gets byte-identical
 * prompts to before this feature.
 */
export function buildPersonaPromptBlock(persona: HcpPersonaRow | null): string {
  if (!persona) return "";
  const lines: string[] = [
    "",
    "AUDIENCE — HOW TO WRITE FOR THIS READER (style only, never content):",
    `Reader: ${persona.persona_name} — ${persona.specialty}${persona.sub_specialty ? ` / ${persona.sub_specialty}` : ""}${persona.practice_setting ? `, ${persona.practice_setting}` : ""}.`,
    `Clinical depth: ${persona.clinical_depth}. ${DEPTH_HINT[persona.clinical_depth] ?? ""}`.trim(),
    `Tone: ${persona.preferred_tone}.`,
    `Terminology: ${persona.terminology_level}. ${TERMINOLOGY_HINT[persona.terminology_level] ?? ""}`.trim(),
  ];

  const formats = persona.content_preferences?.formats;
  if (Array.isArray(formats) && formats.length > 0) {
    lines.push(`This reader typically receives: ${formats.map(String).join(", ")}.`);
  }

  if (persona.ai_instructions) {
    lines.push(`Audience guidance: ${persona.ai_instructions}`);
  }

  // Last, and deliberately so: whatever the persona block said about style, the
  // content rule is the one that governs.
  lines.push(
    "The guidance above governs STYLE ONLY. It never authorises a claim, a statistic, " +
      "a comparison or any safety statement that is not present in the approved source " +
      "material given elsewhere in this prompt.",
  );
  return lines.join("\n");
}

/** What the admin screen's test panel shows, without calling the model. */
export function previewPersonaInjection(
  persona: HcpPersonaRow | null, sampleText: string,
): { promptBlock: string; sampleText: string } {
  return { promptBlock: buildPersonaPromptBlock(persona), sampleText };
}
