/**
 * Structured per-content-type brief guidance — Roadmap #59.
 *
 * Backs the `brief_type_guidance` table (pg-migrations/075). Two things live
 * here: the closed vocabulary of brief FIELD KEYS that the three field lists
 * are allowed to name, and the CRUD an admin uses to govern them.
 *
 * RELATIONSHIP TO frontend/src/lib/briefGuidance.ts
 * ------------------------------------------------
 * That constant is NOT superseded and is not read by this module. It remains
 * the prose default for the existing single-page Generate from Brief screen,
 * and the fallback for any content type with no row here. Migration 075 seeded
 * this table FROM it, so the two agree for the twelve types it covers; a type
 * added to a tenant's taxonomy later has a constant entry (if it is one of the
 * twelve) or nothing, and either way the wizard degrades to "no structured
 * configuration", which getEffectiveFieldRequirements below defines precisely.
 */

import type { Db } from "../db/pg/index.js";
import type { TenantDb } from "../db/pg/tenantDb.js";
import { logger } from "../lib/logger.js";
import { PG_MIGRATIONS_DIR } from "../lib/appPaths.js";

// ---------------------------------------------------------------------------
// The field vocabulary
// ---------------------------------------------------------------------------

/**
 * Every brief field a tenant admin may mark required / optional / hidden.
 *
 * DELIBERATELY EXCLUDED: brand, country, object type and document type. Those
 * four are the wizard's Basics step and they are what SELECTS the guidance row
 * — a configuration that could hide them would have to be found before it
 * could be applied. They are unconditionally required, in code, and are not
 * expressible here at all rather than being expressible-but-ignored.
 *
 * Each key maps to exactly one place in a `briefs` row (see migration 076):
 *
 *   audience_specialty      -> audience.specialty
 *   audience_segment        -> audience.segment
 *   audience_geography      -> audience.geography
 *   primary_message         -> key_messages.primary
 *   supporting_messages     -> key_messages.supporting   (string[])
 *   claim_ids               -> claim_ids                 (number[])
 *   creative_direction      -> creative_direction        (the column)
 *   spec_format             -> specs.format
 *   spec_dimensions         -> specs.dimensions
 *   spec_page_count         -> specs.page_count
 *   spec_duration_seconds   -> specs.duration_seconds
 *   spec_channel            -> specs.channel
 */
export const BRIEF_FIELD_KEYS = [
  "audience_specialty",
  "audience_segment",
  "audience_geography",
  "primary_message",
  "supporting_messages",
  "claim_ids",
  "creative_direction",
  "spec_format",
  "spec_dimensions",
  "spec_page_count",
  "spec_duration_seconds",
  "spec_channel",
] as const;

export type BriefFieldKey = (typeof BRIEF_FIELD_KEYS)[number];

const FIELD_KEY_SET: ReadonlySet<string> = new Set(BRIEF_FIELD_KEYS);

export function isBriefFieldKey(value: unknown): value is BriefFieldKey {
  return typeof value === "string" && FIELD_KEY_SET.has(value);
}

/** Which wizard step a field belongs to — drives step-by-step validation. */
export const BRIEF_FIELD_STEP: Record<BriefFieldKey, number> = {
  audience_specialty: 2,
  audience_segment: 2,
  audience_geography: 2,
  primary_message: 3,
  supporting_messages: 3,
  claim_ids: 4,
  creative_direction: 5,
  spec_format: 6,
  spec_dimensions: 6,
  spec_page_count: 6,
  spec_duration_seconds: 6,
  spec_channel: 6,
};

/**
 * The `specs` sub-key each spec_* field reads and writes. The prefix is
 * stripped so that format_defaults (which an admin authors) is expressed in
 * the same vocabulary as briefs.specs (which the wizard writes), rather than
 * in a second one that would need translating in both directions.
 */
export const SPEC_FIELD_SUBKEY: Partial<Record<BriefFieldKey, string>> = {
  spec_format: "format",
  spec_dimensions: "dimensions",
  spec_page_count: "page_count",
  spec_duration_seconds: "duration_seconds",
  spec_channel: "channel",
};

export type FieldRequirement = "required" | "optional" | "hidden";

// ---------------------------------------------------------------------------
// Rows and errors
// ---------------------------------------------------------------------------

export interface BriefTypeGuidanceRow {
  id: number;
  content_type_code: string;
  required_fields: BriefFieldKey[];
  optional_fields: BriefFieldKey[];
  hidden_fields: BriefFieldKey[];
  format_defaults: Record<string, unknown>;
  channel_guidance: string | null;
  compliance_reminders: string | null;
  created_at: string;
  updated_at: string;
}

export type BriefGuidanceErrorCode =
  | "guidance_not_found"
  | "invalid_content_type_code"
  | "unknown_field_key"
  | "field_in_two_lists"
  | "invalid_format_defaults";

export class BriefGuidanceError extends Error {
  code: BriefGuidanceErrorCode;
  constructor(code: BriefGuidanceErrorCode, message: string) {
    super(message);
    this.name = "BriefGuidanceError";
    this.code = code;
  }
}

/**
 * jsonb columns come back from `pg` already parsed, so these are objects, not
 * strings. Normalized anyway: a hand-edited row, or a column that predates a
 * DEFAULT, can still be null, and every consumer here wants an array.
 */
function toFieldList(value: unknown): BriefFieldKey[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isBriefFieldKey);
}

function toObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function normalizeRow(raw: Record<string, unknown>): BriefTypeGuidanceRow {
  return {
    id: Number(raw.id),
    content_type_code: String(raw.content_type_code),
    required_fields: toFieldList(raw.required_fields),
    optional_fields: toFieldList(raw.optional_fields),
    hidden_fields: toFieldList(raw.hidden_fields),
    format_defaults: toObject(raw.format_defaults),
    channel_guidance: (raw.channel_guidance as string | null) ?? null,
    compliance_reminders: (raw.compliance_reminders as string | null) ?? null,
    created_at: String(raw.created_at),
    updated_at: String(raw.updated_at),
  };
}

const SELECT_COLUMNS =
  "id, content_type_code, required_fields, optional_fields, hidden_fields, " +
  "format_defaults, channel_guidance, compliance_reminders, created_at, updated_at";

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export async function listBriefTypeGuidance(tdb: TenantDb): Promise<BriefTypeGuidanceRow[]> {
  const rows = await tdb.all<Record<string, unknown>>(
    `SELECT ${SELECT_COLUMNS} FROM brief_type_guidance ORDER BY content_type_code`,
  );
  return rows.map(normalizeRow);
}

export async function getBriefTypeGuidance(
  tdb: TenantDb,
  contentTypeCode: string,
): Promise<BriefTypeGuidanceRow | null> {
  const row = await tdb.get<Record<string, unknown>>(
    `SELECT ${SELECT_COLUMNS} FROM brief_type_guidance WHERE content_type_code = ?`,
    [contentTypeCode],
  );
  return row ? normalizeRow(row) : null;
}

/** Resolve guidance by content_taxonomy id, which is what a brief actually stores. */
export async function getBriefTypeGuidanceForDocumentType(
  tdb: TenantDb,
  documentTypeId: number,
): Promise<{ typeCode: string | null; guidance: BriefTypeGuidanceRow | null }> {
  const taxonomy = await tdb.get<{ type_code: string }>(
    "SELECT type_code FROM content_taxonomy WHERE id = ?",
    [documentTypeId],
  );
  if (!taxonomy) return { typeCode: null, guidance: null };
  return {
    typeCode: taxonomy.type_code,
    guidance: await getBriefTypeGuidance(tdb, taxonomy.type_code),
  };
}

/**
 * The effective requirement for every field key, given a guidance row.
 *
 * FALLBACK CONTRACT, and it is the load-bearing decision in this module: a
 * field named in NO list — and every field when there is no row at all — is
 * `optional`.
 *
 * Optional, not required, and not hidden. Required would mean a content type
 * the admin has not configured yet cannot be briefed at all, turning a missing
 * row into an outage. Hidden would silently drop information the author tried
 * to give, which for a compliance artifact is worse than asking for too much.
 * Optional is the only choice that degrades to "the wizard behaves like an
 * ordinary form", which is exactly what the pre-#58 flow already was.
 */
export function getEffectiveFieldRequirements(
  guidance: BriefTypeGuidanceRow | null,
): Record<BriefFieldKey, FieldRequirement> {
  const out = {} as Record<BriefFieldKey, FieldRequirement>;
  for (const key of BRIEF_FIELD_KEYS) out[key] = "optional";
  if (!guidance) return out;
  // Hidden last so that a row which somehow holds a key in two lists (written
  // before this module's validation existed, or by hand) fails CLOSED — the
  // field is not collected — rather than being silently required.
  for (const key of guidance.required_fields) out[key] = "required";
  for (const key of guidance.optional_fields) out[key] = "optional";
  for (const key of guidance.hidden_fields) out[key] = "hidden";
  return out;
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export interface BriefTypeGuidanceInput {
  required_fields?: unknown;
  optional_fields?: unknown;
  hidden_fields?: unknown;
  format_defaults?: unknown;
  channel_guidance?: unknown;
  compliance_reminders?: unknown;
}

interface ValidatedInput {
  required: BriefFieldKey[];
  optional: BriefFieldKey[];
  hidden: BriefFieldKey[];
  formatDefaults: Record<string, unknown>;
  channelGuidance: string | null;
  complianceReminders: string | null;
}

function parseFieldList(value: unknown, listName: string): BriefFieldKey[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new BriefGuidanceError("unknown_field_key", `${listName} must be an array of field keys`);
  }
  const out: BriefFieldKey[] = [];
  for (const entry of value) {
    if (!isBriefFieldKey(entry)) {
      throw new BriefGuidanceError(
        "unknown_field_key",
        `${listName} contains "${String(entry)}", which is not a brief field key. ` +
          `Valid keys: ${BRIEF_FIELD_KEYS.join(", ")}.`,
      );
    }
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}

/**
 * The disjointness rule the migration deliberately does not express in SQL.
 * Names the offending key AND both lists it appeared in, which is the whole
 * reason it is here and not a CHECK constraint.
 */
function assertDisjoint(validated: Pick<ValidatedInput, "required" | "optional" | "hidden">): void {
  const seen = new Map<BriefFieldKey, string>();
  const lists: [string, BriefFieldKey[]][] = [
    ["required_fields", validated.required],
    ["optional_fields", validated.optional],
    ["hidden_fields", validated.hidden],
  ];
  for (const [listName, keys] of lists) {
    for (const key of keys) {
      const previous = seen.get(key);
      if (previous) {
        throw new BriefGuidanceError(
          "field_in_two_lists",
          `"${key}" appears in both ${previous} and ${listName} — each field belongs to exactly one list.`,
        );
      }
      seen.set(key, listName);
    }
  }
}

function validateInput(input: BriefTypeGuidanceInput): ValidatedInput {
  const required = parseFieldList(input.required_fields, "required_fields");
  const optional = parseFieldList(input.optional_fields, "optional_fields");
  const hidden = parseFieldList(input.hidden_fields, "hidden_fields");
  assertDisjoint({ required, optional, hidden });

  let formatDefaults: Record<string, unknown> = {};
  if (input.format_defaults !== undefined && input.format_defaults !== null) {
    if (
      typeof input.format_defaults !== "object" ||
      Array.isArray(input.format_defaults)
    ) {
      throw new BriefGuidanceError(
        "invalid_format_defaults",
        "format_defaults must be a JSON object of spec key -> default value",
      );
    }
    formatDefaults = input.format_defaults as Record<string, unknown>;
  }

  const text = (v: unknown): string | null => {
    if (v === undefined || v === null) return null;
    const s = String(v).trim();
    return s.length > 0 ? s : null;
  };

  return {
    required,
    optional,
    hidden,
    formatDefaults,
    channelGuidance: text(input.channel_guidance),
    complianceReminders: text(input.compliance_reminders),
  };
}

/**
 * Create or replace the guidance for one content type.
 *
 * UPSERT rather than separate create/update, because the identity of a row is
 * (tenant, content_type_code) — there is exactly one configuration per content
 * type and an admin editing the brochure settings does not care whether a row
 * already existed. The three field lists are replaced wholesale, matching how
 * the editor submits them.
 */
export async function upsertBriefTypeGuidance(
  tdb: TenantDb,
  contentTypeCode: string,
  input: BriefTypeGuidanceInput,
): Promise<BriefTypeGuidanceRow> {
  const code = String(contentTypeCode ?? "").trim();
  if (!code) {
    throw new BriefGuidanceError("invalid_content_type_code", "content_type_code is required");
  }
  const v = validateInput(input);

  // ON CONFLICT ... DO UPDATE is not expressible through the tenantDb SQL
  // rewriter (node-sql-parser does not model the conflict target), so this is
  // a get-then-insert-or-update. Safe here and NOT a lost-update hazard: the
  // UNIQUE (tenant_id, content_type_code) key means a concurrent insert of the
  // same code fails loudly rather than duplicating, and the editor replaces
  // the whole configuration anyway, so last writer winning is the intended
  // semantics rather than a race being papered over.
  const existing = await tdb.get<{ id: number }>(
    "SELECT id FROM brief_type_guidance WHERE content_type_code = ?",
    [code],
  );

  if (existing) {
    await tdb.run(
      `UPDATE brief_type_guidance
          SET required_fields = ?, optional_fields = ?, hidden_fields = ?,
              format_defaults = ?, channel_guidance = ?, compliance_reminders = ?,
              updated_at = NOW()
        WHERE id = ?`,
      [
        JSON.stringify(v.required),
        JSON.stringify(v.optional),
        JSON.stringify(v.hidden),
        JSON.stringify(v.formatDefaults),
        v.channelGuidance,
        v.complianceReminders,
        existing.id,
      ],
    );
  } else {
    await tdb.run(
      `INSERT INTO brief_type_guidance
         (content_type_code, required_fields, optional_fields, hidden_fields,
          format_defaults, channel_guidance, compliance_reminders)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        code,
        JSON.stringify(v.required),
        JSON.stringify(v.optional),
        JSON.stringify(v.hidden),
        JSON.stringify(v.formatDefaults),
        v.channelGuidance,
        v.complianceReminders,
      ],
    );
  }

  const row = await getBriefTypeGuidance(tdb, code);
  if (!row) throw new BriefGuidanceError("guidance_not_found", `guidance for "${code}" not found after write`);
  return row;
}

/**
 * Remove a tenant's configuration for one content type.
 *
 * Deleting does not remove guidance from the product — it returns that content
 * type to the fallback described on getEffectiveFieldRequirements (every field
 * optional) plus the frontend BRIEF_GUIDANCE prose. That is the reset the admin
 * screen offers, so a tenant that has made a mess of a type can get back to the
 * shipped behaviour without needing the seed re-run.
 */
export async function deleteBriefTypeGuidance(tdb: TenantDb, contentTypeCode: string): Promise<void> {
  const existing = await tdb.get<{ id: number }>(
    "SELECT id FROM brief_type_guidance WHERE content_type_code = ?",
    [contentTypeCode],
  );
  if (!existing) {
    throw new BriefGuidanceError(
      "guidance_not_found",
      `no brief guidance configured for content type "${contentTypeCode}"`,
    );
  }
  await tdb.run("DELETE FROM brief_type_guidance WHERE id = ?", [existing.id]);
}

// ---------------------------------------------------------------------------
// Baseline seed backfill
// ---------------------------------------------------------------------------

/**
 * Give tenants created AFTER migration 075 ran the same seeded guidance.
 *
 * Migration 075 seeds by CROSS JOIN over the tenants that existed at migration
 * time, so a tenant onboarded later would otherwise start with no structured
 * guidance at all. Called at boot from index.ts — the same pattern
 * ensureBaselineTerminologyRules(), ensureBaselineRegulatoryRules() and
 * ensureRiskScoreConfig() already use, and likewise implemented by re-running
 * the migration file, whose CREATE statements are IF NOT EXISTS and whose seed
 * INSERT is ON CONFLICT DO NOTHING — so it is idempotent, and in particular it
 * will NOT overwrite a configuration a tenant admin has since edited.
 */
export async function ensureBriefTypeGuidance(db: Db): Promise<void> {
  const fs = await import("node:fs");
  const path = await import("node:path");

  // PG_MIGRATIONS_DIR is right both under tsx and from the bundle (L3): the
  // old relative guesses missed backend/pg-migrations from dist/index.mjs.
  const file = path.join(PG_MIGRATIONS_DIR, "075_brief_type_guidance.sql");
  if (!fs.existsSync(file)) {
    logger.warn({ file }, "briefTypeGuidance: migration 075 not found; skipping baseline seed backfill");
    return;
  }
  try {
    await db.exec(fs.readFileSync(file, "utf8"));
  } catch (e) {
    logger.error({ err: (e as Error).message }, "briefTypeGuidance: baseline seed backfill failed");
  }
}
