/**
 * Product-catalog spreadsheet engine.
 *
 * The catalog entities form one dependency chain (therapy area → molecule →
 * brand → SKU) plus divisions, which hang brands off an organization. The
 * generic registry uploader in `masterData.ts` treats each table in isolation,
 * which makes standing up a new tenant a five-file, five-upload dance where a
 * typo in a foreign key is only discovered on the next file.
 *
 * This engine instead produces ONE workbook with a sheet per entity, in
 * dependency order, where every reference column is a real Excel dropdown
 * populated from the tenant's current rows. Anything typed that is not in the
 * list is allowed: it resolves against a row created earlier in the same file
 * (sheets are processed in order inside a single transaction), or fails
 * validation with a message naming the sheet that should define it.
 *
 * The same code drives the single-entity downloads, so "Brands" on its own
 * carries the identical columns, dropdowns, and rules as the Brands sheet of
 * the combined workbook.
 */
import { restoreCsvFormulaPrefix } from "../lib/csvSafe.js";
import * as XLSX from "xlsx";
import { type Db, withTransaction } from "../db/pg/index.js";
import {
  buildStyledWorkbook,
  isReservedSheet,
  type StyledColumn,
  type StyledList,
  type StyledSheet,
} from "./masterDataWorkbook.js";
import {
  PRODUCT_DESCRIPTION_MAX,
  PRODUCT_NAME_MAX,
  PRODUCT_TYPE_MAX,
  SKU_VARIANT_MAX,
  normaliseProductCode,
  parseSheetDate,
  productCodeProblem,
  toSheetDate,
} from "./products.js";
import { describeSkuUsage, skuUsage } from "./skuUsage.js";

// ---------------------------------------------------------------------------
// Sheet specs
// ---------------------------------------------------------------------------

export type CatalogSheetKey =
  | "therapy_areas"
  | "molecules"
  | "brands"
  | "products"
  | "skus"
  | "divisions";

/** Dependency order. Every import runs sheets in exactly this sequence. */
export const CATALOG_ORDER: readonly CatalogSheetKey[] = [
  "therapy_areas",
  "molecules",
  "brands",
  "products",
  "skus",
  "divisions",
];

type ListKey =
  | "therapy_areas"
  | "molecules"
  | "brands"
  | "business_units"
  | "countries"
  | "dosage_forms";

type ColumnKind =
  | "text"
  | "int"
  | "bool"
  | "enum"
  | "ref"
  | "reflist"
  | "csv"
  /** A date: m/d/yyyy (the Salesforce sheet's format) or yyyy-mm-dd; stored as yyyy-mm-dd. */
  | "date"
  /** A column of the source sheet that the import does not read (exported blank). */
  | "ignored"
  /** Round-trip identity column: written on export, never taken from input. */
  | "readonly";

interface CatalogColumn {
  key: string;
  header: string;
  kind: ColumnKind;
  required?: boolean;
  /**
   * Required to create a row, but blank is accepted on an existing one and
   * means "leave as is". Lets tenants whose legacy rows predate the column
   * round-trip a download without having to backfill it first.
   */
  requiredForNew?: boolean;
  enumValues?: readonly string[];
  list?: ListKey;
  /** Applied when the column is present in the file but the cell is blank. */
  defaultValue?: string | number;
  /**
   * A brand reference that also matches when the cell has a trailing " Group" the brand name does not have
   * ("ACAROID Group" is brand "ACAROID"), as the Salesforce product sheet writes its Parent Brand.
   */
  brandGroupMatch?: boolean;
  /**
   * Required, except on a row that names an existing Custom SKU: its code was generated from a template and a product
   * row, so it has no strength, pack size or dosage form.
   */
  blankForCustomSku?: boolean;
  help: string;
  example: string | number;
  width?: number;
}

export interface CatalogSheetSpec {
  key: CatalogSheetKey;
  /** Worksheet tab name. Also how an uploaded file's sheet is matched. */
  sheetName: string;
  label: string;
  table: string;
  /** One-liner shown in the UI and on the Notes sheet. */
  description: string;
  /** What identifies a row for update-vs-insert. */
  identity: string;
  columns: readonly CatalogColumn[];
}

const STATUS = ["active", "inactive"] as const;

const DOSAGE_FORMS = [
  "Tablet", "Capsule", "Syrup", "Suspension", "Injection", "Infusion",
  "Cream", "Ointment", "Gel", "Drops", "Inhaler", "Patch", "Sachet", "Powder",
] as const;

export const CATALOG_SHEETS: readonly CatalogSheetSpec[] = [
  {
    key: "therapy_areas",
    sheetName: "Therapy Areas",
    label: "Therapy Areas",
    table: "therapy_areas",
    description: "Top of the catalog. Nothing else can be imported before the therapy areas it points at exist.",
    identity: "Therapy Area name",
    columns: [
      {
        key: "name",
        header: "Therapy Area",
        kind: "text",
        required: true,
        width: 28,
        help: "Identity of the row. An existing name updates that therapy area; a new name creates one. Renaming here creates a second row rather than renaming the original.",
        example: "Immunology",
      },
      {
        key: "parent_id",
        header: "Parent Therapy Area",
        kind: "ref",
        list: "therapy_areas",
        width: 28,
        help: "Optional. Pick an existing therapy area, or type one that appears on an EARLIER row of this sheet. Leave blank for a top-level area.",
        example: "",
      },
      {
        key: "status",
        header: "Status",
        kind: "enum",
        enumValues: STATUS,
        defaultValue: "active",
        width: 12,
        help: "active or inactive. Inactive areas stay linked to history but disappear from document pickers. Blank means active.",
        example: "active",
      },
    ],
  },
  {
    key: "molecules",
    sheetName: "Molecules",
    label: "Molecules",
    table: "molecules",
    description: "Active substances. Each molecule may sit under a therapy area and under parent molecules (for combinations).",
    identity: "INN name",
    columns: [
      {
        key: "inn_name",
        header: "INN Name",
        kind: "text",
        required: true,
        width: 26,
        help: "International Non-proprietary Name — the identity of the row. An existing INN updates that molecule; a new one creates it.",
        example: "examplumab",
      },
      {
        key: "therapy_area_id",
        header: "Therapy Area",
        kind: "ref",
        list: "therapy_areas",
        width: 26,
        help: "Pick from the list, or type a name defined on the Therapy Areas sheet of this workbook. Unknown names are rejected — create the therapy area first.",
        example: "Immunology",
      },
      {
        key: "atc_code",
        header: "ATC Code",
        kind: "text",
        width: 14,
        help: "WHO Anatomical Therapeutic Chemical code, e.g. L04AA99. Optional.",
        example: "L04AA99",
      },
      {
        key: "therapeutic_class",
        header: "Therapeutic Class",
        kind: "text",
        width: 24,
        help: "Free text, e.g. \"Monoclonal antibody\". Optional.",
        example: "Monoclonal antibody",
      },
      {
        key: "route_of_administration",
        header: "Route of Administration",
        kind: "text",
        width: 24,
        help: "Free text, e.g. \"Subcutaneous\", \"Oral\". Optional.",
        example: "Subcutaneous",
      },
      {
        key: "strengths",
        header: "Strengths",
        kind: "csv",
        width: 26,
        help: "Comma-separated list of the strengths this molecule ships in, e.g. \"50 mg, 100 mg\". Free text — no dropdown, because a cell holds several values.",
        example: "50 mg, 100 mg",
      },
      {
        key: "is_combination",
        header: "Combination Product",
        kind: "bool",
        defaultValue: 0,
        width: 20,
        help: "Yes for a fixed-dose combination, No for a single substance. Blank means No.",
        example: "No",
      },
      {
        key: "parent_molecule_ids",
        header: "Parent Molecules",
        kind: "reflist",
        list: "molecules",
        width: 30,
        help: "Comma-separated INN names of the constituent molecules of a combination. Each must already exist or appear on an EARLIER row. No dropdown — a cell holds several values; see the Reference Lists sheet.",
        example: "",
      },
      {
        key: "status",
        header: "Status",
        kind: "enum",
        enumValues: STATUS,
        defaultValue: "active",
        width: 12,
        help: "active or inactive. Blank means active.",
        example: "active",
      },
    ],
  },
  {
    key: "brands",
    sheetName: "Brands",
    label: "Brands",
    table: "brands",
    description:
      "Marketed brand names, each pointing at a molecule (and through it a therapy area), with status, launch year and " +
      "registered countries.",
    identity: "Brand name",
    columns: [
      {
        key: "name",
        header: "Brand Name",
        kind: "text",
        required: true,
        width: 26,
        help: "Identity of the row. An existing brand name updates that brand; a new name creates one.",
        example: "Examplumab",
      },
      {
        key: "__therapy_area",
        header: "Therapy Area",
        kind: "ref",
        list: "therapy_areas",
        width: 26,
        help: "Cross-check only: a brand's therapy area is stored on its molecule, not on the brand. Fill it and the import fails if it disagrees with the molecule's therapy area, which catches a mis-picked molecule. Leave blank to skip the check.",
        example: "Immunology",
      },
      {
        key: "molecule_id",
        header: "Molecule",
        kind: "ref",
        list: "molecules",
        width: 26,
        requiredForNew: true,
        help: "Required to create a brand, same as the Brands admin screen: it is what links the brand to a therapy area. On a brand that already exists, blank means \"leave the current molecule alone\", so an untouched download re-uploads unchanged.",
        example: "examplumab",
      },
      {
        key: "registered_countries",
        header: "Registered Countries",
        kind: "reflist",
        list: "countries",
        width: 30,
        help: "Comma-separated ISO country codes from your Countries in Scope registry, e.g. \"IN, GB, AE\". Unknown codes are rejected. No dropdown — a cell holds several values; the valid codes are on the Reference Lists sheet.",
        example: "IN, GB",
      },
      {
        key: "launch_year",
        header: "Launch Year",
        kind: "int",
        width: 14,
        help: "Four-digit year, e.g. 2024. Optional.",
        example: 2024,
      },
      {
        key: "status",
        header: "Status",
        kind: "enum",
        enumValues: STATUS,
        defaultValue: "active",
        width: 12,
        help: "active or inactive. Blank means active.",
        example: "active",
      },
    ],
  },
  {
    key: "products",
    sheetName: "Products",
    label: "Products",
    table: "products",
    description:
      "One row per product code, with the columns of the Salesforce product sheet. A row is matched on Parent Brand + " +
      "Product Code: the same brand and code updates that product, a code under another brand is a different product. " +
      "Rows with the same brand and name must share one therapy area and molecule. Brands, molecules and therapy areas " +
      "are never created from this sheet.",
    identity: "Parent Brand + Product Code",
    columns: [
      {
        key: "name",
        header: "Name",
        kind: "text",
        required: true,
        width: 26,
        help: `The product name, up to ${PRODUCT_NAME_MAX} characters. It repeats on every row (code) of the product, e.g. ACAROID DF.`,
        example: "ACAROID DF",
      },
      {
        key: "code",
        header: "Product Code",
        kind: "text",
        required: true,
        width: 16,
        help: "Identifies the row within its brand: letters, digits and - _ . only, up to 40 characters; stored in upper case.",
        example: "VI00374",
      },
      {
        key: "product_type",
        header: "Product Type",
        kind: "text",
        width: 16,
        help: `Optional, up to ${PRODUCT_TYPE_MAX} characters, e.g. DF 100%.`,
        example: "DF 100%",
      },
      {
        key: "sku_variant",
        header: "SKU",
        kind: "text",
        width: 10,
        help: `Optional SKU variant label, up to ${SKU_VARIANT_MAX} characters (AB, ABB, B, BB). Only a label: it is not a SKU record or a SKU code. Unique within the brand and name.`,
        example: "AB",
      },
      {
        key: "__active",
        header: "Active",
        kind: "bool",
        defaultValue: 1,
        width: 10,
        help: "TRUE/Yes = active, FALSE/No = inactive. Blank means active.",
        example: "Yes",
      },
      {
        key: "__lookup",
        header: "Product (lookup)",
        kind: "ignored",
        width: 16,
        help: "Salesforce's own lookup column. Ignored by the import.",
        example: "",
      },
      {
        key: "brand_id",
        header: "Parent Brand",
        kind: "ref",
        list: "brands",
        required: true,
        brandGroupMatch: true,
        width: 22,
        help: "An existing brand, matched without regard to case. A trailing \" Group\" is tolerated: \"ACAROID Group\" matches brand ACAROID.",
        example: "ACAROID Group",
      },
      {
        key: "molecule_id",
        header: "Parent Molecule",
        kind: "ref",
        list: "molecules",
        requiredForNew: true,
        width: 22,
        help: "An existing molecule (INN name) that belongs to Parent Therapy. Required for a new row; blank on an existing row keeps its molecule.",
        example: "examplumab",
      },
      {
        key: "therapy_area_id",
        header: "Parent Therapy",
        kind: "ref",
        list: "therapy_areas",
        requiredForNew: true,
        width: 22,
        help: "An existing therapy area. Required for a new row; blank on an existing row keeps its therapy area.",
        example: "Immunology",
      },
      {
        key: "start_date",
        header: "Start Date",
        kind: "date",
        width: 12,
        help: "Optional, m/d/yyyy (e.g. 1/15/2024).",
        example: "1/1/2024",
      },
      {
        key: "end_date",
        header: "End Date",
        kind: "date",
        width: 12,
        help: "Optional, m/d/yyyy. Not before the start date.",
        example: "",
      },
      {
        key: "launch_date",
        header: "Launch Date",
        kind: "date",
        width: 12,
        help: "Optional, m/d/yyyy. A launch date before the start date is reported as a warning, not an error.",
        example: "",
      },
      {
        key: "max_sample_qty",
        header: "Max Sample Order Qty",
        kind: "int",
        width: 12,
        help: "Optional whole number, 0 or more.",
        example: "",
      },
      {
        key: "min_sample_qty",
        header: "Min Sample Order Qty",
        kind: "int",
        width: 12,
        help: "Optional whole number, 0 or more, not more than the max.",
        example: "",
      },
      {
        key: "description",
        header: "Description",
        kind: "text",
        width: 30,
        help: `Optional, up to ${PRODUCT_DESCRIPTION_MAX} characters.`,
        example: "",
      },
    ],
  },
  {
    key: "skus",
    sheetName: "SKUs",
    label: "SKUs",
    table: "skus",
    description:
      "Packs of a brand. The SKU code is generated for you from brand, strength, pack size and dosage form — the same rule " +
      "the SKUs admin screen uses. A Custom SKU (code made from a SKU code template and the SKU variant) is created on the " +
      "SKUs screen; here only its label, molecule, therapy area and Active change. A SKU that documents or Approved Email " +
      "templates use keeps its code and what it is made from.",
    identity: "SKU Code (blank = new pack)",
    columns: [
      {
        key: "code",
        header: "SKU Code (auto)",
        kind: "readonly",
        width: 18,
        help: "GENERATED — do not type one. Existing packs are exported with their code so your edits land on the right row; LEAVE BLANK for a new pack. The code is only recomputed when you change Brand, Strength, Pack Size or Dosage Form, so re-uploading an untouched download never rewrites a code.",
        example: "",
      },
      {
        key: "brand_id",
        header: "Brand",
        kind: "ref",
        list: "brands",
        required: true,
        width: 26,
        help: "Pick from the list or type a brand defined on the Brands sheet of this workbook.",
        example: "Examplumab",
      },
      {
        key: "label",
        header: "SKU Label",
        kind: "text",
        required: true,
        width: 32,
        help: "How the pack reads to users, e.g. \"Examplumab 50 mg tablets, 10s\".",
        example: "Examplumab 50 mg tablets",
      },
      {
        key: "strength",
        header: "Strength",
        kind: "text",
        required: true,
        blankForCustomSku: true,
        width: 14,
        help: "Free text, e.g. \"50 mg\" or \"AB\" — letters and numbers become the middle segment of the generated code.",
        example: "AB",
      },
      {
        key: "pack_size",
        header: "Pack Size",
        kind: "text",
        required: true,
        blankForCustomSku: true,
        width: 14,
        help: "Must contain a number, e.g. \"10\" or \"10 tablets\" — the digits are zero-padded to two characters in the generated code.",
        example: "10",
      },
      {
        key: "dosage_form",
        header: "Dosage Form",
        kind: "ref",
        list: "dosage_forms",
        required: true,
        blankForCustomSku: true,
        width: 18,
        help: "Pick a common form or type your own — this is free text, not a registry. Its first letter is the last character of the generated code.",
        example: "Tablet",
      },
      {
        key: "molecule_id",
        header: "Molecule",
        kind: "ref",
        list: "molecules",
        width: 24,
        help: "Optional override. Leave blank and the SKU simply inherits context from its brand.",
        example: "",
      },
      {
        key: "therapy_area_id",
        header: "Therapy Area",
        kind: "ref",
        list: "therapy_areas",
        width: 24,
        help: "Optional override. Leave blank and the SKU simply inherits context from its brand.",
        example: "",
      },
      {
        key: "is_active",
        header: "Active",
        kind: "bool",
        defaultValue: 1,
        width: 10,
        help: "Yes or No. Retired packs should be set to No rather than deleted, so documents that reference them keep resolving. Blank means Yes.",
        example: "Yes",
      },
      {
        key: "sku_variant",
        header: "SKU Variant",
        kind: "text",
        width: 12,
        help: "Optional short label of the pack (AB, ABB, B ...), up to 20 characters. For a Custom SKU it is part of the code and cannot change here.",
        example: "",
      },
    ],
  },
  {
    key: "divisions",
    sheetName: "Divisions",
    label: "Divisions",
    table: "divisions",
    description: "Business divisions and the brands each one owns. Runs last because it references brands.",
    identity: "Division name (its slug)",
    columns: [
      {
        key: "name",
        header: "Division Name",
        kind: "text",
        required: true,
        width: 26,
        help: "Identity of the row — matched on the slug derived from this name, so \"Onco Care\" and \"onco-care\" are the same division. Renaming creates a second division rather than renaming the original.",
        example: "Oncology",
      },
      {
        key: "business_unit_id",
        header: "Organization",
        kind: "ref",
        list: "business_units",
        width: 26,
        help: "Parent organization (business unit). Pick from the list — organizations are NOT created by this workbook, add them under Organizations first. Accepts the name or the slug. Leave blank for no parent.",
        example: "General",
      },
      {
        key: "__brands",
        header: "Brands",
        kind: "reflist",
        list: "brands",
        width: 40,
        help: "Comma-separated brand names this division owns. This REPLACES the division's current brand list on every import, so export first and edit in place. Blank clears all brands. No dropdown — a cell holds several values.",
        example: "Examplumab",
      },
      {
        key: "status",
        header: "Status",
        kind: "enum",
        enumValues: STATUS,
        defaultValue: "active",
        width: 12,
        help: "active or inactive. Blank means active.",
        example: "active",
      },
    ],
  },
];

export function getCatalogSheet(key: string): CatalogSheetSpec | undefined {
  return CATALOG_SHEETS.find((s) => s.key === key);
}

/** Combined workbook slug used on the entity dropdown and the API routes. */
export const CATALOG_COMBINED_SLUG = "product_catalog";
export const CATALOG_COMBINED_LABEL = "Product Catalog (all 6 sheets)";

export function resolveCatalogSelection(slug: string): readonly CatalogSheetKey[] | null {
  if (slug === CATALOG_COMBINED_SLUG) return CATALOG_ORDER;
  const sheet = getCatalogSheet(slug);
  return sheet ? [sheet.key] : null;
}

/** The sheets a tenant works with: the Products sheet only while its product master is on (services/productsFeature.ts). */
export function catalogSheetsFor(keys: readonly CatalogSheetKey[] | null, productsOn: boolean): readonly CatalogSheetKey[] | null {
  if (!keys) return null;
  const kept = keys.filter((k) => productsOn || k !== "products");
  return kept.length > 0 ? kept : null;
}

// ---------------------------------------------------------------------------
// Lookup lists
// ---------------------------------------------------------------------------

interface RefTarget {
  table: string;
  column: string;
  /** Secondary column also accepted as input (business units accept a slug). */
  altColumn?: string;
  /** Store the referenced row's id, or the matched value itself. */
  store: "id" | "value";
  noun: string;
  /** Sheet in this workbook that can create missing rows, if any. */
  definedBy: CatalogSheetKey | null;
}

const REF_TARGETS: Record<Exclude<ListKey, "dosage_forms">, RefTarget> = {
  therapy_areas: { table: "therapy_areas", column: "name", store: "id", noun: "therapy area", definedBy: "therapy_areas" },
  molecules: { table: "molecules", column: "inn_name", store: "id", noun: "molecule", definedBy: "molecules" },
  brands: { table: "brands", column: "name", store: "id", noun: "brand", definedBy: "brands" },
  business_units: { table: "business_units", column: "name", altColumn: "slug", store: "id", noun: "organization", definedBy: null },
  countries: { table: "countries_in_scope", column: "country_code", store: "value", noun: "country code", definedBy: null },
};

const LIST_TITLES: Record<ListKey, string> = {
  therapy_areas: "Therapy Areas",
  molecules: "Molecules (INN)",
  brands: "Brands",
  business_units: "Organizations",
  countries: "Country Codes",
  dosage_forms: "Dosage Forms",
};

async function loadList(db: Db, tenantId: number, list: ListKey): Promise<string[]> {
  if (list === "dosage_forms") {
    const used = (await db.all(
      `SELECT DISTINCT dosage_form AS v FROM skus
        WHERE tenant_id = ? AND dosage_form IS NOT NULL AND dosage_form <> ''`,
      [tenantId],
    )) as { v: string }[];
    const merged = new Set<string>(DOSAGE_FORMS);
    for (const r of used) merged.add(String(r.v));
    return [...merged].sort((a, b) => a.localeCompare(b));
  }
  const target = REF_TARGETS[list];
  const rows = (await db.all(
    `SELECT ${target.column} AS v FROM ${target.table}
      WHERE tenant_id = ? AND ${target.column} IS NOT NULL AND ${target.column} <> ''
      ORDER BY ${target.column}`,
    [tenantId],
  )) as { v: string }[];
  return rows.map((r) => String(r.v));
}

async function loadListsFor(
  db: Db,
  tenantId: number,
  sheets: readonly CatalogSheetSpec[],
): Promise<Map<ListKey, string[]>> {
  const needed = new Set<ListKey>();
  for (const s of sheets) for (const c of s.columns) if (c.list) needed.add(c.list);
  const out = new Map<ListKey, string[]>();
  for (const list of needed) out.set(list, await loadList(db, tenantId, list));
  return out;
}

// ---------------------------------------------------------------------------
// Existing rows (so a download is an editable snapshot, not a blank form)
// ---------------------------------------------------------------------------

function parseJsonArray(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== "string" || raw.trim() === "") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

type SheetRow = Record<string, string | number>;

async function nameById(
  db: Db,
  tenantId: number,
  target: RefTarget,
): Promise<Map<number, string>> {
  const rows = (await db.all(
    `SELECT id, ${target.column} AS v FROM ${target.table} WHERE tenant_id = ?`,
    [tenantId],
  )) as { id: number; v: string | null }[];
  return new Map(rows.filter((r) => r.v != null).map((r) => [Number(r.id), String(r.v)]));
}

async function exportSheetRows(
  db: Db,
  tenantId: number,
  spec: CatalogSheetSpec,
): Promise<SheetRow[]> {
  const raw = (await db.all(
    `SELECT * FROM ${spec.table} WHERE tenant_id = ? ORDER BY id`,
    [tenantId],
  )) as Record<string, unknown>[];

  const refNames = new Map<ListKey, Map<number, string>>();
  for (const c of spec.columns) {
    if (!c.list || c.list === "dosage_forms" || refNames.has(c.list)) continue;
    const target = REF_TARGETS[c.list];
    if (target.store === "id") refNames.set(c.list, await nameById(db, tenantId, target));
  }

  // Parents must be listed before the children that reference them, otherwise a
  // re-import of an untouched export fails its own in-file reference check.
  const ordered = orderSelfReferencesFirst(raw, spec);

  const divisionBrands =
    spec.key === "divisions" ? await loadDivisionBrands(db, tenantId) : null;
  const moleculeTherapyAreas =
    spec.key === "brands" ? await loadMoleculeTherapyAreas(db, tenantId) : null;

  return ordered.map((r) => {
    const out: SheetRow = {};
    for (const c of spec.columns) {
      out[c.key] = renderCell(c, r, refNames, divisionBrands, moleculeTherapyAreas);
    }
    return out;
  });
}

async function loadMoleculeTherapyAreas(
  db: Db,
  tenantId: number,
): Promise<Map<number, string>> {
  const rows = (await db.all(
    `SELECT m.id AS id, t.name AS name
       FROM molecules m
       JOIN therapy_areas t ON t.id = m.therapy_area_id
      WHERE m.tenant_id = ? AND t.tenant_id = ?`,
    [tenantId, tenantId],
  )) as { id: number; name: string }[];
  return new Map(rows.map((r) => [Number(r.id), String(r.name)]));
}

function renderCell(
  c: CatalogColumn,
  r: Record<string, unknown>,
  refNames: Map<ListKey, Map<number, string>>,
  divisionBrands: Map<number, string[]> | null,
  moleculeTherapyAreas: Map<number, string> | null,
): string | number {
  if (c.key === "__therapy_area") {
    return r.molecule_id == null ? "" : (moleculeTherapyAreas?.get(Number(r.molecule_id)) ?? "");
  }
  if (c.key === "__brands") return (divisionBrands?.get(Number(r.id)) ?? []).join(", ");
  if (c.key === "__active") return r.status === "inactive" ? "No" : "Yes";
  if (c.kind === "ignored") return "";
  if (c.kind === "date") return toSheetDate(typeof r[c.key] === "string" ? (r[c.key] as string) : null);

  const raw = r[c.key];
  switch (c.kind) {
    case "bool":
      return Number(raw) === 1 ? "Yes" : "No";
    case "csv":
      return parseJsonArray(raw).map(String).filter(Boolean).join(", ");
    case "reflist": {
      if (c.list && REF_TARGETS[c.list as Exclude<ListKey, "dosage_forms">]?.store === "value") {
        return parseJsonArray(raw).map(String).filter(Boolean).join(", ");
      }
      const names = refNames.get(c.list!) ?? new Map<number, string>();
      return parseJsonArray(raw)
        .map((v) => names.get(Number(v)))
        .filter((v): v is string => !!v)
        .join(", ");
    }
    case "ref": {
      if (c.list === "dosage_forms") return raw == null ? "" : String(raw);
      const names = refNames.get(c.list!) ?? new Map<number, string>();
      return raw == null ? "" : (names.get(Number(raw)) ?? "");
    }
    default:
      if (raw == null) return "";
      return typeof raw === "number" ? raw : String(raw);
  }
}

function orderSelfReferencesFirst(
  rows: Record<string, unknown>[],
  spec: CatalogSheetSpec,
): Record<string, unknown>[] {
  const selfCols = spec.columns
    .filter((c) => c.list && REF_TARGETS[c.list as Exclude<ListKey, "dosage_forms">]?.table === spec.table)
    .map((c) => ({ key: c.key, many: c.kind === "reflist" }));
  if (selfCols.length === 0) return rows;

  const ids = new Set(rows.map((r) => Number(r.id)));
  const done = new Set<number>();
  const out: Record<string, unknown>[] = [];
  let pending = [...rows];
  while (pending.length > 0) {
    const ready = pending.filter((r) =>
      selfCols.every(({ key, many }) => {
        const parents = many
          ? parseJsonArray(r[key]).map(Number)
          : r[key] == null ? [] : [Number(r[key])];
        return parents
          .filter((p) => p !== Number(r.id))
          .every((p) => !ids.has(p) || done.has(p));
      }),
    );
    if (ready.length === 0) {
      out.push(...pending); // cycle — emit as-is rather than hang
      break;
    }
    for (const r of ready) {
      done.add(Number(r.id));
      out.push(r);
    }
    pending = pending.filter((r) => !done.has(Number(r.id)));
  }
  return out;
}

async function loadDivisionBrands(db: Db, tenantId: number): Promise<Map<number, string[]>> {
  const rows = (await db.all(
    `SELECT db.division_id AS division_id, b.name AS name
       FROM division_brands db
       JOIN brands b ON b.id = db.brand_id
      WHERE db.tenant_id = ?
      ORDER BY b.name`,
    [tenantId],
  )) as { division_id: number; name: string }[];
  const map = new Map<number, string[]>();
  for (const r of rows) {
    const list = map.get(Number(r.division_id)) ?? [];
    list.push(String(r.name));
    map.set(Number(r.division_id), list);
  }
  return map;
}

// ---------------------------------------------------------------------------
// Workbook writer
// ---------------------------------------------------------------------------

export async function buildCatalogWorkbook(
  db: Db,
  tenantId: number,
  sheetKeys: readonly CatalogSheetKey[],
  opts?: { includeData?: boolean },
): Promise<Buffer> {
  const includeData = opts?.includeData === true;
  const specs = CATALOG_SHEETS.filter((s) => sheetKeys.includes(s.key));
  const lists = await loadListsFor(db, tenantId, specs);

  const styledLists: StyledList[] = [...lists.entries()].map(([key, values]) => ({
    key,
    title: LIST_TITLES[key],
    values,
  }));

  const sheets: StyledSheet[] = [];
  for (const spec of specs) {
    sheets.push({
      sheetName: spec.sheetName,
      description: spec.description,
      identity: spec.identity,
      columns: spec.columns.map(toStyledColumn),
      rows: includeData ? await exportSheetRows(db, tenantId, spec) : [],
      // A tenant with no products yet: an example row in a data export would be imported as a real row on re-upload.
      noExample: includeData && spec.key === "products",
    });
  }

  return buildStyledWorkbook(sheets, styledLists, {
    intro: includeData
      ? [
          "This file contains this tenant's current rows. Use the filter arrow on a column header (Therapy Area, Brand, Status, …) to keep only the rows you want.",
          "Sheets are processed in the order below, inside a single transaction. If any row fails, nothing is written at all.",
          "Validate first: it runs the real import and rolls it back, so what it reports is exactly what would happen.",
          "A row whose identity already exists is UPDATED in place; a new identity is INSERTED. Nothing is ever deleted.",
          "Because sheets run in order, a name typed on a later sheet can refer to a row created on an earlier one.",
        ]
      : [
          "This is a blank template. Each data sheet shows one example row — replace it. Dropdowns and Reference Lists are filled from this tenant.",
          "Sheets are processed in the order below, inside a single transaction. If any row fails, nothing is written at all.",
          "Validate first: it runs the real import and rolls it back, so what it reports is exactly what would happen.",
          "A row whose identity already exists is UPDATED in place; a new identity is INSERTED. Nothing is ever deleted.",
          "Because sheets run in order, a name typed on a later sheet can refer to a row created on an earlier one.",
        ],
    footer: [
      "Organizations (business units) are referenced but never created here — add them under Organizations first.",
      "Countries must already exist in Countries in Scope; the Brands sheet only links to them.",
      "Renaming is not supported: identity columns match rows, so a changed name creates a second row. Rename in the admin screens.",
      "Deleting is not supported: set Status to inactive (or Active to No) instead, which keeps document history resolvable.",
    ],
  });
}

function toStyledColumn(c: CatalogColumn): StyledColumn {
  let dropdown: StyledColumn["dropdown"];
  if (c.kind === "enum" && c.enumValues) {
    dropdown = { type: "enum", values: c.enumValues };
  } else if (c.kind === "bool") {
    dropdown = { type: "bool" };
  } else if (c.kind === "ref" && c.list) {
    dropdown = { type: "list", listKey: c.list };
  }
  return {
    key: c.key,
    header: c.header,
    required: Boolean(c.required),
    help: c.help,
    example: c.example,
    width: c.width,
    dropdown,
  };
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

interface ParsedSheet {
  spec: CatalogSheetSpec;
  present: boolean;
  /** Sheet-level failure (e.g. a missing required column) — blocks the import. */
  fatal: string | null;
  rows: { rowNumber: number; cells: Map<string, string> }[];
}

function parseUpload(
  buffer: Buffer,
  specs: readonly CatalogSheetSpec[],
): ParsedSheet[] {
  const wb = XLSX.read(buffer, { type: "buffer" });
  if (wb.SheetNames.length === 0) throw new Error("The uploaded file contains no sheets.");

  const byName = new Map(wb.SheetNames.map((n) => [n.trim().toLowerCase(), n]));
  const firstData = wb.SheetNames.find((n) => !isReservedSheet(n));

  return specs.map((spec) => {
    // A single-sheet upload is allowed to use any tab name — a CSV round-trip
    // or a renamed tab shouldn't be rejected when there's no ambiguity.
    const name =
      byName.get(spec.sheetName.toLowerCase()) ??
      byName.get(spec.key.toLowerCase()) ??
      (specs.length === 1 ? firstData : undefined);
    if (!name) return { spec, present: false, fatal: null, rows: [] };
    return parseSheet(spec, wb.Sheets[name]);
  });
}

function parseSheet(spec: CatalogSheetSpec, sheet: XLSX.WorkSheet): ParsedSheet {
  const aoa = (
    // dateNF: a real date cell reads as m/d/yyyy (the Products sheet's date format) instead of Excel's 2-digit year.
    XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: "", dateNF: "m/d/yyyy" }) as unknown[][]
  ).map((row) => (row ?? []).map((c) => (typeof c === "string" ? restoreCsvFormulaPrefix(c) : c)));
  // ^ undo the `'` our own CSV export adds to formula-like text (lib/csvSafe.ts).
  if (aoa.length === 0) return { spec, present: true, fatal: null, rows: [] };

  // A header may carry a trailing "*" (the Salesforce sheet marks required columns that way).
  const headers = (aoa[0] ?? []).map((h) => String(h ?? "").trim().replace(/\s*\*$/, "").toLowerCase());
  const indexByKey = new Map<string, number>();
  spec.columns.forEach((c) => {
    const i = headers.findIndex((h) => h === c.header.toLowerCase() || h === c.key.toLowerCase());
    if (i >= 0) indexByKey.set(c.key, i);
  });

  const missing = spec.columns.filter((c) => c.required && !indexByKey.has(c.key));
  if (missing.length > 0) {
    return {
      spec,
      present: true,
      fatal:
        `Sheet "${spec.sheetName}" is missing required column(s): ` +
        `${missing.map((c) => c.header).join(", ")}. Download the template to get the expected headers.`,
      rows: [],
    };
  }

  const rows: ParsedSheet["rows"] = [];
  for (let r = 1; r < aoa.length; r++) {
    const cells = aoa[r] ?? [];
    if (cells.every((c) => c == null || String(c).trim() === "")) continue;
    const map = new Map<string, string>();
    for (const [key, i] of indexByKey) map.set(key, String(cells[i] ?? "").trim());
    rows.push({ rowNumber: r + 1, cells: map });
  }
  return { spec, present: true, fatal: null, rows };
}

// ---------------------------------------------------------------------------
// Report shapes
// ---------------------------------------------------------------------------

export interface CatalogRowReport {
  rowNumber: number;
  action: "insert" | "update" | "error";
  key: string;
  errors: string[];
  /** Worth a look, but not blocking (e.g. a product launched before its start date). */
  warnings: string[];
}

export interface CatalogSheetReport {
  sheet: CatalogSheetKey;
  label: string;
  present: boolean;
  totalRows: number;
  inserts: number;
  updates: number;
  errorRows: number;
  warningRows: number;
  fatal: string | null;
  rows: CatalogRowReport[];
}

export interface CatalogReport {
  entity: string;
  totalRows: number;
  inserts: number;
  updates: number;
  errorRows: number;
  warningRows: number;
  sheets: CatalogSheetReport[];
  /** Flattened view for the shared row table in the UI. */
  rows: (CatalogRowReport & { sheet: string })[];
}

export interface CatalogImportResult {
  entity: string;
  inserted: number;
  updated: number;
  total: number;
  sheets: { sheet: CatalogSheetKey; label: string; inserted: number; updated: number }[];
}

class RollbackAfterDryRun extends Error {
  constructor(public readonly report: CatalogReport) {
    super("dry_run");
  }
}

export class CatalogBlockingErrors extends Error {
  constructor(public readonly report: CatalogReport) {
    super("blocking_errors");
  }
}

/** Lets tests reuse an already-open transaction instead of the process pool. */
export type CatalogTxRunner = <T>(fn: (tx: Db) => Promise<T>) => Promise<T>;

// ---------------------------------------------------------------------------
// Cell coercion + reference resolution
// ---------------------------------------------------------------------------

const TRUEISH = new Set(["yes", "y", "true", "1", "active"]);
const FALSEISH = new Set(["no", "n", "false", "0", "inactive"]);

function splitList(raw: string): string[] {
  return raw
    .split(/[,;]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function slugify(name: string): string {
  return name.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** Same rule as the SKUs admin screen — keep the two in step. */
function generateSkuCode(
  brandName: string,
  strength: string,
  packSize: string,
  dosageForm: string,
): string | null {
  const brand = brandName.replace(/[^a-zA-Z0-9]/g, "").slice(0, 3).toUpperCase();
  const strengthPart = strength.match(/\d+(?:\.\d+)?/)?.[0]
    ?? strength.replace(/[^a-zA-Z0-9]/g, "").slice(0, 12).toUpperCase();
  const pack = packSize.match(/\d+/)?.[0] ?? "";
  const dosageInitial = dosageForm.trim().charAt(0).toUpperCase();
  if (!brand || !strengthPart || !pack || !dosageInitial) return null;
  return `${brand}-${strengthPart}-${pack.padStart(2, "0")}${dosageInitial}`;
}

interface RowContext {
  tx: Db;
  tenantId: number;
  errors: string[];
  /** Not blocking; shown next to the row. */
  warnings: string[];
  /** Products: the brand + name group the row belongs to, checked once the whole sheet has run. */
  groupKey?: { brandId: number; name: string };
  /**
   * SKUs: "<column> is required" messages held back until the row is known not to name a Custom SKU (upsertSku decides).
   */
  deferredRequired?: string[];
  /** Sheets present in this upload, so hints can name one the user actually has. */
  available: Set<CatalogSheetKey>;
}

async function lookupRef(
  ctx: RowContext,
  list: Exclude<ListKey, "dosage_forms">,
  value: string,
): Promise<{ id: number; value: string } | null> {
  const target = REF_TARGETS[list];
  const cols = target.altColumn ? [target.column, target.altColumn] : [target.column];
  for (const col of cols) {
    const hit = (await ctx.tx.get(
      `SELECT id, ${target.column} AS v FROM ${target.table}
        WHERE tenant_id = ? AND LOWER(${col}) = LOWER(?) LIMIT 1`,
      [ctx.tenantId, value],
    )) as { id: number; v: string } | undefined;
    if (hit) return { id: Number(hit.id), value: String(hit.v) };
  }
  return null;
}

function unknownRefMessage(ctx: RowContext, c: CatalogColumn, value: string): string {
  const target = REF_TARGETS[c.list as Exclude<ListKey, "dosage_forms">];
  const defining = target.definedBy ? CATALOG_SHEETS.find((s) => s.key === target.definedBy) : null;
  let hint: string;
  if (!defining) {
    hint = ` It must already exist — this workbook does not create ${target.noun}s.`;
  } else if (ctx.available.has(defining.key)) {
    hint = ` Add it on the "${defining.sheetName}" sheet of this file, then re-upload.`;
  } else {
    hint =
      ` Create it first, or use the "${CATALOG_COMBINED_LABEL}" download, ` +
      `which can define the ${target.noun} and use it in the same file.`;
  }
  return `"${c.header}": no ${target.noun} named "${value}" exists.${hint}`;
}

/**
 * Coerce one row's cells into DB values. Reference columns are resolved
 * against the live transaction, so rows inserted by earlier rows or earlier
 * sheets are already visible.
 *
 * A column the uploaded sheet does not have at all is left out of the result
 * entirely, so a trimmed-down file only touches the columns it carries.
 */
async function coerceRow(
  ctx: RowContext,
  spec: CatalogSheetSpec,
  cells: Map<string, string>,
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const c of spec.columns) {
    if (!cells.has(c.key) || c.kind === "ignored") continue;
    const raw = (cells.get(c.key) ?? "").trim();
    if (c.kind === "readonly") {
      out[c.key] = raw;
      continue;
    }
    if (raw === "") {
      if (c.required && c.blankForCustomSku) (ctx.deferredRequired ??= []).push(`"${c.header}" is required.`);
      else if (c.required) ctx.errors.push(`"${c.header}" is required.`);
      out[c.key] =
        c.kind === "reflist" || c.kind === "csv" ? [] : (c.defaultValue ?? null);
      continue;
    }
    out[c.key] = await coerceValue(ctx, c, raw);
  }
  return out;
}

/**
 * Build a DB payload from the coerced row, skipping any column the sheet did
 * not carry so it keeps its current value (or its default on insert).
 */
type PayloadMap = ReadonlyArray<readonly [column: string, key: string, transform?: (raw: unknown) => unknown]>;

function payload(
  values: Record<string, unknown>,
  mapping: PayloadMap,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [column, key, transform] of mapping) {
    if (!(key in values)) continue;
    out[column] = transform ? transform(values[key]) : values[key];
  }
  return out;
}

const asJsonArray = (raw: unknown): string => JSON.stringify(Array.isArray(raw) ? raw : []);

async function coerceValue(
  ctx: RowContext,
  c: CatalogColumn,
  raw: string,
): Promise<unknown> {
  switch (c.kind) {
    case "int": {
      const n = Number(raw);
      if (!Number.isInteger(n)) {
        ctx.errors.push(`"${c.header}": "${raw}" is not a whole number.`);
        return null;
      }
      return n;
    }
    case "bool": {
      const v = raw.toLowerCase();
      if (TRUEISH.has(v)) return 1;
      if (FALSEISH.has(v)) return 0;
      ctx.errors.push(`"${c.header}": "${raw}" is not Yes or No.`);
      return null;
    }
    case "enum": {
      const match = c.enumValues?.find((v) => v.toLowerCase() === raw.toLowerCase());
      if (!match) {
        ctx.errors.push(
          `"${c.header}": "${raw}" is not allowed (expected: ${c.enumValues?.join(", ")}).`,
        );
        return null;
      }
      return match;
    }
    case "csv":
      return splitList(raw);
    case "date": {
      const iso = parseSheetDate(raw);
      if (!iso) {
        ctx.errors.push(`"${c.header}": "${raw}" is not a valid date (m/d/yyyy).`);
        return null;
      }
      return iso;
    }
    case "ref": {
      if (c.list === "dosage_forms") return raw;
      const list = c.list as Exclude<ListKey, "dosage_forms">;
      let hit = await lookupRef(ctx, list, raw);
      if (!hit && c.brandGroupMatch) {
        // "ACAROID Group" is brand ACAROID.
        const bare = /^(.*\S)\s+group$/i.exec(raw)?.[1];
        if (bare) hit = await lookupRef(ctx, list, bare);
      }
      if (!hit) {
        ctx.errors.push(unknownRefMessage(ctx, c, raw));
        return null;
      }
      return REF_TARGETS[list].store === "id" ? hit.id : hit.value;
    }
    case "reflist": {
      const list = c.list as Exclude<ListKey, "dosage_forms">;
      const resolved: (number | string)[] = [];
      const seen = new Set<string>();
      for (const name of splitList(raw)) {
        const dedupe = name.toLowerCase();
        if (seen.has(dedupe)) continue;
        seen.add(dedupe);
        const hit = await lookupRef(ctx, list, name);
        if (!hit) {
          ctx.errors.push(unknownRefMessage(ctx, c, name));
          continue;
        }
        resolved.push(REF_TARGETS[list].store === "id" ? hit.id : hit.value);
      }
      return resolved;
    }
    default:
      return raw;
  }
}

// ---------------------------------------------------------------------------
// Per-sheet upsert
// ---------------------------------------------------------------------------

interface UpsertOutcome {
  action: "insert" | "update";
  key: string;
}

async function findByColumn(
  ctx: RowContext,
  table: string,
  column: string,
  value: string,
): Promise<number | null> {
  const hit = (await ctx.tx.get(
    `SELECT id FROM ${table} WHERE tenant_id = ? AND LOWER(${column}) = LOWER(?) LIMIT 1`,
    [ctx.tenantId, value],
  )) as { id: number } | undefined;
  return hit ? Number(hit.id) : null;
}

async function upsert(
  ctx: RowContext,
  table: string,
  existingId: number | null,
  values: Record<string, unknown>,
): Promise<number> {
  const cols = Object.keys(values);
  if (existingId != null) {
    await ctx.tx.run(
      `UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE tenant_id = ? AND id = ?`,
      [...cols.map((c) => values[c]), ctx.tenantId, existingId],
    );
    return existingId;
  }
  const res = await ctx.tx.run(
    `INSERT INTO ${table} (${[...cols, "tenant_id"].join(", ")})
     VALUES (${[...cols, "tenant_id"].map(() => "?").join(", ")})`,
    [...cols.map((c) => values[c]), ctx.tenantId],
  );
  return Number(res.lastInsertRowid);
}

async function upsertTherapyArea(
  ctx: RowContext,
  v: Record<string, unknown>,
): Promise<UpsertOutcome> {
  const name = String(v.name);
  const existingId = await findByColumn(ctx, "therapy_areas", "name", name);
  if (v.parent_id != null && existingId != null && Number(v.parent_id) === existingId) {
    ctx.errors.push(`"Parent Therapy Area": "${name}" cannot be its own parent.`);
  }
  if (ctx.errors.length === 0) {
    await upsert(ctx, "therapy_areas", existingId, {
      ...payload(v, [["parent_id", "parent_id"], ["status", "status"]]),
      name,
    });
  }
  return { action: existingId != null ? "update" : "insert", key: name };
}

async function upsertMolecule(
  ctx: RowContext,
  v: Record<string, unknown>,
): Promise<UpsertOutcome> {
  const inn = String(v.inn_name);
  const existingId = await findByColumn(ctx, "molecules", "inn_name", inn);
  const parents = (v.parent_molecule_ids as number[]) ?? [];
  if (existingId != null && parents.includes(existingId)) {
    ctx.errors.push(`"Parent Molecules": "${inn}" cannot be its own parent.`);
  }
  if (ctx.errors.length === 0) {
    await upsert(ctx, "molecules", existingId, {
      ...payload(v, [
        ["therapy_area_id", "therapy_area_id"],
        ["atc_code", "atc_code"],
        ["therapeutic_class", "therapeutic_class"],
        ["route_of_administration", "route_of_administration"],
        ["strengths", "strengths", asJsonArray],
        ["is_combination", "is_combination"],
        ["parent_molecule_ids", "parent_molecule_ids", asJsonArray],
        ["status", "status"],
      ]),
      inn_name: inn,
    });
  }
  return { action: existingId != null ? "update" : "insert", key: inn };
}

async function upsertBrand(
  ctx: RowContext,
  v: Record<string, unknown>,
): Promise<UpsertOutcome> {
  const name = String(v.name);
  const existing = (await ctx.tx.get(
    "SELECT id, molecule_id FROM brands WHERE tenant_id = ? AND LOWER(name) = LOWER(?) LIMIT 1",
    [ctx.tenantId, name],
  )) as { id: number; molecule_id: number | null } | undefined;
  const existingId = existing ? Number(existing.id) : null;

  // Required for a new brand (as on the Brands admin screen). A blank cell on an existing brand keeps what it has.
  const suppliedMolecule = (v.molecule_id as number | null) ?? null;
  if (existingId == null && suppliedMolecule == null) {
    ctx.errors.push(
      '"Molecule" is required to create a brand: it is what links the brand to a therapy area. ' +
      "Pick one from the list, or add it on the Molecules sheet first.",
    );
  }

  // The brand's therapy area lives on its molecule: when the sheet states one, treat a mismatch as a mis-picked molecule
  // rather than silently ignoring it.
  const effectiveMolecule = suppliedMolecule ?? existing?.molecule_id ?? null;
  if (v.__therapy_area != null && effectiveMolecule != null) {
    await checkBrandTherapyArea(ctx, effectiveMolecule, Number(v.__therapy_area));
  }

  if (ctx.errors.length === 0) {
    await upsert(ctx, "brands", existingId, {
      ...payload(v, [
        ["status", "status"],
        ["launch_year", "launch_year"],
        [
          "registered_countries",
          "registered_countries",
          (raw) => asJsonArray((Array.isArray(raw) ? raw : []).map((x) => String(x).toUpperCase())),
        ],
      ]),
      // Not via `payload`: a blank cell on an existing brand keeps whatever
      // molecule it has, including none, so legacy rows still round-trip.
      ...(suppliedMolecule != null ? { molecule_id: suppliedMolecule } : {}),
      name,
    });
  }
  return { action: existingId != null ? "update" : "insert", key: name };
}

async function checkBrandTherapyArea(
  ctx: RowContext,
  moleculeId: number,
  statedAreaId: number,
): Promise<void> {
  const molecule = (await ctx.tx.get(
    `SELECT m.inn_name AS inn, m.therapy_area_id AS ta,
            (SELECT name FROM therapy_areas t WHERE t.id = m.therapy_area_id) AS ta_name
       FROM molecules m WHERE m.tenant_id = ? AND m.id = ?`,
    [ctx.tenantId, moleculeId],
  )) as { inn: string; ta: number | null; ta_name: string | null } | undefined;
  if (!molecule || Number(molecule.ta ?? -1) === statedAreaId) return;

  const stated = (await ctx.tx.get(
    "SELECT name FROM therapy_areas WHERE tenant_id = ? AND id = ?",
    [ctx.tenantId, statedAreaId],
  )) as { name: string } | undefined;
  const belongsTo = molecule.ta_name ? `"${molecule.ta_name}"` : "no therapy area";
  ctx.errors.push(
    `"Therapy Area": molecule "${molecule.inn}" belongs to ${belongsTo}, not "${stated?.name ?? ""}". ` +
    "Fix the molecule's therapy area on the Molecules sheet, or clear this cell.",
  );
}

// ---------------------------------------------------------------------------
// Products (services/products.ts holds the same rules for the admin screen)
//
// A row is matched on Parent Brand + Product Code: the same brand and code updates that row, a code under another brand
// is a different product. Brands, molecules and therapy areas must already exist (or be defined on an earlier sheet of
// the same file): nothing is created silently. "Every row of a brand and name has one therapy area and molecule" is
// checked once the whole sheet has run (checkProductGroups), so a file that moves all rows of a product to another
// molecule at once is accepted.
// ---------------------------------------------------------------------------

interface ExistingProductRow {
  id: number;
  therapy_area_id: number;
  molecule_id: number;
  start_date: string | null;
  end_date: string | null;
  launch_date: string | null;
  max_sample_qty: number | null;
  min_sample_qty: number | null;
}

async function upsertProduct(
  ctx: RowContext,
  v: Record<string, unknown>,
): Promise<UpsertOutcome> {
  const brandId = Number(v.brand_id);
  const brand = (await ctx.tx.get(
    "SELECT name FROM brands WHERE tenant_id = ? AND id = ?",
    [ctx.tenantId, brandId],
  )) as { name: string } | undefined;
  const code = normaliseProductCode(v.code);
  const key = `${code} (${brand?.name ?? ""})`;
  const codeProblem = productCodeProblem(code);
  if (codeProblem) ctx.errors.push(`"Product Code": ${codeProblem}`);

  const name = String(v.name ?? "").replace(/\s+/g, " ").trim();
  if (name.length > PRODUCT_NAME_MAX) ctx.errors.push(`"Name": at most ${PRODUCT_NAME_MAX} characters.`);

  const existing = codeProblem
    ? undefined
    : ((await ctx.tx.get(
        `SELECT id, therapy_area_id, molecule_id, start_date, end_date, launch_date, max_sample_qty, min_sample_qty
           FROM products WHERE tenant_id = ? AND brand_id = ? AND code = ?`,
        [ctx.tenantId, brandId, code],
      )) as ExistingProductRow | undefined);

  // Blank on an existing row keeps what it has; a new row needs both.
  const therapyAreaId = (v.therapy_area_id as number | null | undefined) ?? existing?.therapy_area_id ?? null;
  const moleculeId = (v.molecule_id as number | null | undefined) ?? existing?.molecule_id ?? null;
  if (therapyAreaId == null) ctx.errors.push('"Parent Therapy" is required to create a product.');
  if (moleculeId == null) ctx.errors.push('"Parent Molecule" is required to create a product.');
  if (therapyAreaId != null && moleculeId != null) {
    const molecule = (await ctx.tx.get(
      `SELECT m.inn_name AS inn, m.therapy_area_id AS ta,
              (SELECT name FROM therapy_areas t WHERE t.id = m.therapy_area_id) AS ta_name
         FROM molecules m WHERE m.tenant_id = ? AND m.id = ?`,
      [ctx.tenantId, moleculeId],
    )) as { inn: string; ta: number | null; ta_name: string | null } | undefined;
    if (molecule && Number(molecule.ta ?? -1) !== Number(therapyAreaId)) {
      const stated = (await ctx.tx.get(
        "SELECT name FROM therapy_areas WHERE tenant_id = ? AND id = ?",
        [ctx.tenantId, therapyAreaId],
      )) as { name: string } | undefined;
      const belongsTo = molecule.ta_name ? `"${molecule.ta_name}"` : "no therapy area";
      ctx.errors.push(`"Parent Molecule": molecule "${molecule.inn}" belongs to ${belongsTo}, not "${stated?.name ?? ""}".`);
    }
  }

  const textLimit = (k: string, header: string, max: number) => {
    if (typeof v[k] === "string" && (v[k] as string).length > max) ctx.errors.push(`"${header}": at most ${max} characters.`);
  };
  textLimit("product_type", "Product Type", PRODUCT_TYPE_MAX);
  textLimit("sku_variant", "SKU", SKU_VARIANT_MAX);
  textLimit("description", "Description", PRODUCT_DESCRIPTION_MAX);

  const variant = typeof v.sku_variant === "string" ? v.sku_variant.trim() : "";
  if (variant && name) {
    const clash = (await ctx.tx.get(
      `SELECT code FROM products
        WHERE tenant_id = ? AND brand_id = ? AND lower(name) = lower(?) AND lower(sku_variant) = lower(?)
          AND id <> ? LIMIT 1`,
      [ctx.tenantId, brandId, name, variant, existing?.id ?? 0],
    )) as { code: string } | undefined;
    if (clash) ctx.errors.push(`"SKU": product "${name}" already has the variant ${variant} (code ${clash.code}).`);
  }

  for (const [k, header] of [["max_sample_qty", "Max Sample Order Qty"], ["min_sample_qty", "Min Sample Order Qty"]] as const) {
    if (typeof v[k] === "number" && (v[k] as number) < 0) ctx.errors.push(`"${header}": must be 0 or more.`);
  }
  // A column the file does not carry keeps the stored value, so the cross-field checks use that.
  const pick = <T,>(k: string, stored: T | null | undefined): T | null => (k in v ? (v[k] as T | null) : (stored ?? null));
  const maxQty = pick<number>("max_sample_qty", existing?.max_sample_qty);
  const minQty = pick<number>("min_sample_qty", existing?.min_sample_qty);
  if (maxQty != null && minQty != null && minQty > maxQty) ctx.errors.push('"Min Sample Order Qty": cannot be more than the max.');
  const start = pick<string>("start_date", existing?.start_date);
  const end = pick<string>("end_date", existing?.end_date);
  const launch = pick<string>("launch_date", existing?.launch_date);
  if (start && end && end < start) ctx.errors.push('"End Date": cannot be before the start date.');
  if (start && launch && launch < start) {
    ctx.warnings.push(`Launch date ${toSheetDate(launch)} is before the start date ${toSheetDate(start)}.`);
  }

  if (ctx.errors.length === 0) {
    await upsert(ctx, "products", existing ? Number(existing.id) : null, {
      ...payload(v, [
        ["product_type", "product_type"],
        ["sku_variant", "sku_variant", (raw) => (typeof raw === "string" && raw.trim() ? raw.trim() : null)],
        ["description", "description"],
        ["start_date", "start_date"],
        ["end_date", "end_date"],
        ["launch_date", "launch_date"],
        ["max_sample_qty", "max_sample_qty"],
        ["min_sample_qty", "min_sample_qty"],
        ["status", "__active", (raw) => (Number(raw) === 0 ? "inactive" : "active")],
      ]),
      ...(existing
        ? { updated_at: new Date().toISOString().slice(0, 19).replace("T", " ") }
        : { brand_id: brandId }),
      therapy_area_id: therapyAreaId,
      molecule_id: moleculeId,
      name,
      code,
    });
    ctx.groupKey = { brandId, name };
  }
  return { action: existing ? "update" : "insert", key };
}

/**
 * After the Products sheet: every brand + name the sheet touched must have one therapy area and molecule. Returns, per
 * group ("brandId|name"), the message for its rows; groups that are fine are not in the map.
 */
async function checkProductGroups(
  tx: Db,
  tenantId: number,
  groups: Map<string, { brandId: number; name: string }>,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const [gk, g] of groups) {
    const combos = (await tx.all(
      `SELECT p.therapy_area_id, p.molecule_id,
              (SELECT name FROM therapy_areas t WHERE t.id = p.therapy_area_id) AS ta_name,
              (SELECT inn_name FROM molecules m WHERE m.id = p.molecule_id) AS mol_name,
              COUNT(*) AS n
         FROM products p
        WHERE p.tenant_id = ? AND p.brand_id = ? AND lower(p.name) = lower(?)
        GROUP BY p.therapy_area_id, p.molecule_id
        ORDER BY COUNT(*) DESC`,
      [tenantId, g.brandId, g.name],
    )) as { ta_name: string | null; mol_name: string | null; n: number }[];
    if (combos.length > 1) {
      const described = combos
        .map((c) => `${c.ta_name ?? "?"} / ${c.mol_name ?? "?"} (${Number(c.n)} row${Number(c.n) === 1 ? "" : "s"})`)
        .join(", ");
      out.set(
        gk,
        `Every row of product "${g.name}" must have the same therapy area and molecule; after this file its rows ` +
        `would have ${described}.`,
      );
    }
  }
  return out;
}

interface SkuIdentity {
  id: number;
  code: string;
  code_mode: string;
  strength: string | null;
  pack_size: string | null;
  dosage_form: string | null;
}

function skuIdentityChanged(existing: SkuIdentity, v: Record<string, unknown>): boolean {
  const same = (stored: string | null, incoming: unknown) =>
    // An absent column cannot have changed anything.
    incoming === undefined || String(stored ?? "").trim() === String(incoming ?? "").trim();
  return !(
    same(existing.strength, v.strength) &&
    same(existing.pack_size, v.pack_size) &&
    same(existing.dosage_form, v.dosage_form)
  );
}

async function upsertSku(
  ctx: RowContext,
  v: Record<string, unknown>,
): Promise<UpsertOutcome> {
  const suppliedCode = String(v.code ?? "").trim();
  const brandId = v.brand_id as number | null;

  let existing: SkuIdentity | null = null;
  if (brandId != null && suppliedCode !== "") {
    existing = ((await ctx.tx.get(
      `SELECT id, code, code_mode, strength, pack_size, dosage_form FROM skus
        WHERE tenant_id = ? AND brand_id = ? AND LOWER(code) = LOWER(?) LIMIT 1`,
      [ctx.tenantId, brandId, suppliedCode],
    )) as SkuIdentity | undefined) ?? null;
    if (!existing) {
      ctx.errors.push(
        `"SKU Code (auto)": "${suppliedCode}" does not match any pack of this brand. ` +
        "Leave the cell blank to create a new pack — codes are generated, never typed.",
      );
    }
  }
  const existingId = existing ? Number(existing.id) : null;

  if (existing && existing.code_mode === "custom") {
    // A Custom SKU's code was generated once from a template: this sheet never changes it, and it has
    // no strength, pack size or dosage form. Label, molecule, therapy area and Active are updated.
    const typed = ["strength", "pack_size", "dosage_form"].filter((k) => String(v[k] ?? "").trim() !== "");
    if (typed.length > 0) {
      ctx.errors.push(
        `SKU "${existing.code}" is a custom SKU (its code was made from a SKU code template), so it has no strength, ` +
        "pack size or dosage form: leave those cells blank.",
      );
    } else if (ctx.errors.length === 0) {
      const patch = payload(v, [
        ["label", "label"],
        ["molecule_id", "molecule_id"],
        ["therapy_area_id", "therapy_area_id"],
        ["is_active", "is_active"],
      ]);
      if (Object.keys(patch).length > 0) await upsert(ctx, "skus", existingId, patch);
    }
    return { action: "update", key: String(existing.code) };
  }
  if (ctx.deferredRequired?.length) {
    ctx.errors.push(...ctx.deferredRequired);
    return { action: existingId != null ? "update" : "insert", key: existing?.code ?? String(v.label ?? "") };
  }
  // A SKU that documents or Approved Email templates use keeps its code and what the code is made from.
  if (existing && skuIdentityChanged(existing, v)) {
    const usage = await skuUsage(ctx.tx, ctx.tenantId, existingId!);
    if (usage.total > 0) {
      ctx.errors.push(
        `SKU "${existing.code}" is used by ${describeSkuUsage(usage)}, so its code and its strength, pack size and ` +
        "dosage form cannot change. You can still change its label and its Active flag.",
      );
      return { action: "update", key: String(existing.code) };
    }
  }

  let code: string | null = null;
  if (brandId != null) {
    const brand = (await ctx.tx.get(
      "SELECT name FROM brands WHERE tenant_id = ? AND id = ?",
      [ctx.tenantId, brandId],
    )) as { name: string } | undefined;
    // Only regenerate when something the code is derived from actually moved.
    // Otherwise a plain download-and-re-upload would rewrite every historic
    // code that predates the current naming rule.
    code = existing && !skuIdentityChanged(existing, v)
      ? String(existing.code)
      : generateSkuCode(
          brand?.name ?? "",
          String(v.strength ?? ""),
          String(v.pack_size ?? ""),
          String(v.dosage_form ?? ""),
        );
    if (!code) {
      ctx.errors.push(
        "Cannot generate a SKU code: Strength must contain at least one letter or number, " +
        "Pack Size must contain a number, and Dosage Form must not be blank.",
      );
    }
  }

  if (code && brandId != null) {
    // Scoped to the brand, matching UNIQUE (tenant_id, brand_id, code): the
    // three-letter prefix means two similarly named brands legitimately share
    // a code.
    const clash = (await ctx.tx.get(
      `SELECT id FROM skus
        WHERE tenant_id = ? AND brand_id = ? AND LOWER(code) = LOWER(?)
          AND id IS DISTINCT FROM ? LIMIT 1`,
      [ctx.tenantId, brandId, code, existingId],
    )) as { id: number } | undefined;
    if (clash) {
      ctx.errors.push(
        `The generated SKU code "${code}" is already used by another pack of this brand. ` +
        "Strength, pack size and dosage form together must be unique within a brand.",
      );
    } else if (!existing || code !== existing.code) {
      // A Custom SKU's code is unique in the whole tenant, so a code made now must not take one over.
      const custom = (await ctx.tx.get(
        `SELECT id FROM skus WHERE tenant_id = ? AND code_mode = 'custom' AND LOWER(code) = LOWER(?) LIMIT 1`,
        [ctx.tenantId, code],
      )) as { id: number } | undefined;
      if (custom) ctx.errors.push(`The generated SKU code "${code}" is already the code of a custom SKU.`);
    }
  }

  const key = code ?? String(v.label ?? "");
  if (ctx.errors.length === 0 && code) {
    await upsert(ctx, "skus", existingId, {
      ...payload(v, [
        ["label", "label"],
        ["sku_variant", "sku_variant"],
        ["strength", "strength"],
        ["dosage_form", "dosage_form"],
        ["pack_size", "pack_size"],
        ["molecule_id", "molecule_id"],
        ["therapy_area_id", "therapy_area_id"],
        ["is_active", "is_active"],
      ]),
      brand_id: brandId,
      code,
    });
  }
  return { action: existingId != null ? "update" : "insert", key };
}

async function upsertDivision(
  ctx: RowContext,
  v: Record<string, unknown>,
): Promise<UpsertOutcome> {
  const name = String(v.name);
  const slug = slugify(name);
  if (!slug) {
    ctx.errors.push(`"Division Name": "${name}" contains no letters or digits.`);
    return { action: "insert", key: name };
  }
  const existingId = await findByColumn(ctx, "divisions", "slug", slug);

  // divisions has UNIQUE(tenant_id, name) as well as on slug; a differently
  // slugged row holding this exact name would otherwise fail deep in the insert.
  if (existingId == null) {
    const nameClash = await findByColumn(ctx, "divisions", "name", name);
    if (nameClash != null) {
      ctx.errors.push(`"Division Name": another division is already called "${name}".`);
    }
  }

  if (ctx.errors.length > 0) return { action: existingId != null ? "update" : "insert", key: slug };

  const id = await upsert(ctx, "divisions", existingId, {
    ...payload(v, [["status", "status"], ["business_unit_id", "business_unit_id"]]),
    name,
    slug,
  });

  // Only touch the brand links when the file actually carried the column — a
  // sheet without it should not silently unassign every brand.
  if ("__brands" in v) {
    await ctx.tx.run("DELETE FROM division_brands WHERE tenant_id = ? AND division_id = ?", [
      ctx.tenantId,
      id,
    ]);
    for (const brandId of (v.__brands as number[]) ?? []) {
      await ctx.tx.run(
        `INSERT INTO division_brands (tenant_id, division_id, brand_id)
         VALUES (?, ?, ?) ON CONFLICT DO NOTHING`,
        [ctx.tenantId, id, brandId],
      );
    }
  }
  return { action: existingId != null ? "update" : "insert", key: slug };
}

const UPSERTS: Record<
  CatalogSheetKey,
  (ctx: RowContext, v: Record<string, unknown>) => Promise<UpsertOutcome>
> = {
  therapy_areas: upsertTherapyArea,
  molecules: upsertMolecule,
  brands: upsertBrand,
  products: upsertProduct,
  skus: upsertSku,
  divisions: upsertDivision,
};

// ---------------------------------------------------------------------------
// Run (validate = run + rollback, import = run + commit)
// ---------------------------------------------------------------------------

async function runSheets(
  tx: Db,
  tenantId: number,
  slug: string,
  parsed: ParsedSheet[],
): Promise<CatalogReport> {
  const available = new Set(parsed.filter((p) => p.present).map((p) => p.spec.key));
  const sheets: CatalogSheetReport[] = [];

  for (const p of parsed) {
    const report: CatalogSheetReport = {
      sheet: p.spec.key,
      label: p.spec.label,
      present: p.present,
      totalRows: p.rows.length,
      inserts: 0,
      updates: 0,
      errorRows: p.fatal ? 1 : 0,
      warningRows: 0,
      fatal: p.fatal,
      rows: [],
    };
    sheets.push(report);
    if (p.fatal || !p.present) continue;

    const seen = new Map<string, number>();
    // Products: the brand + name groups the sheet touched, and which report rows belong to each.
    const groups = new Map<string, { brandId: number; name: string }>();
    const groupRows = new Map<string, CatalogRowReport[]>();
    for (const row of p.rows) {
      const ctx: RowContext = { tx, tenantId, errors: [], warnings: [], available };
      const values = await coerceRow(ctx, p.spec, row.cells);
      // A row that already failed is not looked up, so its held-back "is required" messages are reported with the rest.
      if (ctx.errors.length > 0 && ctx.deferredRequired) ctx.errors.push(...ctx.deferredRequired);
      let outcome: UpsertOutcome = { action: "insert", key: "" };
      if (ctx.errors.length === 0) {
        outcome = await UPSERTS[p.spec.key](ctx, values);
      }

      const dedupeKey = outcome.key.toLowerCase();
      if (dedupeKey && ctx.errors.length === 0) {
        const first = seen.get(dedupeKey);
        if (first != null) {
          ctx.errors.push(
            `Duplicate of row ${first}: "${outcome.key}" appears more than once on this sheet.`,
          );
        } else {
          seen.set(dedupeKey, row.rowNumber);
        }
      }

      const action = ctx.errors.length > 0 ? "error" : outcome.action;
      if (action === "insert") report.inserts++;
      else if (action === "update") report.updates++;
      else report.errorRows++;
      if (ctx.warnings.length > 0) report.warningRows++;
      const rowReport: CatalogRowReport = {
        rowNumber: row.rowNumber,
        action,
        key: outcome.key,
        errors: ctx.errors,
        warnings: ctx.warnings,
      };
      report.rows.push(rowReport);
      if (ctx.groupKey && action !== "error") {
        const gk = `${ctx.groupKey.brandId}|${ctx.groupKey.name.toLowerCase()}`;
        groups.set(gk, ctx.groupKey);
        groupRows.set(gk, [...(groupRows.get(gk) ?? []), rowReport]);
      }
    }

    if (p.spec.key === "products" && groups.size > 0) {
      for (const [gk, message] of await checkProductGroups(tx, tenantId, groups)) {
        for (const r of groupRows.get(gk) ?? []) {
          if (r.action === "insert") report.inserts--;
          else if (r.action === "update") report.updates--;
          r.action = "error";
          r.errors.push(message);
          report.errorRows++;
        }
      }
    }
  }

  return {
    entity: slug,
    totalRows: sheets.reduce((n, s) => n + s.totalRows, 0),
    inserts: sheets.reduce((n, s) => n + s.inserts, 0),
    updates: sheets.reduce((n, s) => n + s.updates, 0),
    errorRows: sheets.reduce((n, s) => n + s.errorRows, 0),
    warningRows: sheets.reduce((n, s) => n + s.warningRows, 0),
    sheets,
    rows: sheets.flatMap((s) => s.rows.map((r) => ({ ...r, sheet: s.label }))),
  };
}

function orderedSpecs(sheetKeys: readonly CatalogSheetKey[]): CatalogSheetSpec[] {
  return CATALOG_SHEETS.filter((s) => sheetKeys.includes(s.key));
}

/**
 * Dry run. Executes the real import and rolls it back, so the report reflects
 * generated SKU codes, cross-sheet references and uniqueness clashes exactly as
 * the commit would see them.
 */
export async function validateCatalog(
  tenantId: number,
  slug: string,
  sheetKeys: readonly CatalogSheetKey[],
  buffer: Buffer,
  runTx: CatalogTxRunner = withTransaction,
): Promise<CatalogReport> {
  const specs = orderedSpecs(sheetKeys);
  const parsed = parseUpload(buffer, specs);
  if (parsed.every((p) => !p.present)) {
    throw new Error(
      `No matching sheet found. Expected a tab named ${specs.map((s) => `"${s.sheetName}"`).join(" or ")}.`,
    );
  }
  try {
    await runTx(async (tx) => {
      throw new RollbackAfterDryRun(await runSheets(tx, tenantId, slug, parsed));
    });
  } catch (err) {
    if (err instanceof RollbackAfterDryRun) return err.report;
    throw err;
  }
  throw new Error("unreachable");
}

export async function importCatalog(
  tenantId: number,
  slug: string,
  sheetKeys: readonly CatalogSheetKey[],
  buffer: Buffer,
  runTx: CatalogTxRunner = withTransaction,
): Promise<CatalogImportResult | { report: CatalogReport }> {
  const specs = orderedSpecs(sheetKeys);
  const parsed = parseUpload(buffer, specs);
  if (parsed.every((p) => !p.present)) {
    throw new Error(
      `No matching sheet found. Expected a tab named ${specs.map((s) => `"${s.sheetName}"`).join(" or ")}.`,
    );
  }
  try {
    return await runTx(async (tx) => {
      const report = await runSheets(tx, tenantId, slug, parsed);
      if (report.errorRows > 0) throw new CatalogBlockingErrors(report);
      return {
        entity: slug,
        inserted: report.inserts,
        updated: report.updates,
        total: report.inserts + report.updates,
        sheets: report.sheets
          .filter((s) => s.present)
          .map((s) => ({
            sheet: s.sheet,
            label: s.label,
            inserted: s.inserts,
            updated: s.updates,
          })),
      };
    });
  } catch (err) {
    if (err instanceof CatalogBlockingErrors) return { report: err.report };
    throw err;
  }
}
