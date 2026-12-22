/**
 * Controlled vocabularies — Roadmap #23.
 *
 * Admin-managed picklist values, shared across per-object-type metadata fields
 * so that terminology is governed in one place rather than copy-pasted into
 * each field's config_json.
 *
 * ---------------------------------------------------------------------------
 * The config_json contract, and why it is EXTENDED rather than replaced
 * ---------------------------------------------------------------------------
 * A select-type field_definitions row carries its options inline today:
 *
 *   single_select / multi_select   -> config_json.options
 *   audience_picker / channel_picker -> config_json.choices
 *
 * (Both shapes are resolved by resolvePickerOptions in routes/object-types.ts,
 * which is the single server-side resolver every consumer goes through — the
 * document create wizard, the detail page's value->label display, the list
 * columns. That is why this feature needs to change exactly one resolution
 * site rather than every form component.)
 *
 * This adds an OPTIONAL `vocabulary_id` to that same config_json. The rule is:
 *
 *   vocabulary_id absent  -> inline options, resolved exactly as today
 *   vocabulary_id present -> the vocabulary's active values, and the inline
 *                            options are IGNORED
 *
 * REPLACE, not merge, and that is a deliberate decision worth stating. Merging
 * would mean a field could offer a value that the admin had deactivated
 * centrally — which defeats the entire purpose of central governance, since the
 * one thing an admin must be able to do is retire a term everywhere at once.
 * It would also make "where did this option come from?" unanswerable when a
 * value appears in both lists with different labels. A field opts INTO central
 * governance by setting vocabulary_id, and opting in means the vocabulary wins.
 * The inline options are left in config_json untouched rather than stripped, so
 * clearing vocabulary_id restores the previous behaviour exactly.
 *
 * BACKWARD COMPATIBILITY is therefore total by construction: a row with no
 * vocabulary_id never reaches any of this code.
 *
 * ---------------------------------------------------------------------------
 * Inactive values
 * ---------------------------------------------------------------------------
 * Documents store the selected VALUE string in data_json, not a foreign key.
 * So `resolveVocabularyOptions` (what a form offers) excludes inactive values,
 * while `resolveVocabularyLabels` (what a saved value displays as) includes
 * them. A document approved last year against a term since retired must still
 * render that term's label, not a bare slug. See migration 069.
 */

import type { TenantDb } from "../db/pg/tenantDb.js";

export interface VocabularyRow {
  id: number;
  name: string;
  slug: string;
  created_at: string;
  /** Present on list responses. */
  value_count?: number;
  active_value_count?: number;
}

export interface VocabularyValueRow {
  id: number;
  vocabulary_id: number;
  value: string;
  label: string;
  order_index: number;
  is_active: number;
}

export interface ResolvedOption {
  value: string;
  label: string;
}

export type VocabularyErrorCode =
  | "name_required"
  | "name_too_long"
  | "name_taken"
  | "slug_taken"
  | "vocabulary_not_found"
  | "value_required"
  | "value_taken"
  | "value_not_found";

export class VocabularyError extends Error {
  constructor(public readonly code: VocabularyErrorCode, message?: string) {
    super(message ?? code);
    this.name = "VocabularyError";
  }
}

const MAX_NAME = 120;

/** Same slugification the rest of the admin surfaces use: lowercase, hyphenated. */
export function slugify(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_NAME);
}

// ---------------------------------------------------------------------------
// Reading the config contract
// ---------------------------------------------------------------------------

/**
 * The vocabulary a field's config_json points at, or null.
 *
 * Tolerant of the numeric-string form, because config_json is free-form and an
 * admin UI that round-trips a select value will hand back "7" rather than 7.
 * Anything that is not a positive integer reads as "no vocabulary", which falls
 * back to the existing inline behaviour rather than erroring — a malformed
 * config must never make a document form unrenderable.
 */
export function vocabularyIdFromConfig(config: Record<string, unknown>): number | null {
  const raw = (config as { vocabulary_id?: unknown }).vocabulary_id;
  if (raw == null) return null;
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Field types whose options this feature can source from a vocabulary. */
export const VOCABULARY_CAPABLE_FIELD_TYPES = new Set([
  "single_select",
  "multi_select",
  "audience_picker",
  "channel_picker",
]);

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

/**
 * The options a form should OFFER: active values, in admin-defined order.
 *
 * Returns null when the vocabulary does not exist (in this tenant), so the
 * caller can fall back to inline options rather than rendering an empty
 * dropdown. A field pointing at a deleted vocabulary degrading to its old
 * inline list is strictly better than a field that cannot be filled in.
 */
export async function resolveVocabularyOptions(
  tdb: TenantDb,
  vocabularyId: number,
): Promise<ResolvedOption[] | null> {
  const vocab = await tdb.get<{ id: number }>(
    "SELECT id FROM controlled_vocabularies WHERE id = ?", [vocabularyId],
  );
  if (!vocab) return null;

  const rows = await tdb.all<{ value: string; label: string }>(
    `SELECT value, label FROM controlled_vocabulary_values
      WHERE vocabulary_id = ? AND is_active = 1
      ORDER BY order_index ASC, id ASC`,
    [vocabularyId],
  );
  return rows.map((r) => ({ value: r.value, label: r.label }));
}

/**
 * Value -> label for DISPLAY, including values that have been deactivated.
 *
 * The counterpart to resolveVocabularyOptions. A historical document that
 * selected a term before it was retired still has to show that term's label.
 */
export async function resolveVocabularyLabels(
  tdb: TenantDb,
  vocabularyId: number,
): Promise<Map<string, string>> {
  const rows = await tdb.all<{ value: string; label: string }>(
    "SELECT value, label FROM controlled_vocabulary_values WHERE vocabulary_id = ?",
    [vocabularyId],
  );
  return new Map(rows.map((r) => [r.value, r.label]));
}

// ---------------------------------------------------------------------------
// Admin CRUD
// ---------------------------------------------------------------------------

export async function listVocabularies(tdb: TenantDb): Promise<VocabularyRow[]> {
  return tdb.all<VocabularyRow>(
    `SELECT v.id, v.name, v.slug, v.created_at,
            (SELECT COUNT(*) FROM controlled_vocabulary_values cv
              WHERE cv.vocabulary_id = v.id) AS value_count,
            (SELECT COUNT(*) FROM controlled_vocabulary_values cv
              WHERE cv.vocabulary_id = v.id AND cv.is_active = 1) AS active_value_count
       FROM controlled_vocabularies v
      ORDER BY v.name ASC`,
  );
}

export async function getVocabulary(
  tdb: TenantDb, id: number,
): Promise<VocabularyRow | null> {
  const row = await tdb.get<VocabularyRow>(
    "SELECT id, name, slug, created_at FROM controlled_vocabularies WHERE id = ?", [id],
  );
  return row ?? null;
}

export async function listValues(
  tdb: TenantDb, vocabularyId: number, opts: { activeOnly?: boolean } = {},
): Promise<VocabularyValueRow[]> {
  const activeClause = opts.activeOnly ? " AND is_active = 1" : "";
  return tdb.all<VocabularyValueRow>(
    `SELECT id, vocabulary_id, value, label, order_index, is_active
       FROM controlled_vocabulary_values
      WHERE vocabulary_id = ?${activeClause}
      ORDER BY order_index ASC, id ASC`,
    [vocabularyId],
  );
}

export async function createVocabulary(
  tdb: TenantDb, input: { name: string; slug?: string },
): Promise<VocabularyRow> {
  const name = (input.name ?? "").trim();
  if (!name) throw new VocabularyError("name_required");
  if (name.length > MAX_NAME) throw new VocabularyError("name_too_long");
  const slug = (input.slug?.trim() ? slugify(input.slug) : slugify(name)) || "vocabulary";

  const nameClash = await tdb.get<{ id: number }>(
    "SELECT id FROM controlled_vocabularies WHERE name = ?", [name],
  );
  if (nameClash) throw new VocabularyError("name_taken");
  const slugClash = await tdb.get<{ id: number }>(
    "SELECT id FROM controlled_vocabularies WHERE slug = ?", [slug],
  );
  if (slugClash) throw new VocabularyError("slug_taken");

  const id = Number((await tdb.run(
    "INSERT INTO controlled_vocabularies (name, slug) VALUES (?, ?)", [name, slug],
  )).lastInsertRowid);
  return (await getVocabulary(tdb, id))!;
}

export async function renameVocabulary(
  tdb: TenantDb, id: number, name: string,
): Promise<VocabularyRow> {
  const trimmed = (name ?? "").trim();
  if (!trimmed) throw new VocabularyError("name_required");
  if (trimmed.length > MAX_NAME) throw new VocabularyError("name_too_long");
  const existing = await getVocabulary(tdb, id);
  if (!existing) throw new VocabularyError("vocabulary_not_found");

  const clash = await tdb.get<{ id: number }>(
    "SELECT id FROM controlled_vocabularies WHERE name = ? AND id <> ?", [trimmed, id],
  );
  if (clash) throw new VocabularyError("name_taken");

  // The slug deliberately does NOT follow the rename: it is the stable handle.
  await tdb.run("UPDATE controlled_vocabularies SET name = ? WHERE id = ?", [trimmed, id]);
  return (await getVocabulary(tdb, id))!;
}

/**
 * Hard-deletes a vocabulary and (by cascade) its values.
 *
 * Fields still pointing at it degrade to their inline options rather than
 * breaking — see resolveVocabularyOptions. That is the reason this is allowed
 * to be a plain delete rather than refusing while referenced: config_json is
 * free-form and there is no index over it, so "is anything still using this?"
 * cannot be answered cheaply or reliably, and a wrong "no" would be worse than
 * a graceful degrade.
 */
export async function deleteVocabulary(tdb: TenantDb, id: number): Promise<void> {
  const existing = await getVocabulary(tdb, id);
  if (!existing) throw new VocabularyError("vocabulary_not_found");
  await tdb.run("DELETE FROM controlled_vocabulary_values WHERE vocabulary_id = ?", [id]);
  await tdb.run("DELETE FROM controlled_vocabularies WHERE id = ?", [id]);
}

export async function addValue(
  tdb: TenantDb,
  vocabularyId: number,
  input: { value: string; label?: string; order_index?: number },
): Promise<VocabularyValueRow> {
  const vocab = await getVocabulary(tdb, vocabularyId);
  if (!vocab) throw new VocabularyError("vocabulary_not_found");

  const value = (input.value ?? "").trim();
  if (!value) throw new VocabularyError("value_required");
  const label = (input.label ?? "").trim() || value;

  const clash = await tdb.get<{ id: number }>(
    "SELECT id FROM controlled_vocabulary_values WHERE vocabulary_id = ? AND value = ?",
    [vocabularyId, value],
  );
  if (clash) throw new VocabularyError("value_taken");

  let order = input.order_index;
  if (order == null || !Number.isFinite(order)) {
    const last = await tdb.get<{ max_order: number | null }>(
      "SELECT MAX(order_index) AS max_order FROM controlled_vocabulary_values WHERE vocabulary_id = ?",
      [vocabularyId],
    );
    order = (last?.max_order ?? -1) + 1;
  }

  const id = Number((await tdb.run(
    `INSERT INTO controlled_vocabulary_values (vocabulary_id, value, label, order_index, is_active)
     VALUES (?, ?, ?, ?, 1)`,
    [vocabularyId, value, label, order],
  )).lastInsertRowid);

  return (await tdb.get<VocabularyValueRow>(
    "SELECT id, vocabulary_id, value, label, order_index, is_active FROM controlled_vocabulary_values WHERE id = ?",
    [id],
  ))!;
}

/**
 * Update a value's label, order or active flag.
 *
 * `value` itself is NOT updatable, on purpose: it is what is already stored in
 * every document's data_json that selected it, and changing it here would
 * orphan those documents against a value that no longer exists in the
 * vocabulary. Retire the old value and add a new one instead — which is exactly
 * what is_active is for.
 */
export async function updateValue(
  tdb: TenantDb,
  vocabularyId: number,
  valueId: number,
  patch: { label?: string; order_index?: number; is_active?: boolean },
): Promise<VocabularyValueRow> {
  const row = await tdb.get<VocabularyValueRow>(
    `SELECT id, vocabulary_id, value, label, order_index, is_active
       FROM controlled_vocabulary_values WHERE id = ? AND vocabulary_id = ?`,
    [valueId, vocabularyId],
  );
  if (!row) throw new VocabularyError("value_not_found");

  const label = patch.label !== undefined ? (patch.label.trim() || row.value) : row.label;
  const order = patch.order_index !== undefined && Number.isFinite(patch.order_index)
    ? patch.order_index
    : row.order_index;
  const isActive = patch.is_active !== undefined ? (patch.is_active ? 1 : 0) : row.is_active;

  await tdb.run(
    "UPDATE controlled_vocabulary_values SET label = ?, order_index = ?, is_active = ? WHERE id = ?",
    [label, order, isActive, valueId],
  );
  return (await tdb.get<VocabularyValueRow>(
    "SELECT id, vocabulary_id, value, label, order_index, is_active FROM controlled_vocabulary_values WHERE id = ?",
    [valueId],
  ))!;
}

// ---------------------------------------------------------------------------
// Attaching a vocabulary to a field
// ---------------------------------------------------------------------------

export interface VocabularyCapableField {
  id: number;
  object_type_id: number;
  object_type_name: string;
  name: string;
  slug: string;
  field_type: string;
  /** The vocabulary it currently resolves from, or null for inline options. */
  vocabulary_id: number | null;
  /** How many inline options it still carries (shown so an admin knows what they are overriding). */
  inline_option_count: number;
}

/**
 * Every select-type field in the tenant, with its current vocabulary link.
 *
 * This exists because the field-definition editor under Content Types edits
 * config_json through typed controls (an options textarea, a choices textarea)
 * and has no surface for an arbitrary key. Rather than widen that editor, a
 * vocabulary is attached from the vocabulary's own admin page — which is also
 * the more natural direction to work in: "which fields should use this list?"
 * rather than "which list should this field use?".
 */
export async function listVocabularyCapableFields(
  tdb: TenantDb,
): Promise<VocabularyCapableField[]> {
  const types = [...VOCABULARY_CAPABLE_FIELD_TYPES];
  const placeholders = types.map(() => "?").join(",");
  const rows = await tdb.all<{
    id: number; object_type_id: number; object_type_name: string;
    name: string; slug: string; field_type: string; config_json: string;
  }>(
    `SELECT fd.id, fd.object_type_id, fd.name, fd.slug, fd.field_type, fd.config_json,
            (SELECT ot.name FROM object_types ot WHERE ot.id = fd.object_type_id) AS object_type_name
       FROM field_definitions fd
      WHERE fd.field_type IN (${placeholders})
      ORDER BY fd.object_type_id ASC, fd.order_index ASC, fd.id ASC`,
    types,
  );

  return rows.map((r) => {
    let config: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(r.config_json || "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        config = parsed as Record<string, unknown>;
      }
    } catch { /* malformed config reads as empty */ }
    const inline = (config as { options?: unknown }).options ?? (config as { choices?: unknown }).choices;
    return {
      id: r.id,
      object_type_id: r.object_type_id,
      object_type_name: r.object_type_name ?? `#${r.object_type_id}`,
      name: r.name,
      slug: r.slug,
      field_type: r.field_type,
      vocabulary_id: vocabularyIdFromConfig(config),
      inline_option_count: Array.isArray(inline) ? inline.length : 0,
    };
  });
}

/**
 * Point a field at a vocabulary, or clear the link with null.
 *
 * MERGES into the existing config_json rather than replacing it: every other
 * key the field carries (and the inline options themselves) must survive, so
 * that clearing vocabulary_id restores the previous behaviour exactly. The
 * inline options are deliberately NOT stripped — see the contract comment at
 * the top of this file.
 */
export async function setFieldVocabulary(
  tdb: TenantDb,
  fieldId: number,
  vocabularyId: number | null,
): Promise<VocabularyCapableField | null> {
  const field = await tdb.get<{ id: number; field_type: string; config_json: string }>(
    "SELECT id, field_type, config_json FROM field_definitions WHERE id = ?", [fieldId],
  );
  if (!field) throw new VocabularyError("value_not_found", "field_not_found");

  if (vocabularyId != null) {
    const vocab = await getVocabulary(tdb, vocabularyId);
    if (!vocab) throw new VocabularyError("vocabulary_not_found");
  }

  let config: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(field.config_json || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      config = parsed as Record<string, unknown>;
    }
  } catch { /* malformed config is replaced by a well-formed one */ }

  if (vocabularyId == null) {
    delete config.vocabulary_id;
  } else {
    config.vocabulary_id = vocabularyId;
  }

  await tdb.run(
    "UPDATE field_definitions SET config_json = ? WHERE id = ?",
    [JSON.stringify(config), fieldId],
  );

  const all = await listVocabularyCapableFields(tdb);
  return all.find((f) => f.id === fieldId) ?? null;
}

/**
 * Retire a value. There is deliberately no hard delete for values.
 *
 * See migration 069: documents store the value STRING, so deleting the row
 * strips the label off every document that already selected it. Deactivating
 * removes it from what new documents are offered while keeping it displayable
 * forever.
 */
export async function deactivateValue(
  tdb: TenantDb, vocabularyId: number, valueId: number,
): Promise<VocabularyValueRow> {
  return updateValue(tdb, vocabularyId, valueId, { is_active: false });
}
