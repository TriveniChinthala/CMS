/**
 * Smart Brief Wizard — Roadmap #58.
 *
 * Backs the `briefs` table (pg-migrations/076): a real, savable, resumable
 * brief, guided over seven steps whose fields are shaped per content type by
 * brief_type_guidance (Roadmap #59, services/briefTypeGuidance.ts).
 *
 * WHAT THIS MODULE DOES NOT DO
 * ----------------------------
 * It does not generate anything. The "generate now" path calls the EXISTING
 * generateFromBrief() in services/briefGenerator.ts, unchanged, with the same
 * arguments the existing single-page screen already passes — so Roadmap #61's
 * Auto-Template Selection, the AI draft, the deterministic claims/safety zone
 * assembly, the compliance screen and the MLR pre-check all still happen
 * exactly as they do today. Nothing about generation is reimplemented here,
 * and the only new thing on that path is stamping the resulting document id
 * back onto the brief row.
 *
 * AUTHORIZATION
 * -------------
 * assertBriefInputsAllowed() mirrors the create-document gate in
 * routes/documents.ts field for field — active content taxonomy row, object
 * type, the admin-configured object_type_document_types pairing, and the
 * content-type scope checked on BOTH axes — plus the brand DAC scope that
 * canReadNormal() enforces on every document read. It is deliberately the same
 * gate rather than a lighter one: a brief that a user could compose but never
 * read the output of is not a useful weakening, it is a bug, and a brief names
 * a brand and a set of approved claims just as a document does.
 */

import type { Db } from "../db/pg/index.js";
import { contentTypeOfMaterial } from "./documentContentType.js";
import type { TenantDb } from "../db/pg/tenantDb.js";
import {
  getBrandScopeForUser,
  getContentTypeScopeForUser,
  getUserRoleIds,
  canRead,
  isTenantAdmin,
} from "./document.js";
import {
  BRIEF_FIELD_KEYS,
  BRIEF_FIELD_STEP,
  SPEC_FIELD_SUBKEY,
  getBriefTypeGuidanceForDocumentType,
  getEffectiveFieldRequirements,
  type BriefFieldKey,
  type BriefTypeGuidanceRow,
} from "./briefTypeGuidance.js";
import { generateFromBrief, type GenerateFromBriefResult } from "./briefGenerator.js";

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

export const BRIEF_STEPS = [
  { step: 1, key: "basics", label: "Basics" },
  { step: 2, key: "audience", label: "Audience" },
  { step: 3, key: "key_messages", label: "Key Messages" },
  { step: 4, key: "claims", label: "Claims" },
  { step: 5, key: "creative_direction", label: "Creative Direction" },
  { step: 6, key: "specs", label: "Specs & Format" },
  { step: 7, key: "review", label: "Review & Submit" },
] as const;

export interface BriefAudience {
  specialty?: string | null;
  segment?: string | null;
  geography?: string | null;
}

export interface BriefKeyMessages {
  primary?: string | null;
  supporting?: string[];
}

export type BriefSpecs = Record<string, unknown>;

export interface BriefRow {
  id: number;
  brand_id: number | null;
  country_code: string | null;
  object_type_id: number | null;
  document_type_id: number | null;
  status: "draft" | "submitted";
  audience: BriefAudience;
  key_messages: BriefKeyMessages;
  claim_ids: number[];
  creative_direction: string | null;
  specs: BriefSpecs;
  resulting_document_id: number | null;
  created_by: number;
  created_at: string;
  updated_at: string;
  submitted_at: string | null;
}

export type BriefErrorCode =
  | "brief_not_found"
  | "brief_forbidden"
  | "brief_already_submitted"
  | "invalid_document_type"
  | "invalid_object_type"
  | "document_type_not_allowed_for_content_type"
  | "content_type_not_permitted"
  | "brand_not_permitted"
  | "invalid_country_code"
  | "missing_required_fields"
  | "unknown_or_unapproved_claims"
  | "claims_required_for_generation";

export class BriefError extends Error {
  code: BriefErrorCode;
  /** Field keys or claim ids the caller needs in order to fix the problem. */
  details: (string | number)[];
  constructor(code: BriefErrorCode, message: string, details: (string | number)[] = []) {
    super(message);
    this.name = "BriefError";
    this.code = code;
    this.details = details;
  }
}

// ---------------------------------------------------------------------------
// Row normalization
// ---------------------------------------------------------------------------

const SELECT_COLUMNS =
  "id, brand_id, country_code, object_type_id, document_type_id, status, audience, " +
  "key_messages, claim_ids, creative_direction, specs, resulting_document_id, " +
  "created_by, created_at, updated_at, submitted_at";

function toObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function toNumberArray(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const out: number[] = [];
  for (const entry of value) {
    const n = Number(entry);
    if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n);
  }
  return out;
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((v) => (typeof v === "string" ? v.trim() : ""))
    .filter((v) => v.length > 0);
}

function normalizeRow(raw: Record<string, unknown>): BriefRow {
  const audience = toObject(raw.audience);
  const keyMessages = toObject(raw.key_messages);
  return {
    id: Number(raw.id),
    brand_id: raw.brand_id == null ? null : Number(raw.brand_id),
    country_code: (raw.country_code as string | null) ?? null,
    object_type_id: raw.object_type_id == null ? null : Number(raw.object_type_id),
    document_type_id: raw.document_type_id == null ? null : Number(raw.document_type_id),
    status: raw.status === "submitted" ? "submitted" : "draft",
    audience: {
      specialty: (audience.specialty as string | null) ?? null,
      segment: (audience.segment as string | null) ?? null,
      geography: (audience.geography as string | null) ?? null,
    },
    key_messages: {
      primary: (keyMessages.primary as string | null) ?? null,
      supporting: toStringArray(keyMessages.supporting),
    },
    claim_ids: toNumberArray(raw.claim_ids),
    creative_direction: (raw.creative_direction as string | null) ?? null,
    specs: toObject(raw.specs),
    resulting_document_id: raw.resulting_document_id == null ? null : Number(raw.resulting_document_id),
    created_by: Number(raw.created_by),
    created_at: String(raw.created_at),
    updated_at: String(raw.updated_at),
    submitted_at: raw.submitted_at == null ? null : String(raw.submitted_at),
  };
}

// ---------------------------------------------------------------------------
// Field access — the bridge between BRIEF_FIELD_KEYS and a stored row
// ---------------------------------------------------------------------------

/**
 * Read one field key off a brief. The single place that knows the mapping
 * declared in BRIEF_FIELD_KEYS's comment, so validation, the formatted
 * document (Roadmap #60) and the wizard all agree on where a field lives.
 */
export function getBriefFieldValue(brief: BriefRow, key: BriefFieldKey): unknown {
  switch (key) {
    case "audience_specialty": return brief.audience.specialty;
    case "audience_segment": return brief.audience.segment;
    case "audience_geography": return brief.audience.geography;
    case "primary_message": return brief.key_messages.primary;
    case "supporting_messages": return brief.key_messages.supporting;
    case "claim_ids": return brief.claim_ids;
    case "creative_direction": return brief.creative_direction;
    default: {
      const subkey = SPEC_FIELD_SUBKEY[key];
      return subkey ? brief.specs[subkey] : undefined;
    }
  }
}

/** Whether a field carries a real answer. Empty string, empty array and null are all "not filled". */
export function isFieldFilled(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "boolean") return true;
  if (typeof value === "object") return Object.keys(value as object).length > 0;
  return false;
}

// ---------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------

export interface BriefInputs {
  brandId: number | null;
  objectTypeId: number | null;
  documentTypeId: number | null;
}

/**
 * The create-document gate from routes/documents.ts, applied to a brief.
 *
 * Only checks the axes that are actually SET: a draft saved from step 1 with
 * a brand but no document type yet must be savable. Everything is re-checked
 * at submit, when all four basics are required, so a partial check here can
 * never be the only check.
 */
export async function assertBriefInputsAllowed(
  tdb: TenantDb,
  userId: number,
  inputs: BriefInputs,
): Promise<void> {
  // Brand DAC. A brand-scoped user (e.g. a Brand Manager) may not brief a
  // brand they cannot see — the same narrowing canReadNormal applies to every
  // document read.
  if (inputs.brandId != null) {
    const brandScope = await getBrandScopeForUser(tdb, userId);
    if (brandScope !== null && !brandScope.includes(inputs.brandId)) {
      throw new BriefError("brand_not_permitted", "You do not have access to that brand.");
    }
  }

  if (inputs.documentTypeId != null) {
    const ct = await tdb.get<{ id: number; is_active: number }>(
      "SELECT id, is_active FROM content_taxonomy WHERE id = ?",
      [inputs.documentTypeId],
    );
    if (!ct) throw new BriefError("invalid_document_type", "document_type_id is invalid");
    if (ct.is_active !== 1) throw new BriefError("invalid_document_type", "document_type_id is inactive");
  }

  let objectFlag: string | null = null;
  if (inputs.objectTypeId != null) {
    const objectType = await tdb.get<{ content_type_flag: string | null }>(
      "SELECT content_type_flag FROM object_types WHERE id = ?",
      [inputs.objectTypeId],
    );
    if (!objectType) throw new BriefError("invalid_object_type", "object_type_id is invalid");
    objectFlag = objectType.content_type_flag;
  }

  // CMS-210's explicit pairing table, checked only once both axes are chosen.
  if (inputs.objectTypeId != null && inputs.documentTypeId != null) {
    const linked = await tdb.get<{ id: number }>(
      "SELECT id FROM object_type_document_types WHERE object_type_id = ? AND document_type_id = ?",
      [inputs.objectTypeId, inputs.documentTypeId],
    );
    if (!linked) {
      throw new BriefError(
        "document_type_not_allowed_for_content_type",
        "This document type is not configured for the selected content type.",
      );
    }
  }

  // Content-type access: the content type is the one of the material type; a document type never changes it.
  if (objectFlag !== null) {
    const scope = await getContentTypeScopeForUser(tdb, userId);
    if (scope !== null && !scope.includes(contentTypeOfMaterial(objectFlag, scope))) {
      throw new BriefError("content_type_not_permitted", "You do not have access to that content type.");
    }
  }
}

/**
 * Who may read a brief.
 *
 * Three paths, in order:
 *   0. tenant admin — the same oversight bypass canRead() gives documents;
 *   1. its creator;
 *   2. anyone who can read the document it produced.
 *
 * Path 2 is the one worth arguing for. Once a brief has generated a document,
 * the brief is that document's provenance — the audience it was written for,
 * the claims it was built from, the creative direction a reviewer is judging
 * it against. A Medical Reviewer looking at the draft should be able to see
 * what was asked for, and canRead() is precisely the question "may this person
 * see this document". Deferring to it means the brief inherits brand DAC,
 * division scope, content-type access and the external-designer gate without
 * restating any of them.
 *
 * There is deliberately NO role-based path for an UNgenerated brief: a draft,
 * or a brief handed to an agency, is visible to its author and to admins only.
 * A brief that never became a document has no document whose visibility rules
 * could be borrowed, and inventing a separate sharing model for it would be
 * exactly the "second, weaker authorization path" worth avoiding.
 */
export async function canReadBrief(
  tdb: TenantDb,
  userRoleIds: number[],
  brief: BriefRow,
  userId: number,
): Promise<boolean> {
  if (await isTenantAdmin(tdb, userRoleIds)) return true;
  if (brief.created_by === userId) return true;
  if (brief.resulting_document_id != null) {
    const doc = await tdb.get<{
      id: number; created_by: number; current_stage_id: number; brand_id: number | null;
      category_id: number | null;
      division_id: number | null; content_type: "promotional" | "non_promotional"; is_disabled: number;
    }>(
      `SELECT id, created_by, current_stage_id, brand_id, category_id, division_id, content_type, is_disabled
         FROM documents WHERE id = ?`,
      [brief.resulting_document_id],
    );
    if (doc) return canRead(tdb, userRoleIds, doc, userId);
  }
  return false;
}

async function loadReadableBrief(
  tdb: TenantDb,
  briefId: number,
  userId: number,
): Promise<BriefRow> {
  const raw = await tdb.get<Record<string, unknown>>(
    `SELECT ${SELECT_COLUMNS} FROM briefs WHERE id = ?`,
    [briefId],
  );
  if (!raw) throw new BriefError("brief_not_found", `brief ${briefId} not found`);
  const brief = normalizeRow(raw);
  const roleIds = await getUserRoleIds(tdb, userId);
  if (!(await canReadBrief(tdb, roleIds, brief, userId))) {
    throw new BriefError("brief_forbidden", "You do not have access to that brief.");
  }
  return brief;
}

/**
 * Editing is narrower than reading: only the creator (or a tenant admin) may
 * change a brief, and only while it is still a draft. A reviewer who can see
 * a generated brief through path 2 above is seeing provenance, not a form.
 */
async function loadEditableBrief(
  tdb: TenantDb,
  briefId: number,
  userId: number,
): Promise<BriefRow> {
  const brief = await loadReadableBrief(tdb, briefId, userId);
  const roleIds = await getUserRoleIds(tdb, userId);
  if (brief.created_by !== userId && !(await isTenantAdmin(tdb, roleIds))) {
    throw new BriefError("brief_forbidden", "Only the author of a brief can change it.");
  }
  if (brief.status !== "draft") {
    throw new BriefError("brief_already_submitted", "This brief has already been submitted.");
  }
  return brief;
}

// ---------------------------------------------------------------------------
// Validation against the per-type guidance
// ---------------------------------------------------------------------------

export interface StepValidation {
  step: number;
  missing: BriefFieldKey[];
  complete: boolean;
}

/**
 * Fields on `step` that the content type requires and the brief has not
 * answered. Hidden fields are never reported: hiding a field is an instruction
 * not to collect it, so it cannot also be a reason to block.
 */
export function validateBriefStep(
  brief: BriefRow,
  guidance: BriefTypeGuidanceRow | null,
  step: number,
): StepValidation {
  const requirements = getEffectiveFieldRequirements(guidance);
  const missing: BriefFieldKey[] = [];

  if (step === 1) {
    // The Basics are required unconditionally and are not part of the
    // configurable vocabulary — see BRIEF_FIELD_KEYS's comment.
    const basicsMissing =
      brief.brand_id == null || brief.object_type_id == null ||
      brief.document_type_id == null || !isFieldFilled(brief.country_code);
    return { step, missing: [], complete: !basicsMissing };
  }

  for (const key of BRIEF_FIELD_KEYS) {
    if (BRIEF_FIELD_STEP[key] !== step) continue;
    if (requirements[key] !== "required") continue;
    if (!isFieldFilled(getBriefFieldValue(brief, key))) missing.push(key);
  }
  return { step, missing, complete: missing.length === 0 };
}

export function validateAllSteps(
  brief: BriefRow,
  guidance: BriefTypeGuidanceRow | null,
): StepValidation[] {
  return BRIEF_STEPS.map((s) => validateBriefStep(brief, guidance, s.step));
}

/** Every required answer a brief is still missing, across all steps. */
export async function assertBriefSubmittable(
  tdb: TenantDb,
  brief: BriefRow,
): Promise<{ guidance: BriefTypeGuidanceRow | null; typeCode: string | null }> {
  if (brief.brand_id == null || brief.object_type_id == null ||
      brief.document_type_id == null || !isFieldFilled(brief.country_code)) {
    const missing: string[] = [];
    if (brief.brand_id == null) missing.push("brand_id");
    if (!isFieldFilled(brief.country_code)) missing.push("country_code");
    if (brief.object_type_id == null) missing.push("object_type_id");
    if (brief.document_type_id == null) missing.push("document_type_id");
    throw new BriefError(
      "missing_required_fields",
      `The Basics step is incomplete: ${missing.join(", ")}.`,
      missing,
    );
  }

  const { guidance, typeCode } = await getBriefTypeGuidanceForDocumentType(tdb, brief.document_type_id);
  const missing = validateAllSteps(brief, guidance).flatMap((s) => s.missing);
  if (missing.length > 0) {
    throw new BriefError(
      "missing_required_fields",
      `This content type requires: ${missing.join(", ")}.`,
      missing,
    );
  }
  return { guidance, typeCode };
}

/**
 * Every selected claim must be a real, APPROVED claim in this tenant.
 *
 * generateFromBrief() already filters to approved claims, but it filters
 * SILENTLY — a brief naming a withdrawn claim would generate a document
 * quietly missing it. For a brief that may instead be handed to an agency and
 * never pass through the generator at all, the check has to happen here.
 */
async function assertClaimsUsable(tdb: TenantDb, claimIds: number[]): Promise<void> {
  if (claimIds.length === 0) return;
  const rows = await tdb.all<{ id: number }>(
    "SELECT id FROM claims WHERE approval_status = 'approved' AND id = ANY(?)",
    [claimIds],
  );
  const approved = new Set(rows.map((r) => r.id));
  const bad = claimIds.filter((id) => !approved.has(id));
  if (bad.length > 0) {
    throw new BriefError(
      "unknown_or_unapproved_claims",
      `These claims are not approved or do not exist: ${bad.join(", ")}.`,
      bad,
    );
  }
}

// ---------------------------------------------------------------------------
// The free-text brief line generateFromBrief() expects
// ---------------------------------------------------------------------------

/**
 * Compose the one-line brief from the structured wizard answers.
 *
 * Deterministic and derived, never stored (see migration 076's closing note).
 * The wizard asks for a primary message on step 3; asking for the same thing
 * again as a sentence would be asking twice, so the sentence is built from
 * what was already given.
 *
 * Capped at 2000 characters to match the existing POST /api/ai/generate-from-brief
 * validation, so a brief composed here can never be one the public endpoint
 * would have rejected.
 */
export function composeBriefLine(brief: BriefRow, fallbackLabel?: string): string {
  const parts: string[] = [];

  const primary = brief.key_messages.primary?.trim();
  if (primary) parts.push(primary.endsWith(".") ? primary : `${primary}.`);

  const audienceBits = [
    brief.audience.specialty?.trim(),
    brief.audience.segment?.trim(),
    brief.audience.geography?.trim(),
  ].filter((v): v is string => !!v && v.length > 0);
  if (audienceBits.length > 0) parts.push(`Audience: ${audienceBits.join(", ")}.`);

  const supporting = brief.key_messages.supporting ?? [];
  if (supporting.length > 0) parts.push(`Supporting messages: ${supporting.join("; ")}.`);

  const creative = brief.creative_direction?.trim();
  if (creative) parts.push(`Creative direction: ${creative}${creative.endsWith(".") ? "" : "."}`);

  const specBits = Object.entries(brief.specs)
    .filter(([, v]) => isFieldFilled(v))
    .map(([k, v]) => `${k.replace(/_/g, " ")} ${String(v)}`);
  if (specBits.length > 0) parts.push(`Format: ${specBits.join(", ")}.`);

  const composed = parts.join(" ").trim();
  // A content type with no configured guidance makes every field optional, so
  // a legitimately submittable brief can be almost empty. generateFromBrief
  // puts this string in the document title and the AI prompt, so it must never
  // be blank.
  const line = composed.length > 0
    ? composed
    : (fallbackLabel && fallbackLabel.trim().length > 0 ? fallbackLabel.trim() : `Brief ${brief.id}`);

  return line.length > 2000 ? `${line.slice(0, 1999)}…` : line;
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

export interface BriefWriteInput {
  brand_id?: unknown;
  country_code?: unknown;
  object_type_id?: unknown;
  document_type_id?: unknown;
  audience?: unknown;
  key_messages?: unknown;
  claim_ids?: unknown;
  creative_direction?: unknown;
  specs?: unknown;
}

function parseOptionalId(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function parseCountry(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const s = String(value).trim().toUpperCase();
  if (s.length === 0) return null;
  if (s.length !== 3) throw new BriefError("invalid_country_code", "country_code must be a three-letter code");
  return s;
}

function parseText(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const s = String(value).trim();
  return s.length > 0 ? s : null;
}

/**
 * Apply an incoming patch to a brief's structured fields, then REMOVE anything
 * the content type hides.
 *
 * Stripping on write rather than merely ignoring hidden fields on read is the
 * deliberate choice. "Hidden fields actually hidden" has to mean the data is
 * not carried: a spec the admin has hidden must not survive in the row, reach
 * the composed brief line, or appear in the formatted brief document (Roadmap
 * #60) — any of which would make a hidden field visible again by another route.
 */
function applyPatch(
  current: BriefRow,
  input: BriefWriteInput,
  guidance: BriefTypeGuidanceRow | null,
): Pick<BriefRow, "audience" | "key_messages" | "claim_ids" | "creative_direction" | "specs"> {
  const audienceIn = input.audience === undefined ? current.audience : toObject(input.audience);
  const messagesIn = input.key_messages === undefined ? current.key_messages : toObject(input.key_messages);
  const specsIn = input.specs === undefined ? current.specs : toObject(input.specs);

  const next = {
    audience: {
      specialty: parseText((audienceIn as BriefAudience).specialty) ?? null,
      segment: parseText((audienceIn as BriefAudience).segment) ?? null,
      geography: parseText((audienceIn as BriefAudience).geography) ?? null,
    } as BriefAudience,
    key_messages: {
      primary: parseText((messagesIn as BriefKeyMessages).primary) ?? null,
      supporting: toStringArray((messagesIn as BriefKeyMessages).supporting),
    } as BriefKeyMessages,
    claim_ids: input.claim_ids === undefined ? current.claim_ids : toNumberArray(input.claim_ids),
    creative_direction:
      input.creative_direction === undefined
        ? current.creative_direction
        : (parseText(input.creative_direction) ?? null),
    specs: { ...specsIn } as BriefSpecs,
  };

  const requirements = getEffectiveFieldRequirements(guidance);
  for (const key of BRIEF_FIELD_KEYS) {
    if (requirements[key] !== "hidden") continue;
    switch (key) {
      case "audience_specialty": next.audience.specialty = null; break;
      case "audience_segment": next.audience.segment = null; break;
      case "audience_geography": next.audience.geography = null; break;
      case "primary_message": next.key_messages.primary = null; break;
      case "supporting_messages": next.key_messages.supporting = []; break;
      case "claim_ids": next.claim_ids = []; break;
      case "creative_direction": next.creative_direction = null; break;
      default: {
        const subkey = SPEC_FIELD_SUBKEY[key];
        if (subkey) delete next.specs[subkey];
      }
    }
  }
  return next;
}

/**
 * Pre-populate the specs step from the content type's format_defaults.
 *
 * Only fills keys the brief does not already answer, so it is a default and
 * not an override — re-selecting the same content type must never silently
 * replace a spec the author typed.
 */
function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * Switching content type mid-draft: drop the specs that are still the OLD
 * type's untouched defaults, then apply the new type's.
 *
 * The distinction this draws is between a spec the author chose and a spec
 * they merely accepted. Carrying "Print brochure, 4-colour" onto a social
 * media post because a brochure default happened to be sitting in the field
 * is worse than useless — it is a wrong answer the author never gave. But a
 * page count they actually typed is theirs, and re-selecting a content type
 * must not discard it.
 *
 * Provenance is inferred by comparison rather than tracked, deliberately: a
 * per-key "was this typed or defaulted?" flag would be a second piece of state
 * to keep correct on every write, and the inference is only ever wrong in the
 * harmless case where the author typed exactly the default.
 */
export function refreshFormatDefaults(
  specs: BriefSpecs,
  previous: BriefTypeGuidanceRow | null,
  next: BriefTypeGuidanceRow | null,
): BriefSpecs {
  const out: BriefSpecs = { ...specs };
  if (previous) {
    for (const [key, oldDefault] of Object.entries(previous.format_defaults)) {
      if (sameValue(out[key], oldDefault)) delete out[key];
    }
  }
  return applyFormatDefaults(out, next);
}

export function applyFormatDefaults(specs: BriefSpecs, guidance: BriefTypeGuidanceRow | null): BriefSpecs {
  if (!guidance) return specs;
  const requirements = getEffectiveFieldRequirements(guidance);
  const hiddenSubkeys = new Set(
    BRIEF_FIELD_KEYS
      .filter((k) => requirements[k] === "hidden")
      .map((k) => SPEC_FIELD_SUBKEY[k])
      .filter((v): v is string => typeof v === "string"),
  );
  const out: BriefSpecs = { ...specs };
  for (const [key, value] of Object.entries(guidance.format_defaults)) {
    if (hiddenSubkeys.has(key)) continue;
    if (!isFieldFilled(out[key])) out[key] = value;
  }
  return out;
}

export async function createBrief(
  tdb: TenantDb,
  userId: number,
  input: BriefWriteInput,
): Promise<BriefRow> {
  const brandId = parseOptionalId(input.brand_id) ?? null;
  const objectTypeId = parseOptionalId(input.object_type_id) ?? null;
  const documentTypeId = parseOptionalId(input.document_type_id) ?? null;
  const countryCode = parseCountry(input.country_code) ?? null;

  await assertBriefInputsAllowed(tdb, userId, { brandId, objectTypeId, documentTypeId });

  const guidance = documentTypeId == null
    ? null
    : (await getBriefTypeGuidanceForDocumentType(tdb, documentTypeId)).guidance;

  const empty: BriefRow = {
    id: 0, brand_id: brandId, country_code: countryCode,
    object_type_id: objectTypeId, document_type_id: documentTypeId,
    status: "draft", audience: {}, key_messages: { supporting: [] }, claim_ids: [],
    creative_direction: null, specs: {}, resulting_document_id: null,
    created_by: userId, created_at: "", updated_at: "", submitted_at: null,
  };
  const patched = applyPatch(empty, input, guidance);
  patched.specs = applyFormatDefaults(patched.specs, guidance);

  const result = await tdb.run(
    `INSERT INTO briefs
       (brand_id, country_code, object_type_id, document_type_id, status,
        audience, key_messages, claim_ids, creative_direction, specs, created_by)
     VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?)`,
    [
      brandId, countryCode, objectTypeId, documentTypeId,
      JSON.stringify(patched.audience), JSON.stringify(patched.key_messages),
      JSON.stringify(patched.claim_ids), patched.creative_direction,
      JSON.stringify(patched.specs), userId,
    ],
  );
  const created = await getBrief(tdb, Number(result.lastInsertRowid), userId);
  return created;
}

export async function updateBrief(
  tdb: TenantDb,
  briefId: number,
  userId: number,
  input: BriefWriteInput,
): Promise<BriefRow> {
  const current = await loadEditableBrief(tdb, briefId, userId);

  const brandId = parseOptionalId(input.brand_id);
  const objectTypeId = parseOptionalId(input.object_type_id);
  const documentTypeId = parseOptionalId(input.document_type_id);
  const countryCode = parseCountry(input.country_code);

  const nextBrand = brandId === undefined ? current.brand_id : brandId;
  const nextObjectType = objectTypeId === undefined ? current.object_type_id : objectTypeId;
  const nextDocumentType = documentTypeId === undefined ? current.document_type_id : documentTypeId;
  const nextCountry = countryCode === undefined ? current.country_code : countryCode;

  await assertBriefInputsAllowed(tdb, userId, {
    brandId: nextBrand, objectTypeId: nextObjectType, documentTypeId: nextDocumentType,
  });

  const guidance = nextDocumentType == null
    ? null
    : (await getBriefTypeGuidanceForDocumentType(tdb, nextDocumentType)).guidance;

  const patched = applyPatch(current, input, guidance);
  // Re-apply defaults when the content type changes, so switching from a video
  // brief to a brochure brief pre-fills the brochure's specs rather than
  // leaving the author with the video's.
  if (nextDocumentType !== current.document_type_id) {
    const previousGuidance = current.document_type_id == null
      ? null
      : (await getBriefTypeGuidanceForDocumentType(tdb, current.document_type_id)).guidance;
    patched.specs = refreshFormatDefaults(patched.specs, previousGuidance, guidance);
  }

  await tdb.run(
    `UPDATE briefs
        SET brand_id = ?, country_code = ?, object_type_id = ?, document_type_id = ?,
            audience = ?, key_messages = ?, claim_ids = ?, creative_direction = ?,
            specs = ?, updated_at = NOW()
      WHERE id = ?`,
    [
      nextBrand, nextCountry, nextObjectType, nextDocumentType,
      JSON.stringify(patched.audience), JSON.stringify(patched.key_messages),
      JSON.stringify(patched.claim_ids), patched.creative_direction,
      JSON.stringify(patched.specs), briefId,
    ],
  );
  return getBrief(tdb, briefId, userId);
}

export async function getBrief(tdb: TenantDb, briefId: number, userId: number): Promise<BriefRow> {
  return loadReadableBrief(tdb, briefId, userId);
}

export interface BriefListItem extends BriefRow {
  brand_name: string | null;
  document_type_label: string | null;
  document_number: string | null;
}

/**
 * The resume list.
 *
 * Scoped to the caller's own briefs, widened to every brief in the tenant for
 * a tenant admin — the same oversight bypass canReadBrief's path 0 grants.
 * Briefs readable only through path 2 (a reviewer who can read the generated
 * document) are deliberately NOT listed: that path exists so a reviewer can
 * look up the provenance of a document they are reviewing, not so that every
 * reviewer's brief list fills with other people's work.
 */
export async function listBriefs(
  tdb: TenantDb,
  userId: number,
  opts: { status?: "draft" | "submitted" } = {},
): Promise<BriefListItem[]> {
  const roleIds = await getUserRoleIds(tdb, userId);
  const admin = await isTenantAdmin(tdb, roleIds);

  const where: string[] = [];
  const params: unknown[] = [];
  if (!admin) { where.push("b.created_by = ?"); params.push(userId); }
  if (opts.status) { where.push("b.status = ?"); params.push(opts.status); }
  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

  const rows = await tdb.all<Record<string, unknown>>(
    `SELECT b.id, b.brand_id, b.country_code, b.object_type_id, b.document_type_id, b.status,
            b.audience, b.key_messages, b.claim_ids, b.creative_direction, b.specs,
            b.resulting_document_id, b.created_by, b.created_at, b.updated_at, b.submitted_at,
            br.name AS brand_name, ct.type_label AS document_type_label, d.document_number
       FROM briefs b
       LEFT JOIN brands br ON br.id = b.brand_id
       LEFT JOIN content_taxonomy ct ON ct.id = b.document_type_id
       LEFT JOIN documents d ON d.id = b.resulting_document_id
       ${whereSql}
      ORDER BY b.updated_at DESC`,
    params,
  );

  return rows.map((raw) => ({
    ...normalizeRow(raw),
    brand_name: (raw.brand_name as string | null) ?? null,
    document_type_label: (raw.document_type_label as string | null) ?? null,
    document_number: (raw.document_number as string | null) ?? null,
  }));
}

export async function deleteBrief(tdb: TenantDb, briefId: number, userId: number): Promise<void> {
  await loadEditableBrief(tdb, briefId, userId);
  await tdb.run("DELETE FROM briefs WHERE id = ?", [briefId]);
}

// ---------------------------------------------------------------------------
// Submission — the two paths
// ---------------------------------------------------------------------------

export interface SubmitWithoutGenerationResult {
  brief: BriefRow;
}

export interface SubmitWithGenerationResult {
  brief: BriefRow;
  generation: GenerateFromBriefResult;
}

/**
 * "Save without generating" — the brief is finished and is being handed to an
 * agency (Roadmap #59-era Agency Portal, migration 059) or to a designer
 * working outside the AI path.
 *
 * Fully validated: this is NOT a way to skip the per-type requirements. The
 * only thing it skips is generation.
 */
export async function submitBriefWithoutGeneration(
  tdb: TenantDb,
  briefId: number,
  userId: number,
): Promise<SubmitWithoutGenerationResult> {
  const brief = await loadEditableBrief(tdb, briefId, userId);
  await assertBriefSubmittable(tdb, brief);
  await assertClaimsUsable(tdb, brief.claim_ids);
  await assertBriefInputsAllowed(tdb, userId, {
    brandId: brief.brand_id, objectTypeId: brief.object_type_id, documentTypeId: brief.document_type_id,
  });

  await tdb.run(
    "UPDATE briefs SET status = 'submitted', submitted_at = NOW(), updated_at = NOW() WHERE id = ?",
    [briefId],
  );
  return { brief: await getBrief(tdb, briefId, userId) };
}

/**
 * "Generate now" — hand the finished brief to the EXISTING generator.
 *
 * generateFromBrief() is called unchanged, with the arguments the existing
 * single-page screen already passes it, so Auto-Template Selection (#61), the
 * AI draft, claims linking and safety pairing behave exactly as they do today.
 * The brief row is stamped AFTER generation succeeds, so an AI outage leaves a
 * still-editable draft rather than a submitted brief with no output.
 */
export async function submitBriefWithGeneration(
  db: Db,
  tdb: TenantDb,
  tenantId: number,
  briefId: number,
  userId: number,
): Promise<SubmitWithGenerationResult> {
  const brief = await loadEditableBrief(tdb, briefId, userId);
  const { typeCode } = await assertBriefSubmittable(tdb, brief);
  await assertClaimsUsable(tdb, brief.claim_ids);
  await assertBriefInputsAllowed(tdb, userId, {
    brandId: brief.brand_id, objectTypeId: brief.object_type_id, documentTypeId: brief.document_type_id,
  });

  // generateFromBrief() throws "no approved claims found for the given claim
  // ids" on an empty set. That is reachable through a legitimately valid
  // brief: text_communication does NOT require claims (an SMS has no room for
  // one), so a complete, submittable SMS brief can carry none. Caught here so
  // the author gets the actual choice rather than a generator error about
  // claims they were never asked for.
  if (brief.claim_ids.length === 0) {
    throw new BriefError(
      "claims_required_for_generation",
      "Generating a draft needs at least one approved claim to build from. " +
        "This content type does not require claims, so either add one or submit the brief without generating.",
    );
  }

  const brand = await tdb.get<{ name: string }>("SELECT name FROM brands WHERE id = ?", [brief.brand_id]);
  const line = composeBriefLine(brief, `${brand?.name ?? "Brand"} ${typeCode ?? "brief"}`);

  const generation = await generateFromBrief(db, tdb, tenantId, {
    brandId: brief.brand_id!,
    countryCode: brief.country_code!,
    objectTypeId: brief.object_type_id!,
    documentTypeId: brief.document_type_id!,
    brief: line,
    claimIds: brief.claim_ids,
    actingUserId: userId,
    // F2 — the brief's own audience step resolves to an hcp_personas row where
    // one matches, so the wizard's single-document path gets persona-shaped
    // copy too, not just the multi-variant path.
    audience: brief.audience.specialty ?? brief.audience.segment ?? null,
  });

  await tdb.run(
    `UPDATE briefs
        SET status = 'submitted', submitted_at = NOW(), updated_at = NOW(), resulting_document_id = ?
      WHERE id = ?`,
    [generation.documentId, briefId],
  );

  return { brief: await getBrief(tdb, briefId, userId), generation };
}

/**
 * Everything the wizard needs to render one brief: the row, the content type's
 * guidance, the resolved per-field requirements and the per-step completion
 * state. One call rather than three so the wizard cannot render a step from a
 * configuration that has changed since it fetched the brief.
 */
export interface BriefWithGuidance {
  brief: BriefRow;
  typeCode: string | null;
  guidance: BriefTypeGuidanceRow | null;
  requirements: Record<BriefFieldKey, string>;
  steps: StepValidation[];
}

export async function getBriefWithGuidance(
  tdb: TenantDb,
  briefId: number,
  userId: number,
): Promise<BriefWithGuidance> {
  const brief = await loadReadableBrief(tdb, briefId, userId);
  const { typeCode, guidance } = brief.document_type_id == null
    ? { typeCode: null, guidance: null }
    : await getBriefTypeGuidanceForDocumentType(tdb, brief.document_type_id);
  return {
    brief,
    typeCode,
    guidance,
    requirements: getEffectiveFieldRequirements(guidance),
    steps: validateAllSteps(brief, guidance),
  };
}
