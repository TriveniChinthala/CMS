/**
 * Cross-Tenant Document Copy — Roadmap #100.
 *
 * "Copy documents between tenants with metadata mapping."
 *
 * ---------------------------------------------------------------------------
 * This is a PLATFORM operation, not a user one
 * ---------------------------------------------------------------------------
 * Every other feature in this codebase treats the tenant boundary as absolute,
 * and services/documentCopy.ts (the same-tenant Copy with Reason, #21) is
 * explicit about it: its source lookup goes through the TenantDb wrapper, so a
 * document in another tenant simply does not exist. That is correct and is left
 * exactly as it is.
 *
 * This module is the deliberate, audited exception. It is reachable only from
 * routes/platformDocumentCopy.ts, which sits behind `requireSuperAdmin` — the
 * same gate routes/platformCrmOAuth.ts uses — and it takes BOTH tenant ids as
 * explicit arguments rather than inferring either from a session. There is no
 * code path by which a tenant user reaches it.
 *
 * ---------------------------------------------------------------------------
 * Why the mapping must be supplied, and must never be guessed
 * ---------------------------------------------------------------------------
 * Almost every metadata value on a document is a foreign key into a
 * TENANT-SCOPED table: brands, molecules, therapy areas, SKUs, indications,
 * content_taxonomy, divisions, methods of delivery, even countries_in_scope and
 * languages. Tenant A's brand id 7 and tenant B's brand id 7 are unrelated
 * rows. Copying the integer across would file one company's approved material
 * against whatever another company happens to have at that id — silently, and
 * with no way to notice.
 *
 * Name-matching is not a safer guess, it is a worse one. Two pharma tenants
 * both having a brand called "Alpha" is not evidence that they are the same
 * product; trade names are reused across markets and companies constantly. A
 * mapping that is wrong but plausible is more dangerous than one that is
 * missing, because nobody reviews it.
 *
 * So: the caller states every mapping explicitly, `planCrossTenantCopy` tells
 * them exactly which ones are required (so a UI can build the form), and an
 * omission is a clean `unmapped_reference` refusal listing everything missing
 * at once — the same "report all violations together" shape
 * services/compliance/productRegistration.ts uses, because an operator fixing
 * one mapping at a time through six round-trips is a worse experience than
 * being handed the whole list.
 *
 * ---------------------------------------------------------------------------
 * Creation goes through createDocument, exactly as the same-tenant copy does
 * ---------------------------------------------------------------------------
 * The new row is created by services/document.ts `createDocument` in the TARGET
 * tenant, never by a hand-rolled INSERT and never by cloning the source row.
 * That gives the copy the target tenant's lifecycle, its document-number
 * series, its Material ID template, its recomputed denorm columns and stage 1
 * of a freshly resolved workflow. A cloned row would carry the source tenant's
 * approval state, approval code and expiry into a library that never reviewed
 * it, which in an MLR system is the single worst thing this feature could do.
 *
 * ---------------------------------------------------------------------------
 * The source is read-only here
 * ---------------------------------------------------------------------------
 * Nothing in this module writes to the source tenant. Not a usage row, not a
 * reuse metric, not a flag on the document. The only write outside the target
 * tenant is the platform-level log row in cross_tenant_document_copies.
 */

import type { Db } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { createDocument, type DocumentRow } from "./document.js";

// ---------------------------------------------------------------------------
// Reference kinds
// ---------------------------------------------------------------------------

/**
 * The kinds of tenant-scoped reference a document can carry. One vocabulary
 * used by the plan, the mapping and the validator, so the three cannot drift.
 */
export const REFERENCE_KINDS = [
  "object_type",
  "content_taxonomy",
  "division",
  "brand",
  "molecule",
  "therapy_area",
  "sku",
  "product",
  "indication",
  "pi_section",
  "role",
  "user",
  "country",
  "language",
  "method_of_delivery",
] as const;

export type ReferenceKind = (typeof REFERENCE_KINDS)[number];

/**
 * How each kind resolves in a tenant: the table to existence-check the target
 * value against, and the column the value is matched on.
 *
 * `country` and `language` are matched on a CODE rather than an id — the
 * document stores 'IN' / 'en-GB', not a row id — but they are still
 * tenant-scoped rows (countries_in_scope, languages), so a target tenant that
 * has not put that country in scope must fail rather than silently accept it.
 */
const KIND_TABLES: Record<ReferenceKind, { table: string; column: string; label: string }> = {
  object_type:        { table: "object_types",               column: "id",           label: "name" },
  content_taxonomy:   { table: "content_taxonomy",           column: "id",           label: "type_label" },
  division:           { table: "divisions",                  column: "id",           label: "name" },
  brand:              { table: "brands",                     column: "id",           label: "name" },
  molecule:           { table: "molecules",                  column: "id",           label: "inn_name" },
  therapy_area:       { table: "therapy_areas",              column: "id",           label: "name" },
  sku:                { table: "skus",                       column: "id",           label: "label" },
  product:            { table: "products",                   column: "id",           label: "code" },
  indication:         { table: "indications",                column: "id",           label: "label" },
  pi_section:         { table: "pi_sections",                column: "id",           label: "section_name" },
  role:               { table: "roles",                      column: "id",           label: "name" },
  user:               { table: "users",                      column: "id",           label: "name" },
  country:            { table: "countries_in_scope",         column: "country_code", label: "country_name" },
  language:           { table: "languages",                  column: "slug",         label: "name" },
  method_of_delivery: { table: "methods_of_delivery",        column: "id",           label: "name" },
};

/**
 * field_definitions.field_type -> which reference kind its stored value is.
 *
 * Only the picker types whose VALUE is a tenant-scoped row are listed.
 * `audience_picker` and `channel_picker` are deliberately absent: migration 069
 * documents them as backed by the field definition's own config_json.choices —
 * plain strings, not rows — so their values travel as-is like any other text
 * field. Every other field type (text, number, date, …) carries no reference at
 * all and is copied unchanged.
 */
const PICKER_KINDS: Record<string, ReferenceKind> = {
  brand_picker: "brand",
  molecule_picker: "molecule",
  therapy_area_picker: "therapy_area",
  therapy_area_multi_picker: "therapy_area",
  sku_picker: "sku",
  product_picker: "product",
  indication_picker: "indication",
  pi_section_picker: "pi_section",
  role_picker: "role",
  user_picker: "user",
  country_picker: "country",
  country_multi_picker: "country",
  language_picker: "language",
};

/** The picker types whose values are codes (strings), not row ids. */
const CODE_KINDS = new Set<ReferenceKind>(["country", "language"]);

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

/**
 * source value -> target value, per kind. Keys are always strings (JSON object
 * keys always are); id kinds parse them back to numbers on the way out.
 */
export type ReferenceMap = Partial<Record<ReferenceKind, Record<string, string | number>>>;

export interface CrossTenantCopyInput {
  sourceTenantId: number;
  sourceDocumentId: number;
  targetTenantId: number;
  /**
   * The user in the TARGET tenant who will own the copy. Required and
   * explicit: a super-admin session has no tenant user behind it, and
   * `documents.created_by` is a real FK that also drives authorship-based
   * visibility — inventing a value here would either break the FK or hand the
   * document to an arbitrary person.
   */
  targetCreatedBy: number;
  /** Defaults to the source title. */
  title?: string;
  /** super_admins(id) — recorded on the platform log row. */
  performedBy: number;
  references: ReferenceMap;
}

export interface RequiredReference {
  kind: ReferenceKind;
  /** The value as it appears in the SOURCE tenant. */
  sourceValue: string;
  /** Human label from the source tenant, for the mapping UI. Null if missing. */
  sourceLabel: string | null;
  /** Where on the document this reference was found — for the operator. */
  origins: string[];
  /** True when the copy cannot proceed without it. */
  required: boolean;
}

export interface CrossTenantCopyPlan {
  sourceTenantId: number;
  sourceDocumentId: number;
  sourceDocumentNumber: string;
  sourceTitle: string;
  sourceObjectTypeId: number;
  sourceContentType: "promotional" | "non_promotional";
  /** Every tenant-scoped reference the source carries, needing a mapping. */
  requiredReferences: RequiredReference[];
  /** data_json keys carrying no tenant reference — copied verbatim. */
  portableFields: string[];
}

export interface CrossTenantCopyResult {
  copyLogId: number;
  sourceTenantId: number;
  sourceDocumentId: number;
  targetTenantId: number;
  targetDocumentId: number;
  targetDocumentNumber: string;
  targetVersionId: number;
  targetMaterialId: string | null;
  /** Source field slugs the target object type does not define. */
  droppedFields: string[];
}

export type CrossTenantCopyErrorCode =
  | "invalid_tenant"
  | "same_tenant"
  | "source_not_found"
  | "target_user_not_found"
  | "invalid_title"
  | "object_type_required"
  | "unmapped_reference"
  | "invalid_target_reference";

export interface UnmappedReferenceDetail {
  kind: ReferenceKind;
  sourceValue: string;
  sourceLabel: string | null;
  origins: string[];
}

export interface InvalidTargetReferenceDetail {
  kind: ReferenceKind;
  sourceValue: string;
  targetValue: string;
}

export class CrossTenantCopyError extends Error {
  constructor(
    public readonly code: CrossTenantCopyErrorCode,
    message?: string,
    public readonly details?: {
      unmapped?: UnmappedReferenceDetail[];
      invalidTargets?: InvalidTargetReferenceDetail[];
    },
  ) {
    super(message ?? code);
    this.name = "CrossTenantCopyError";
  }
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

function parseDataJson(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch { /* fall through — see documentCopy.ts for why this is not fatal */ }
  return {};
}

/** One discovered reference, keyed by kind + source value. */
interface Discovered {
  kind: ReferenceKind;
  sourceValue: string;
  origins: Set<string>;
  required: boolean;
}

function discoveryKey(kind: ReferenceKind, value: string): string {
  return `${kind}:${value}`;
}

function addDiscovery(
  into: Map<string, Discovered>,
  kind: ReferenceKind,
  rawValue: unknown,
  origin: string,
  required: boolean,
): void {
  if (rawValue == null || rawValue === "") return;
  const value = String(rawValue).trim();
  if (!value) return;
  const key = discoveryKey(kind, value);
  const existing = into.get(key);
  if (existing) {
    existing.origins.add(origin);
    existing.required = existing.required || required;
    return;
  }
  into.set(key, { kind, sourceValue: value, origins: new Set([origin]), required });
}

/**
 * Every tenant-scoped reference the source document carries.
 *
 * Deliberately scans THREE places rather than just the denorm columns:
 *
 *   1. the columns on `documents` (document_type_id, division_id, and the
 *      brand/molecule/therapy-area/sku denorms),
 *   2. the current version's data_json, resolved against the SOURCE object
 *      type's field_definitions so each value is interpreted as the field type
 *      it was stored under,
 *   3. document_methods_of_delivery.
 *
 * Scanning only (1) would be the obvious shortcut and would be wrong: the
 * denorm columns are derived from a SUBSET of the picker fields
 * (deriveDenormCols handles eight field types, the schema defines more), so a
 * document whose object type has an indication_picker or a pi_section_picker
 * would carry foreign ids into the target tenant with nothing having noticed.
 */
async function discoverReferences(
  stdb: TenantDb,
  source: DocumentRow,
  data: Record<string, unknown>,
): Promise<{ found: Map<string, Discovered>; portableFields: string[] }> {
  const found = new Map<string, Discovered>();

  // 1. Columns on `documents`.
  addDiscovery(found, "content_taxonomy", source.document_type_id, "document_type", true);
  addDiscovery(found, "division", source.division_id, "division", true);
  addDiscovery(found, "brand", source.brand_id, "brand (denormalised)", true);
  addDiscovery(found, "molecule", source.molecule_id, "molecule (denormalised)", true);
  addDiscovery(found, "therapy_area", source.therapy_area_id, "therapy_area (denormalised)", true);
  addDiscovery(found, "sku", source.sku_id, "sku (denormalised)", true);

  // 2. data_json, interpreted through the source object type's fields.
  const fieldDefs = await stdb.all<{ slug: string; field_type: string }>(
    "SELECT slug, field_type FROM field_definitions WHERE object_type_id = ?",
    [source.object_type_id],
  );
  const fieldTypeBySlug = new Map(fieldDefs.map((f) => [f.slug, f.field_type]));
  const portableFields: string[] = [];

  for (const [slug, value] of Object.entries(data)) {
    const kind = PICKER_KINDS[fieldTypeBySlug.get(slug) ?? ""];
    if (!kind) {
      if (value != null) portableFields.push(slug);
      continue;
    }
    const values: unknown[] = Array.isArray(value) ? value : [value];
    for (const v of values) addDiscovery(found, kind, v, `field: ${slug}`, true);
  }

  // 3. Method of Delivery links.
  const mods = await stdb.all<{ method_id: number }>(
    "SELECT method_id FROM document_methods_of_delivery WHERE document_id = ?",
    [source.id],
  );
  for (const m of mods) {
    addDiscovery(found, "method_of_delivery", m.method_id, "method_of_delivery", true);
  }

  return { found, portableFields };
}

/** The display label for a source reference, best-effort. */
async function labelFor(
  tdb: TenantDb,
  kind: ReferenceKind,
  value: string,
): Promise<string | null> {
  const spec = KIND_TABLES[kind];
  const param: string | number = CODE_KINDS.has(kind) ? value : Number(value);
  if (!CODE_KINDS.has(kind) && !Number.isFinite(param as number)) return null;
  const row = await tdb.get<Record<string, unknown>>(
    `SELECT ${spec.label} AS label FROM ${spec.table} WHERE ${spec.column} = ?`,
    [param],
  );
  const label = row?.label;
  return typeof label === "string" ? label : null;
}

/** Does `value` exist in this tenant for this kind? */
async function existsInTenant(
  tdb: TenantDb,
  kind: ReferenceKind,
  value: string | number,
): Promise<boolean> {
  const spec = KIND_TABLES[kind];
  const param: string | number = CODE_KINDS.has(kind) ? String(value) : Number(value);
  if (!CODE_KINDS.has(kind) && !Number.isFinite(param as number)) return false;
  // Selects the match column itself rather than a literal: the tenantDb
  // wrapper parses every statement, and a bare `SELECT 1` gives the walker
  // nothing to hang a column reference on.
  const row = await tdb.get<Record<string, unknown>>(
    `SELECT ${spec.column} AS matched FROM ${spec.table} WHERE ${spec.column} = ?`,
    [param],
  );
  return Boolean(row);
}

function lookupMapping(
  references: ReferenceMap,
  kind: ReferenceKind,
  sourceValue: string,
): string | number | undefined {
  const forKind = references[kind];
  if (!forKind) return undefined;
  const v = forKind[sourceValue];
  if (v === undefined || v === null || v === "") return undefined;
  return v;
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

/**
 * What the operator has to supply before a copy can run.
 *
 * Read-only, and the whole reason the mapping requirement is workable rather
 * than a guessing game: the UI asks for this, renders one row per required
 * reference with the source label beside it, and posts the completed map back.
 */
export async function planCrossTenantCopy(
  rawDb: Db,
  sourceTenantId: number,
  sourceDocumentId: number,
): Promise<CrossTenantCopyPlan> {
  const stdb = getTenantDb(rawDb, sourceTenantId);
  const source = await stdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [
    sourceDocumentId,
  ]);
  if (!source) throw new CrossTenantCopyError("source_not_found");

  const version = source.current_version_id
    ? await stdb.get<{ data_json: string }>(
        "SELECT data_json FROM document_versions WHERE id = ?",
        [source.current_version_id],
      )
    : null;
  const data = parseDataJson(version?.data_json);

  const { found, portableFields } = await discoverReferences(stdb, source, data);

  // The object type itself is always required, and is not discovered from the
  // document's data — it IS the document's shape.
  const requiredReferences: RequiredReference[] = [
    {
      kind: "object_type",
      sourceValue: String(source.object_type_id),
      sourceLabel: await labelFor(stdb, "object_type", String(source.object_type_id)),
      origins: ["object_type"],
      required: true,
    },
  ];

  for (const d of found.values()) {
    requiredReferences.push({
      kind: d.kind,
      sourceValue: d.sourceValue,
      sourceLabel: await labelFor(stdb, d.kind, d.sourceValue),
      origins: [...d.origins].sort(),
      required: d.required,
    });
  }

  return {
    sourceTenantId,
    sourceDocumentId,
    sourceDocumentNumber: source.document_number,
    sourceTitle: source.title,
    sourceObjectTypeId: source.object_type_id,
    sourceContentType: source.content_type,
    requiredReferences,
    portableFields: portableFields.sort(),
  };
}

// ---------------------------------------------------------------------------
// Copy
// ---------------------------------------------------------------------------

export async function copyDocumentAcrossTenants(
  rawDb: Db,
  input: CrossTenantCopyInput,
): Promise<CrossTenantCopyResult> {
  const { sourceTenantId, targetTenantId } = input;
  if (!Number.isInteger(sourceTenantId) || sourceTenantId <= 0
      || !Number.isInteger(targetTenantId) || targetTenantId <= 0) {
    throw new CrossTenantCopyError("invalid_tenant");
  }
  if (sourceTenantId === targetTenantId) {
    // Not merely redundant — routing a same-tenant copy through here would
    // bypass the authorization sequence services/documentCopy.ts enforces
    // (view-only gate, canRead on the source, content-type scope) and would
    // skip the content_reuse_metrics record that feature exists to write.
    throw new CrossTenantCopyError(
      "same_tenant",
      "Use the same-tenant Copy with Reason feature for a copy within one tenant.",
    );
  }
  if (input.title !== undefined && (typeof input.title !== "string" || !input.title.trim())) {
    throw new CrossTenantCopyError("invalid_title", "title must be a non-empty string");
  }

  for (const id of [sourceTenantId, targetTenantId]) {
    const t = await rawDb.get<{ id: number }>("SELECT id FROM tenants WHERE id = ?", [id]);
    if (!t) throw new CrossTenantCopyError("invalid_tenant", `tenant ${id} does not exist`);
  }

  const stdb = getTenantDb(rawDb, sourceTenantId);
  const ttdb = getTenantDb(rawDb, targetTenantId);

  const source = await stdb.get<DocumentRow>("SELECT * FROM documents WHERE id = ?", [
    input.sourceDocumentId,
  ]);
  if (!source) throw new CrossTenantCopyError("source_not_found");

  // The owner-to-be, checked in the TARGET tenant through the wrapper — so a
  // user id that belongs to the source tenant (the easy mistake) reports
  // not-found rather than silently attaching a foreign user to the document.
  const targetUser = await ttdb.get<{ id: number; status: string }>(
    "SELECT id, status FROM users WHERE id = ?", [input.targetCreatedBy],
  );
  if (!targetUser || targetUser.status !== "active") {
    throw new CrossTenantCopyError("target_user_not_found");
  }

  const version = source.current_version_id
    ? await stdb.get<{ data_json: string }>(
        "SELECT data_json FROM document_versions WHERE id = ?",
        [source.current_version_id],
      )
    : null;
  const sourceData = parseDataJson(version?.data_json);

  const { found } = await discoverReferences(stdb, source, sourceData);

  // -------------------------------------------------------------------------
  // 1. Every discovered reference must be mapped. All failures at once.
  // -------------------------------------------------------------------------
  const references = input.references ?? {};
  const targetObjectTypeId = lookupMapping(
    references, "object_type", String(source.object_type_id),
  );
  if (targetObjectTypeId === undefined) {
    throw new CrossTenantCopyError(
      "object_type_required",
      "references.object_type must map the source object type to one in the target tenant.",
    );
  }

  const unmapped: UnmappedReferenceDetail[] = [];
  const resolved = new Map<string, string | number>();
  for (const d of found.values()) {
    const target = lookupMapping(references, d.kind, d.sourceValue);
    if (target === undefined) {
      unmapped.push({
        kind: d.kind,
        sourceValue: d.sourceValue,
        sourceLabel: await labelFor(stdb, d.kind, d.sourceValue),
        origins: [...d.origins].sort(),
      });
      continue;
    }
    resolved.set(discoveryKey(d.kind, d.sourceValue), target);
  }
  if (unmapped.length > 0) {
    throw new CrossTenantCopyError(
      "unmapped_reference",
      `${unmapped.length} reference(s) on the source document have no mapping into tenant ${targetTenantId}.`,
      { unmapped },
    );
  }

  // -------------------------------------------------------------------------
  // 2. Every mapped TARGET value must actually exist in the target tenant.
  //
  // Checked through the target TenantDb, so a target id that belongs to a
  // third tenant fails here rather than being written. Without this step the
  // mapping would merely move the guessing from the system to the operator.
  // -------------------------------------------------------------------------
  const invalidTargets: InvalidTargetReferenceDetail[] = [];
  if (!(await existsInTenant(ttdb, "object_type", targetObjectTypeId))) {
    invalidTargets.push({
      kind: "object_type",
      sourceValue: String(source.object_type_id),
      targetValue: String(targetObjectTypeId),
    });
  }
  for (const d of found.values()) {
    const target = resolved.get(discoveryKey(d.kind, d.sourceValue))!;
    if (!(await existsInTenant(ttdb, d.kind, target))) {
      invalidTargets.push({
        kind: d.kind,
        sourceValue: d.sourceValue,
        targetValue: String(target),
      });
    }
  }
  if (invalidTargets.length > 0) {
    throw new CrossTenantCopyError(
      "invalid_target_reference",
      `${invalidTargets.length} mapped value(s) do not exist in tenant ${targetTenantId}.`,
      { invalidTargets },
    );
  }

  // -------------------------------------------------------------------------
  // 3. Remap data_json onto the TARGET object type's fields.
  //
  // Matched by SLUG, which is the only stable identifier a field has across
  // tenants (ids are tenant-scoped like everything else). A slug the target
  // object type does not define is dropped and REPORTED — carrying it would
  // put a value into data_json that no field definition describes, which
  // deriveDenormCols and every form renderer would then ignore silently.
  // -------------------------------------------------------------------------
  const targetObjectTypeIdNum = Number(targetObjectTypeId);
  const targetFields = await ttdb.all<{ slug: string; field_type: string }>(
    "SELECT slug, field_type FROM field_definitions WHERE object_type_id = ?",
    [targetObjectTypeIdNum],
  );
  const targetTypeBySlug = new Map(targetFields.map((f) => [f.slug, f.field_type]));
  const sourceFields = await stdb.all<{ slug: string; field_type: string }>(
    "SELECT slug, field_type FROM field_definitions WHERE object_type_id = ?",
    [source.object_type_id],
  );
  const sourceTypeBySlug = new Map(sourceFields.map((f) => [f.slug, f.field_type]));

  const mappedData: Record<string, unknown> = {};
  const droppedFields: string[] = [];

  for (const [slug, value] of Object.entries(sourceData)) {
    if (!targetTypeBySlug.has(slug)) {
      if (value != null) droppedFields.push(slug);
      continue;
    }
    const kind = PICKER_KINDS[sourceTypeBySlug.get(slug) ?? ""];
    if (!kind) {
      mappedData[slug] = value;
      continue;
    }
    const wasArray = Array.isArray(value);
    const values: unknown[] = wasArray ? (value as unknown[]) : [value];
    const remapped = values
      .map((v) => {
        if (v == null || v === "") return null;
        const t = resolved.get(discoveryKey(kind, String(v).trim()));
        if (t === undefined) return null;
        return CODE_KINDS.has(kind) ? String(t) : Number(t);
      })
      .filter((v) => v !== null);
    // Shape is preserved: a single-value picker stays scalar, a multi picker
    // stays an array. Handing an array to a scalar picker (or vice versa) would
    // be read back wrong by deriveDenormCols and by the form renderer.
    if (wasArray) mappedData[slug] = remapped;
    else if (remapped.length > 0) mappedData[slug] = remapped[0];
  }

  // -------------------------------------------------------------------------
  // 4. Create in the target tenant, through the real engine.
  // -------------------------------------------------------------------------
  const created = await createDocument(rawDb, targetTenantId, input.targetCreatedBy, {
    document_type_id: null,
    objectTypeId: targetObjectTypeIdNum,
    title: input.title?.trim() || source.title,
    data: mappedData,
  });

  // Metadata that lives on `documents` rather than in data_json — the same
  // three columns the same-tenant copy writes immediately after its own
  // createDocument call, with the two tenant-scoped ones remapped.
  //
  // content_type is NOT a tenant reference: 'promotional' / 'non_promotional'
  // is a fixed vocabulary in every tenant, so it carries over unchanged.
  const mappedDocType = source.document_type_id != null
    ? Number(resolved.get(discoveryKey("content_taxonomy", String(source.document_type_id))))
    : null;
  const mappedDivision = source.division_id != null
    ? Number(resolved.get(discoveryKey("division", String(source.division_id))))
    : null;

  await ttdb.run(
    `UPDATE documents SET document_type_id = ?, content_type = ?, division_id = ? WHERE id = ?`,
    [mappedDocType, source.content_type, mappedDivision, created.documentId],
  );

  // Methods of Delivery, row by row through the mapping.
  const sourceMods = await stdb.all<{ method_id: number }>(
    "SELECT method_id FROM document_methods_of_delivery WHERE document_id = ?",
    [source.id],
  );
  for (const m of sourceMods) {
    const mapped = resolved.get(discoveryKey("method_of_delivery", String(m.method_id)));
    if (mapped === undefined) continue;
    await ttdb.run(
      `INSERT INTO document_methods_of_delivery (document_id, method_id) VALUES (?, ?)
       ON CONFLICT (document_id, method_id) DO NOTHING`,
      [created.documentId, Number(mapped)],
    );
  }

  // -------------------------------------------------------------------------
  // 5. The platform log. Raw Db — this row belongs to neither tenant.
  // -------------------------------------------------------------------------
  const logged = await rawDb.run(
    `INSERT INTO cross_tenant_document_copies
       (source_tenant_id, source_document_id, target_tenant_id, target_document_id,
        source_document_number, target_document_number, mapping_json, dropped_fields, performed_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      sourceTenantId, source.id, targetTenantId, created.documentId,
      source.document_number, created.documentNumber,
      JSON.stringify({ object_type: { [String(source.object_type_id)]: targetObjectTypeIdNum },
                       ...references }),
      JSON.stringify(droppedFields.sort()),
      input.performedBy,
    ],
  );

  return {
    copyLogId: Number(logged.lastInsertRowid),
    sourceTenantId,
    sourceDocumentId: source.id,
    targetTenantId,
    targetDocumentId: created.documentId,
    targetDocumentNumber: created.documentNumber,
    targetVersionId: created.versionId,
    targetMaterialId: created.materialId,
    droppedFields: droppedFields.sort(),
  };
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

export interface CrossTenantCopyLogRow {
  id: number;
  source_tenant_id: number;
  source_document_id: number;
  source_document_number: string | null;
  target_tenant_id: number;
  target_document_id: number;
  target_document_number: string | null;
  dropped_fields: unknown;
  performed_by: number;
  created_at: string;
  source_tenant_name: string | null;
  target_tenant_name: string | null;
}

export async function listCrossTenantCopies(
  rawDb: Db,
  opts: { limit?: number; sourceTenantId?: number; targetTenantId?: number } = {},
): Promise<CrossTenantCopyLogRow[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.sourceTenantId != null) { where.push("c.source_tenant_id = ?"); params.push(opts.sourceTenantId); }
  if (opts.targetTenantId != null) { where.push("c.target_tenant_id = ?"); params.push(opts.targetTenantId); }
  const limit = Math.min(Math.max(Number(opts.limit ?? 100), 1), 500);
  return rawDb.all<CrossTenantCopyLogRow>(
    `SELECT c.*,
            (SELECT t.name FROM tenants t WHERE t.id = c.source_tenant_id) AS source_tenant_name,
            (SELECT t.name FROM tenants t WHERE t.id = c.target_tenant_id) AS target_tenant_name
       FROM cross_tenant_document_copies c
      ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY c.created_at DESC, c.id DESC
      LIMIT ${limit}`,
    params,
  );
}
