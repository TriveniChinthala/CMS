/**
 * M2 — the bulk upload's downloadable manifest template and its list of valid
 * values per column.
 *
 * Both are derived from the SAME rules the importer applies
 * (services/documentBulkUpload.ts): the columns are MANIFEST_COLUMNS plus the
 * column manifestColumnFor picks for each of the object type's fields, the
 * required markers are applicableRequiredFields (Blocker 5's shared rule), and
 * the values are the options resolvePickerOptions offers the wizard. So a
 * filled-in template is, by construction, a manifest the importer accepts.
 *
 * Visibility: everything is read through the caller's TenantDb (tenant
 * isolation), the object type must be one the caller's wizard would offer
 * (CMS-73 content-type scope, as GET /api/object-types), and document types are
 * limited to those configured for it (CMS-210) that the caller's scope admits.
 * Picker options are exactly the wizard schema's, which the caller already sees
 * when creating a document by hand.
 *
 * The CSV is written with lib/csvSafe (Blocker 6): master-data names are
 * admin-entered text and are formula-neutralised like any other export.
 */

import type { TenantDb } from "../db/pg/tenantDb.js";
import { csvRow } from "../lib/csvSafe.js";
import { getContentTypeScopeForUser } from "./document.js";
import { resolvePickerOptions, type PickerOption } from "./fieldPickerOptions.js";
import { countryCodeVariants } from "../lib/countryCodes.js";
import { PRIORITIES } from "./taskPriority.js";
import { UNFILLABLE_FIELD_TYPES, applicableRequiredFields } from "./requiredFields.js";
import {
  CONTENT_TYPE_FLAG_LABELS,
  MULTI_VALUE_FIELD_TYPES,
  OPTIONAL_COLUMNS,
  PICKER_FIELD_TYPES,
  activeLifecycles,
  manifestColumnFor,
  objectTypeInScope,
  pairedDocumentTypes,
  type FieldDefinitionRow,
  type ObjectTypeRow,
} from "./documentBulkUpload.js";
import { fieldTypeAllowed, isProductsEnabledFor } from "./productsFeature.js";

/** Values listed per column before the list is cut (the response says so). */
export const MAX_VALID_VALUES_PER_COLUMN = 500;

/** The marker a required column carries in the template header (`title*`). */
export const REQUIRED_MARKER = "*";

export interface ValidValue {
  /** What to put in the cell — the label the UI shows. */
  value: string;
  /** Other spellings the importer also accepts (id, code, slug, …). */
  also?: string[];
}

export interface ValidValuesColumn {
  column: string;
  /** Human name of what the column sets. */
  label: string;
  required: boolean;
  /** Several values separated by `;` (or `|`). */
  multi: boolean;
  /** Free-form columns: what to type ("text", "number", "date YYYY-MM-DD"). */
  format?: string;
  /** Lookup columns: the accepted values (capped). */
  values?: ValidValue[];
  /** Total number of values before the cap. */
  total?: number;
  truncated?: boolean;
}

export interface UploadValidValues {
  object_type: { id: number; name: string };
  columns: ValidValuesColumn[];
}

export class TemplateNotFoundError extends Error {
  constructor() {
    super("Content type not found.");
    this.name = "TemplateNotFoundError";
  }
}

interface Context {
  ot: ObjectTypeRow;
  fields: FieldDefinitionRow[];
  required: Set<string>;
  scope: string[] | null;
}

async function loadContext(tdb: TenantDb, userId: number, objectTypeId: number): Promise<Context> {
  const ot = await tdb.get<ObjectTypeRow>(
    "SELECT id, name, slug, content_type_flag FROM object_types WHERE id = ?", [objectTypeId],
  );
  const scope = await getContentTypeScopeForUser(tdb, userId);
  // Out of scope answers exactly like "does not exist": no existence oracle.
  if (!ot || !objectTypeInScope(ot, scope)) throw new TemplateNotFoundError();
  const all = await tdb.all<FieldDefinitionRow>(
    `SELECT slug, name, field_type, config_json FROM field_definitions
      WHERE object_type_id = ? ORDER BY order_index ASC, id ASC`,
    [ot.id],
  );
  // A Product field is only there while the tenant's product master is on (services/productsFeature.ts).
  const productsOn = await isProductsEnabledFor(tdb);
  const fields = all.filter((f) => !UNFILLABLE_FIELD_TYPES.has(f.field_type) && fieldTypeAllowed(f.field_type, productsOn));
  const required = new Set((await applicableRequiredFields(tdb, ot.id)).map((f) => f.slug));
  return { ot, fields, required, scope };
}

function parseConfig(raw: string | null): Record<string, unknown> {
  try { return (JSON.parse(raw ?? "{}") ?? {}) as Record<string, unknown>; } catch { return {}; }
}

function cap(values: ValidValue[]): Pick<ValidValuesColumn, "values" | "total" | "truncated"> {
  return {
    values: values.slice(0, MAX_VALID_VALUES_PER_COLUMN),
    total: values.length,
    truncated: values.length > MAX_VALID_VALUES_PER_COLUMN,
  };
}

function optionValue(o: PickerOption): ValidValue {
  return String(o.value) === o.label ? { value: o.label } : { value: o.label, also: [String(o.value)] };
}

/** M13 — a country is listed once; both ISO spellings are accepted ("IND", "IN"). */
function countryOptionValue(o: PickerOption): ValidValue {
  const codes = countryCodeVariants(o.value).filter((c) => c !== o.label);
  return codes.length > 0 ? { value: o.label, also: codes } : { value: o.label };
}

function formatFor(fieldType: string): string {
  if (fieldType === "number") return "number";
  if (fieldType === "date") return "date (YYYY-MM-DD)";
  return "text";
}

/** Document types the caller could create under this object type: every one the admin linked to it. */
async function allowedDocumentTypes(tdb: TenantDb, ctx: Context) {
  return pairedDocumentTypes(tdb, ctx.ot.id);
}

/** The accepted values of every column of `objectTypeId`'s manifest. */
export async function uploadValidValues(
  tdb: TenantDb,
  userId: number,
  objectTypeId: number,
): Promise<UploadValidValues> {
  const ctx = await loadContext(tdb, userId, objectTypeId);
  const columns: ValidValuesColumn[] = [];

  columns.push({ column: "title", label: "Title", required: true, multi: false, format: "text" });

  // object_type: the caller's visible content types. The "Promotional" /
  // "Non-Promotional" label is listed as an alias only where it is unique.
  const visible = (await tdb.all<ObjectTypeRow>(
    "SELECT id, name, slug, content_type_flag FROM object_types ORDER BY name ASC, id ASC",
  )).filter((o) => objectTypeInScope(o, ctx.scope));
  columns.push({
    column: "object_type", label: "Content type", required: true, multi: false,
    ...cap(visible.map((o) => {
      const also = [o.slug, String(o.id)];
      const flag = o.content_type_flag as keyof typeof CONTENT_TYPE_FLAG_LABELS | null;
      if (flag && visible.filter((v) => v.content_type_flag === flag).length === 1) {
        also.unshift(CONTENT_TYPE_FLAG_LABELS[flag]);
      }
      return { value: o.name, also };
    })),
  });

  columns.push({
    column: "document_type", label: "Document type", required: true, multi: false,
    ...cap((await allowedDocumentTypes(tdb, ctx)).map((t) => ({ value: t.type_label, also: [t.type_code, String(t.id)] }))),
  });
  columns.push({ column: "filename", label: "File name in the ZIP", required: true, multi: false, format: "text" });

  columns.push({
    column: "lifecycle_id", label: "Workflow", required: false, multi: false,
    ...cap((await activeLifecycles(tdb, ctx.ot.id)).map((l) => ({ value: l.name, also: [String(l.id), l.slug] }))),
  });
  const divisions = await tdb.all<{ name: string; slug: string }>(
    "SELECT name, slug FROM divisions WHERE status = 'active' ORDER BY name ASC",
  );
  columns.push({
    column: "division", label: "Division", required: false, multi: false,
    ...cap(divisions.map((d) => ({ value: d.name, also: [d.slug] }))),
  });
  columns.push({
    column: "priority", label: "Priority", required: false, multi: false,
    ...cap(PRIORITIES.map((p) => ({ value: p }))),
  });

  const optionCache = new Map<string, PickerOption[] | null>();
  for (const f of ctx.fields) {
    const column = manifestColumnFor(f, ctx.fields);
    const base = {
      column, label: f.name, required: ctx.required.has(f.slug), multi: MULTI_VALUE_FIELD_TYPES.has(f.field_type),
    };
    if (f.field_type === "product_picker") {
      // A product CODE, looked up within the row's brand (the same code may exist under another brand).
      const options = (await pickerOptions(tdb, f, optionCache)).filter((o) => o.extra?.status === "active");
      columns.push({ ...base, ...cap(options.map((o) => ({ value: String(o.extra?.code ?? o.value) }))) });
    } else if (PICKER_FIELD_TYPES.has(f.field_type)) {
      const options = await pickerOptions(tdb, f, optionCache);
      const isCountry = f.field_type === "country_picker" || f.field_type === "country_multi_picker";
      columns.push({ ...base, ...cap(options.map(isCountry ? countryOptionValue : optionValue)) });
    } else {
      columns.push({ ...base, format: formatFor(f.field_type) });
    }
  }
  return { object_type: { id: ctx.ot.id, name: ctx.ot.name }, columns };
}

async function pickerOptions(
  tdb: TenantDb,
  f: FieldDefinitionRow,
  cache: Map<string, PickerOption[] | null>,
): Promise<PickerOption[]> {
  const key = `${f.field_type}|${f.config_json ?? ""}`;
  let options = cache.get(key);
  if (options === undefined) {
    options = await resolvePickerOptions(tdb, f.field_type, parseConfig(f.config_json));
    cache.set(key, options);
  }
  return options ?? [];
}

/**
 * The template: a header row (required columns marked `*`, which the parser
 * ignores) and ONE example row of real values from this tenant's master data,
 * chosen to pass createDocument's relational checks (the example brand's own
 * molecule, that molecule's therapy area, an indication of it, an SKU of the
 * brand).
 */
export async function buildUploadTemplate(
  tdb: TenantDb,
  userId: number,
  objectTypeId: number,
): Promise<{ csv: string; fileName: string }> {
  const ctx = await loadContext(tdb, userId, objectTypeId);
  const docType = (await allowedDocumentTypes(tdb, ctx))[0];
  const optionCache = new Map<string, PickerOption[] | null>();

  // Relationally consistent picks, where the tenant's master data allows.
  const brand = await tdb.get<{ id: number; molecule_id: number | null }>(
    `SELECT id, molecule_id FROM brands WHERE status = 'active'
      ORDER BY (molecule_id IS NULL) ASC, name ASC LIMIT 1`,
  );
  const moleculeId = brand?.molecule_id ?? null;
  const molecule = moleculeId !== null
    ? await tdb.get<{ therapy_area_id: number | null }>("SELECT therapy_area_id FROM molecules WHERE id = ?", [moleculeId])
    : undefined;
  const preferred = (f: FieldDefinitionRow) => (o: PickerOption): boolean => {
    switch (f.field_type) {
      case "brand_picker": return brand !== undefined && o.value === brand.id;
      case "molecule_picker": return moleculeId !== null && o.value === moleculeId;
      case "therapy_area_picker":
      case "therapy_area_multi_picker": return molecule?.therapy_area_id != null && o.value === molecule.therapy_area_id;
      case "indication_picker": return moleculeId !== null && o.extra?.molecule_id === moleculeId;
      case "sku_picker": return brand !== undefined && o.extra?.brand_id === brand.id;
      case "product_picker": return brand !== undefined && o.extra?.brand_id === brand.id && o.extra?.status === "active";
      default: return false;
    }
  };

  const header: string[] = [];
  const example: string[] = [];
  const push = (column: string, required: boolean, value: string) => {
    header.push(required ? `${column}${REQUIRED_MARKER}` : column);
    example.push(value);
  };
  push("title", true, `Example ${docType?.type_label ?? ctx.ot.name} — Q1 launch`);
  push("object_type", true, ctx.ot.name);
  push("document_type", true, docType?.type_label ?? "");
  push("filename", true, "example-document.pdf");
  for (const c of OPTIONAL_COLUMNS) {
    push(c, false, c === "priority" ? "medium" : "");
  }
  for (const f of ctx.fields) {
    const column = manifestColumnFor(f, ctx.fields);
    let value = "";
    if (f.field_type === "product_picker") {
      // A Product cell is a product CODE of the row's brand.
      const options = await pickerOptions(tdb, f, optionCache);
      const code = options.find(preferred(f))?.extra?.code;
      value = typeof code === "string" ? code : "";
    } else if (PICKER_FIELD_TYPES.has(f.field_type)) {
      const options = await pickerOptions(tdb, f, optionCache);
      value = (options.find(preferred(f)) ?? options[0])?.label ?? "";
    } else if (f.field_type === "number") {
      value = "1";
    } else if (f.field_type === "date") {
      value = new Date().toISOString().slice(0, 10);
    } else {
      value = `Example ${f.name}`;
    }
    push(column, ctx.required.has(f.slug), value);
  }

  const slug = ctx.ot.slug.replace(/[^a-z0-9-]+/gi, "-").replace(/^-+|-+$/g, "") || `type-${ctx.ot.id}`;
  return {
    // BOM so Excel opens UTF-8 names correctly; the importer strips it.
    csv: `﻿${csvRow(header)}\r\n${csvRow(example)}\r\n`,
    fileName: `bulk-upload-template-${slug}.csv`,
  };
}
