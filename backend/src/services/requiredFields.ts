/**
 * Required document metadata — the ONE backend rule every write path shares.
 *
 * An object type's field_definitions carry an admin-configured `required`
 * flag (e.g. Promotional Material: Start Date, Country, Therapy Area,
 * Molecule, Brand, Language). Until this module existed only the browser
 * enforced it (DocumentFieldRenderer.validateDynamicFields), so the ZIP+CSV
 * bulk upload, the bulk Edit Fields job, the single-document PATCH and any
 * direct API caller could create or leave documents without them.
 *
 * Callers:
 *   - createDocument({ enforceRequiredFields: true }) — POST /api/documents
 *     (which the single wizard, Upload multiple and the CMS-248 drag-and-drop
 *     hand-off all use) and the ZIP+CSV bulk upload. Derived creations (copy,
 *     translation, AI localisation / brief) and the MCP saveDraftToCms AI
 *     draft are left unenforced on create — see CreateDocumentInput.
 *   - updateDocumentData — the single funnel behind PATCH /api/documents/:id
 *     AND the bulk update job (data replace and data_patch merge alike).
 *
 * The rule:
 *   - a field counts when `required` is set and its type is one the create
 *     form can actually fill (the same UNSUPPORTED_TYPES the wizard skips —
 *     a required `file_upload` field must not make every document impossible);
 *   - empty = undefined, null, a blank/whitespace-only string, or an empty
 *     array — the wizard's own definition, plus whitespace;
 *   - field visibility: field_definitions have no visibility conditions or
 *     content-type scoping today (config_json holds only maxLength / min / max
 *     / step / options / choices / target slug), so there is no "hidden for
 *     this document" case to exempt. If conditions are ever added, the
 *     exemption belongs in `applicableRequiredFields` below and nowhere else.
 *
 * Edits use a NO-WORSENING rule (see checkRequiredFieldsOnUpdate): a document
 * that is ALREADY missing a required value (legacy / pre-enforcement Beta
 * data) stays editable — its other fields can still be set — but no edit may
 * empty a required field that currently has a value. Existing rows are never
 * rejected retroactively and no migration touches them.
 */
import type { TenantDb } from "../db/pg/tenantDb.js";
import { PRODUCT_FIELD_TYPE, fieldTypeAllowed, isProductsEnabledFor } from "./productsFeature.js";

/** Field types no create form can fill; never enforced as required. Mirrors
 *  frontend DocumentFieldRenderer UNSUPPORTED_TYPES. */
export const UNFILLABLE_FIELD_TYPES: ReadonlySet<string> = new Set([
  "claim_reference", "pi_section_picker", "file_upload", "lookup",
]);

export interface RequiredFieldDef {
  slug: string;
  name: string;
  field_type: string;
}

export class RequiredFieldsMissingError extends Error {
  readonly code = "required_fields_missing";
  constructor(public readonly missing: RequiredFieldDef[], prefix = "Missing required") {
    super(`${prefix}: ${missing.map((f) => f.name).join(", ")}`);
    this.name = "RequiredFieldsMissingError";
  }
}

export function isEmptyFieldValue(v: unknown): boolean {
  if (v === undefined || v === null) return true;
  if (typeof v === "string") return v.trim() === "";
  if (Array.isArray(v)) return v.length === 0;
  return false;
}

/**
 * The object type's required, fillable fields, in form order. A Product field exists for the form only while the tenant's
 * product master is on (services/productsFeature.ts): off, it is hidden and never required.
 */
export async function applicableRequiredFields(
  tdb: TenantDb,
  objectTypeId: number,
): Promise<RequiredFieldDef[]> {
  const rows = await tdb.all<RequiredFieldDef>(
    `SELECT slug, name, field_type FROM field_definitions
      WHERE object_type_id = ? AND required = 1
      ORDER BY order_index ASC, id ASC`,
    [objectTypeId],
  );
  const fillable = rows.filter((f) => !UNFILLABLE_FIELD_TYPES.has(f.field_type));
  if (!fillable.some((f) => f.field_type === PRODUCT_FIELD_TYPE)) return fillable;
  const productsOn = await isProductsEnabledFor(tdb);
  return fillable.filter((f) => fieldTypeAllowed(f.field_type, productsOn));
}

/** Pure: which of `required` are empty in `data`. */
export function missingRequiredFields(
  required: RequiredFieldDef[],
  data: Record<string, unknown>,
): RequiredFieldDef[] {
  return required.filter((f) => isEmptyFieldValue(data[f.slug]));
}

/**
 * validateRequiredFields — for CREATE. Every applicable required field must
 * have a value. Throws RequiredFieldsMissingError naming them.
 */
export async function validateRequiredFields(
  tdb: TenantDb,
  objectTypeId: number,
  data: Record<string, unknown>,
): Promise<void> {
  const missing = missingRequiredFields(await applicableRequiredFields(tdb, objectTypeId), data);
  if (missing.length > 0) throw new RequiredFieldsMissingError(missing);
}

/**
 * checkRequiredFieldsOnUpdate — for EDITS (single PATCH and bulk update, via
 * updateDocumentData). Throws only for required fields that HAD a value in
 * `previous` and are empty in `next`; a field that was already empty may stay
 * empty, so legacy incomplete documents remain editable without being made
 * worse.
 */
export async function checkRequiredFieldsOnUpdate(
  tdb: TenantDb,
  objectTypeId: number,
  previous: Record<string, unknown>,
  next: Record<string, unknown>,
): Promise<void> {
  const required = await applicableRequiredFields(tdb, objectTypeId);
  const alreadyMissing = new Set(missingRequiredFields(required, previous).map((f) => f.slug));
  const newlyMissing = missingRequiredFields(required, next).filter((f) => !alreadyMissing.has(f.slug));
  if (newlyMissing.length > 0) {
    throw new RequiredFieldsMissingError(newlyMissing, "Cannot clear required field(s)");
  }
}
