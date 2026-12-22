/**
 * Master-Data Uploader — registry-driven spreadsheet import for tenant
 * master-data (catalog) entities.
 *
 * Reuses the Solution Template metadata as the single source of truth:
 *   - NATURAL_KEY   → insert-vs-update dedup key per table
 *   - STRIP_FIELDS  → columns never exposed in templates (id/tenant_id/…)
 *
 * Column lists are derived from the live table schema (PRAGMA table_info),
 * never hardcoded. Adding a new uploadable entity = one ENTITY_REGISTRY entry.
 */
import { restoreCsvFormulaPrefix } from "../lib/csvSafe.js";
import { type Db, withTransaction } from "../db/pg/index.js";
import * as XLSX from "xlsx";
import { NATURAL_KEY, STRIP_FIELDS } from "./solutionTemplate";
import {
  buildStyledWorkbook,
  isReservedSheet,
  type StyledColumn,
} from "./masterDataWorkbook.js";

type Row = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

export interface FkSpec {
  /** Referenced table (must be tenant-scoped and have a single-column natural key). */
  refTable: string;
  /** Column on the referenced table users type into the sheet (its natural key). */
  refColumn: string;
  /** Human header shown in the spreadsheet, e.g. "Parent Therapy Area". */
  header: string;
}

export interface EntityConfig {
  /** URL-safe entity slug, e.g. "brands". */
  slug: string;
  /** Human label, e.g. "Brands". */
  label: string;
  /** Target table name. */
  table: string;
  /** FK columns entered as the referenced row's natural key. */
  fks?: Record<string, FkSpec>;
  /** Columns stored as JSON arrays; sheet input is comma-separated text. */
  jsonArrayColumns?: readonly string[];
  /** JSON-array columns whose values are FKs entered as the referenced row's natural key. */
  jsonFkArrayColumns?: Record<string, FkSpec>;
  /** Columns restricted to a fixed set of values. */
  allowedValues?: Record<string, readonly string[]>;
  /** Columns never exposed in the sheet (beyond STRIP_FIELDS), e.g. is_system. */
  excludeColumns?: readonly string[];
  /** Columns forced required regardless of schema nullability, e.g. roles.slug. */
  requiredColumns?: readonly string[];
  /** Short note surfaced in the UI when this entity is selected. */
  uiNote?: string;
  /** Extra free-text lines appended to the template Notes sheet. */
  extraTemplateNotes?: readonly string[];
  /** Example row for the template download, keyed by DB column name. */
  example: Record<string, string | number>;
  /** Values written on INSERT only when the sheet omits the column. */
  insertDefaults?: Record<string, unknown>;
}

export const ENTITY_REGISTRY: readonly EntityConfig[] = [
  {
    slug: "business_units",
    label: "Organizations",
    table: "business_units",
    requiredColumns: ["slug", "name"],
    allowedValues: { status: ["active", "inactive"] },
    uiNote:
      "Organization layer above Divisions. Import this before the Product Catalog bundle (or before Divisions). Matched on slug — the seeded \"general\" row is reused, not duplicated.",
    extraTemplateNotes: [
      "Slug is the natural key. The seeded \"general\" row is reused on import rather than duplicated.",
      "Divisions reference this sheet via the Business Unit column (business-unit slug).",
    ],
    example: { name: "Oncology Business", slug: "oncology-business", status: "active" },
  },
  // Therapy Areas, Molecules, Brands, SKUs and Divisions are NOT here: they
  // form one dependency chain and are served by `masterDataCatalog.ts`, which
  // adds cross-sheet references, Excel dropdowns and generated SKU codes.
  {
    slug: "roles",
    label: "Roles",
    table: "roles",
    excludeColumns: ["is_system"],
    requiredColumns: ["slug"],
    allowedValues: { content_type_access: ["promotional", "non_promotional", "both"] },
    uiNote:
      "This uploader manages role RECORDS (slug, name, description, content-type access). A role's workflow " +
      "permissions and stage ownership are configured in the Workflow settings, not here. " +
      "System roles can only have their name, description, and content-type access updated.",
    extraTemplateNotes: [
      "System roles (built-in) accept name/description/content-type-access updates only; their slug and system flag never change.",
      "content_type_access must be promotional, non_promotional, or both.",
      "Workflow permissions / stage ownership are NOT set here — configure them in the Workflow settings.",
    ],
    example: {
      slug: "medical-reviewer",
      name: "Medical Reviewer",
      description: "Reviews medical accuracy of promotional content",
      content_type_access: "both",
    },
  },
  {
    slug: "content_taxonomy",
    label: "Document Types",
    table: "content_taxonomy",
    excludeColumns: ["is_standard"],
    requiredColumns: ["type_code", "type_label"],
    allowedValues: {
      content_type_flag: ["promotional", "non_promotional"],
      category: [
        "Material",
        "Reference",
        "Component",
        "Template",
        "Promotional Content",
        "Educational & Scientific",
        "Sales Force Materials",
        "Digital & Web",
        "Patient-Facing Materials",
      ],
    },
    insertDefaults: { is_standard: 0 },
    uiNote:
      "New rows are created as custom (non-standard) types. Matching an existing type_code updates label, description, category, flag, order, and active state — standard types cannot be converted or have their code changed here.",
    extraTemplateNotes: [
      "type_code is the natural key (immutable identity). Standard platform types are updated in place when the code matches.",
      "New uploaded types are always custom (is_standard = 0). The is_standard flag is not in this sheet.",
      "is_active: Yes = active, No = inactive. Deactivate standard types instead of trying to delete them.",
      "content_type_flag must be promotional or non_promotional (controls which document picker the type appears in).",
    ],
    example: {
      type_code: "leave_behind",
      type_label: "Leave Behind",
      description: "Printed material left with the HCP after a call.",
      category: "Material",
      content_type_flag: "promotional",
      display_order: 280,
      is_active: 1,
    },
  },
  {
    slug: "object_types",
    label: "Content Types",
    table: "object_types",
    excludeColumns: ["sequence_counter"],
    requiredColumns: ["slug", "name", "id_prefix"],
    allowedValues: { content_type_flag: ["promotional", "non_promotional"] },
    uiNote:
      "This uploader manages content-type RECORDS (slug, name, id prefix, flag). Custom fields and workflows are configured on the Content Types / Workflow admin pages, not here.",
    extraTemplateNotes: [
      "Slug is the natural key. id_prefix is required (used when generating document IDs).",
      "sequence_counter is never imported — new types start at 0; existing counters are left unchanged.",
      "Field definitions, lifecycles, and stage ownership are NOT set here.",
    ],
    example: {
      name: "Promotional Material",
      slug: "promotional-material",
      icon: "file-text",
      id_prefix: "PM",
      default_expiry_months: 24,
      description: "Promotional assets requiring medical and regulatory review",
      content_type_flag: "promotional",
    },
  },
  {
    slug: "approval_code_templates",
    label: "Approval Codes",
    table: "approval_code_templates",
    excludeColumns: ["sequence_counter", "triggering_stage_id"],
    requiredColumns: ["name", "template_string"],
    fks: {
      object_type_id: { refTable: "object_types", refColumn: "slug", header: "Content Type" },
    },
    uiNote:
      "This uploads approval-code TEMPLATES (naming patterns), not issued codes on documents. Import Content Types first. Sequence counters and triggering stages are not set here.",
    extraTemplateNotes: [
      "Natural key is Content Type (slug) + name. Issued approval codes on documents are never imported.",
      "Content Type must match an existing object_types slug.",
      "template_string uses placeholders such as {BRAND:3}, {YYYY}, {SEQ:4}.",
      "is_default: Yes = default template for that content type, No = not default.",
      "sequence_counter and triggering stage are NOT set here.",
    ],
    example: {
      object_type_id: "promotional-material",
      name: "Standard",
      template_string: "{BRAND:3}-{COUNTRY:3}-{YYYY}-{SEQ:4}",
      is_default: 1,
    },
  },
  {
    slug: "countries_in_scope",
    label: "Countries in Scope",
    table: "countries_in_scope",
    example: { country_code: "IN", country_name: "India", is_home: 1 },
  },
  {
    slug: "regulatory_authorities",
    label: "Regulatory Authorities",
    table: "regulatory_authorities",
    example: {
      name: "CDSCO",
      country_code: "IN",
      framework: "UCPMP 2024",
      region: "APAC",
    },
  },
];

export function getEntity(slug: string): EntityConfig | undefined {
  return ENTITY_REGISTRY.find((e) => e.slug === slug);
}

// ---------------------------------------------------------------------------
// Column specs (derived from live schema)
// ---------------------------------------------------------------------------

export interface ColumnSpec {
  /** DB column name. */
  column: string;
  /** Header used in the spreadsheet. */
  header: string;
  /** SQLite declared type (TEXT / INTEGER / …). */
  type: string;
  required: boolean;
  isNaturalKey: boolean;
  /** Set when the column is an FK entered as a natural key. */
  fk?: { refTable: string; refColumn: string };
  /** Set when the sheet value is a comma-separated list stored as JSON. */
  jsonArray: boolean;
  allowedValues?: readonly string[];
  /** Bind this single-value column to a Reference Lists dropdown. */
  listKey?: string;
  /** Hover-note / Notes-sheet text. Generated from flags when omitted. */
  help?: string;
}

interface PragmaCol {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
}

export async function getColumnSpecs(db: Db, entity: EntityConfig): Promise<ColumnSpec[]> {
  // PG equivalent of SQLite's `PRAGMA table_info` — same shape, so the mapping
  // below is unchanged. `data_type` uppercases to INTEGER/TEXT like the old
  // declared types did.
  const cols = (await db.all(
    `SELECT column_name AS name,
            data_type   AS type,
            CASE WHEN is_nullable = 'NO' THEN 1 ELSE 0 END AS notnull,
            column_default AS dflt_value
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ?
      ORDER BY ordinal_position`,
    [entity.table],
  )) as PragmaCol[];
  const natural = new Set(NATURAL_KEY[entity.table] ?? []);
  const specs: ColumnSpec[] = [];
  for (const c of cols) {
    if (STRIP_FIELDS.has(c.name)) continue;
    if (entity.excludeColumns?.includes(c.name)) continue;
    const fk = entity.fks?.[c.name];
    const jsonFk = entity.jsonFkArrayColumns?.[c.name];
    const jsonArray = entity.jsonArrayColumns?.includes(c.name) ?? false;
    specs.push({
      column: c.name,
      header: fk ? fk.header : jsonFk ? jsonFk.header : c.name,
      type: c.type.toUpperCase(),
      // Required = NOT NULL with no default, or an explicit registry override.
      required:
        (c.notnull === 1 && c.dflt_value == null) ||
        (entity.requiredColumns?.includes(c.name) ?? false),
      isNaturalKey: natural.has(c.name),
      fk: fk ? { refTable: fk.refTable, refColumn: fk.refColumn } : undefined,
      jsonArray,
      allowedValues: entity.allowedValues?.[c.name],
    });
  }
  return specs;
}

/** Integer flags named `is_*` are exported/imported as Yes/No, matching catalog sheets. */
export function isYesNoColumn(spec: ColumnSpec): boolean {
  if (spec.fk || spec.jsonArray || spec.allowedValues) return false;
  return spec.column.startsWith("is_");
}

function columnHelp(spec: ColumnSpec): string {
  if (spec.help) return spec.help;
  const parts: string[] = [];
  if (spec.isNaturalKey) {
    parts.push("Natural key — an existing value updates that row; a new value inserts.");
  }
  if (spec.fk) {
    parts.push(
      `Dropdown of current ${spec.fk.refColumn} values. You can type a new one if it already exists or will exist by import time.`,
    );
  }
  if (spec.jsonArray) {
    parts.push(
      "Comma-separated list. No in-cell dropdown — Excel cannot hold several values in one validated cell. See the Reference Lists sheet.",
    );
  }
  if (spec.allowedValues) {
    parts.push(`Must be one of: ${spec.allowedValues.join(", ")}.`);
  }
  if (isYesNoColumn(spec)) {
    parts.push("Yes or No.");
  } else if (spec.type === "INTEGER" && !spec.fk) {
    parts.push("Whole number.");
  }
  if (spec.required) parts.push("Required.");
  return parts.join(" ") || "Free text.";
}

function sqlIdent(name: string): string {
  if (!/^[a-z][a-z0-9_]*$/i.test(name)) {
    throw new Error(`Refusing to query untrusted identifier "${name}"`);
  }
  return name;
}

async function loadLookupValues(
  db: Db,
  tenantId: number,
  table: string,
  column: string,
): Promise<string[]> {
  const t = sqlIdent(table);
  const c = sqlIdent(column);
  const rows = (await db.all(
    `SELECT DISTINCT ${c} AS v FROM ${t}
      WHERE tenant_id = ? AND ${c} IS NOT NULL AND CAST(${c} AS TEXT) <> ''
      ORDER BY 1`,
    [tenantId],
  )) as { v: unknown }[];
  return rows.map((r) => String(r.v));
}

// ---------------------------------------------------------------------------
// Template workbook (includes existing tenant rows)
// ---------------------------------------------------------------------------

function parseJsonArray(raw: unknown): unknown[] {
  if (raw == null) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    const t = raw.trim();
    if (!t) return [];
    try {
      const parsed = JSON.parse(t);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function isInFileRef(v: unknown): v is { __inFileRef: string } {
  return v != null && typeof v === "object" && "__inFileRef" in (v as Record<string, unknown>);
}

function orderByDependencies(
  rows: Row[],
  selfFkCol: string | null,
  jsonSelfFkCol: string | null,
): Row[] {
  if (!selfFkCol && !jsonSelfFkCol) return rows;
  const byId = new Map(rows.map((r) => [Number(r.id), r]));
  const out: Row[] = [];
  const seen = new Set<number>();
  let remaining = [...rows];
  while (remaining.length > 0) {
    const ready = remaining.filter((r) => {
      const id = Number(r.id);
      if (selfFkCol) {
        const parent = r[selfFkCol];
        if (parent != null && byId.has(Number(parent)) && !seen.has(Number(parent))) return false;
      }
      if (jsonSelfFkCol) {
        const ids = parseJsonArray(r[jsonSelfFkCol])
          .map((v) => Number(v))
          .filter((n) => Number.isFinite(n) && n !== id);
        if (ids.some((pid) => byId.has(pid) && !seen.has(pid))) return false;
      }
      return true;
    });
    if (ready.length === 0) {
      out.push(...remaining);
      break;
    }
    for (const r of ready) {
      seen.add(Number(r.id));
      out.push(r);
    }
    remaining = remaining.filter((r) => !seen.has(Number(r.id)));
  }
  return out;
}

async function loadFkNameMap(
  db: Db,
  tenantId: number,
  refTable: string,
  refColumn: string,
  ids: number[],
): Promise<Map<number, string>> {
  const map = new Map<number, string>();
  const unique = [...new Set(ids.filter((n) => Number.isFinite(n)))];
  if (unique.length === 0) return map;
  const placeholders = unique.map(() => "?").join(",");
  const refs = (await db.all(
    `SELECT id, ${refColumn} AS nk FROM ${refTable} WHERE tenant_id = ? AND id IN (${placeholders})`,
    [tenantId, ...unique],
  )) as { id: number; nk: unknown }[];
  for (const ref of refs) {
    if (ref.nk != null && ref.nk !== "") map.set(ref.id, String(ref.nk));
  }
  return map;
}

export async function exportEntityRows(
  db: Db,
  tenantId: number,
  entity: EntityConfig,
  specs: ColumnSpec[],
): Promise<Array<Record<string, string | number>>> {
  const fetched = (await db.all(
    `SELECT * FROM ${entity.table} WHERE tenant_id = ? ORDER BY id`,
    [tenantId],
  )) as Row[];
  const selfFkCol =
    Object.entries(entity.fks ?? {}).find(([, fk]) => fk.refTable === entity.table)?.[0] ?? null;
  const jsonSelfFkCol =
    Object.entries(entity.jsonFkArrayColumns ?? {}).find(([, fk]) => fk.refTable === entity.table)?.[0] ?? null;
  const rows = orderByDependencies(fetched, selfFkCol, jsonSelfFkCol);

  const fkMaps = new Map<string, Map<number, string>>();
  for (const [col, fk] of Object.entries(entity.fks ?? {})) {
    fkMaps.set(
      col,
      await loadFkNameMap(
        db,
        tenantId,
        fk.refTable,
        fk.refColumn,
        rows.map((r) => Number(r[col])).filter((n) => Number.isFinite(n)),
      ),
    );
  }
  const jsonFkMaps = new Map<string, Map<number, string>>();
  for (const [col, fk] of Object.entries(entity.jsonFkArrayColumns ?? {})) {
    const ids = rows.flatMap((r) =>
      parseJsonArray(r[col]).map((v) => Number(v)).filter((n) => Number.isFinite(n)),
    );
    jsonFkMaps.set(col, await loadFkNameMap(db, tenantId, fk.refTable, fk.refColumn, ids));
  }

  return rows.map((r) => {
    const out: Record<string, string | number> = {};
    for (const spec of specs) {
      const raw = r[spec.column];
      if (spec.fk) {
        out[spec.column] =
          raw == null || raw === "" ? "" : (fkMaps.get(spec.column)?.get(Number(raw)) ?? "");
        continue;
      }
      if (isYesNoColumn(spec)) {
        out[spec.column] = raw == null || raw === "" ? "" : Number(raw) === 1 ? "Yes" : "No";
        continue;
      }
      if (spec.jsonArray && entity.jsonFkArrayColumns?.[spec.column]) {
        const names = parseJsonArray(raw)
          .map((v) => jsonFkMaps.get(spec.column)?.get(Number(v)))
          .filter((n): n is string => !!n);
        out[spec.column] = names.join(", ");
        continue;
      }
      if (spec.jsonArray) {
        out[spec.column] = parseJsonArray(raw).map((v) => String(v)).filter((s) => s.length > 0).join(", ");
        continue;
      }
      if (raw == null) out[spec.column] = "";
      else if (typeof raw === "number") out[spec.column] = raw;
      else if (typeof raw === "boolean") out[spec.column] = raw ? 1 : 0;
      else out[spec.column] = String(raw);
    }
    return out;
  });
}

export async function buildTemplateWorkbook(
  db: Db,
  entity: EntityConfig,
  tenantId: number,
  opts?: { includeData?: boolean },
): Promise<Buffer> {
  const includeData = opts?.includeData === true;
  const specs = await getColumnSpecs(db, entity);
  const dataRows = includeData ? await exportEntityRows(db, tenantId, entity, specs) : [];
  const lists: TemplateList[] = [];
  const seen = new Set<string>();
  for (const spec of specs) {
    const fk = spec.fk ?? entity.jsonFkArrayColumns?.[spec.column];
    if (!fk) continue;
    const key = `fk:${fk.refTable}.${fk.refColumn}`;
    if (seen.has(key)) continue;
    seen.add(key);
    lists.push({
      key,
      title: spec.header,
      values: await loadLookupValues(db, tenantId, fk.refTable, fk.refColumn),
    });
  }
  return buildWorkbookFromSpecs(
    specs,
    entity.label,
    entity.example,
    entity.extraTemplateNotes,
    dataRows,
    lists,
    entity.uiNote,
    includeData,
  );
}

export interface TemplateList {
  key: string;
  title: string;
  values: string[];
}

/** Lower-level workbook builder, also used by custom entities (Users). */
export async function buildWorkbookFromSpecs(
  specs: ColumnSpec[],
  label: string,
  example: Record<string, string | number>,
  extraTemplateNotes?: readonly string[],
  dataRows?: Array<Record<string, string | number>>,
  extraLists?: readonly TemplateList[],
  description?: string | null,
  includeData?: boolean,
): Promise<Buffer> {
  const identity = specs.filter((s) => s.isNaturalKey).map((s) => s.header).join(" + ") || label;
  const columns: StyledColumn[] = specs.map((spec) => {
    let dropdown: StyledColumn["dropdown"];
    if (isYesNoColumn(spec)) {
      dropdown = { type: "bool" };
    } else if (spec.allowedValues) {
      dropdown = { type: "enum", values: spec.allowedValues };
    } else if (spec.listKey) {
      dropdown = { type: "list", listKey: spec.listKey };
    } else if (spec.fk && !spec.jsonArray) {
      dropdown = { type: "list", listKey: `fk:${spec.fk.refTable}.${spec.fk.refColumn}` };
    }
    return {
      key: spec.column,
      header: spec.header,
      required: spec.required,
      help: columnHelp(spec),
      example: exampleCell(spec, example),
      dropdown,
    };
  });

  return buildStyledWorkbook(
    [
      {
        sheetName: label,
        description: description ?? extraTemplateNotes?.[0] ?? `${label} master data.`,
        identity,
        columns,
        rows: dataRows ?? [],
      },
    ],
    extraLists ?? [],
    {
      extra: extraTemplateNotes,
      intro: includeData
        ? [
            "This file contains this tenant's current rows. Use the filter arrow on a column header to keep only the rows you want.",
            "Validate first: it runs the real import and rolls it back, so what it reports is exactly what would happen.",
            "A row whose identity already exists is UPDATED in place; a new identity is INSERTED. Nothing is ever deleted.",
            "Hover a column header for the rule. Orange headers are required. Dropdowns show current values; you can still type a new one unless the prompt says otherwise.",
          ]
        : undefined,
    },
  );
}

function exampleCell(
  spec: ColumnSpec,
  example: Record<string, string | number>,
): string | number {
  const v = example[spec.column];
  if (isYesNoColumn(spec)) {
    if (v == null || v === "") return "";
    if (typeof v === "string") {
      const lower = v.toLowerCase();
      if (lower === "yes" || lower === "no") return lower === "yes" ? "Yes" : "No";
    }
    return Number(v) === 1 ? "Yes" : "No";
  }
  return v ?? "";
}

// ---------------------------------------------------------------------------
// Parse + validate
// ---------------------------------------------------------------------------

export interface RowReport {
  /** 1-based row number in the sheet (excluding header). */
  rowNumber: number;
  action: "insert" | "update" | "error";
  /** Natural-key value(s) rendered for display. */
  key: string;
  errors: string[];
}

export interface ValidationReport {
  entity: string;
  totalRows: number;
  inserts: number;
  updates: number;
  errorRows: number;
  rows: RowReport[];
}

export interface ParsedRow {
  rowNumber: number;
  /** Values keyed by DB column, already coerced. `undefined` = column omitted. */
  values: Row;
  errors: string[];
}

function coerceCell(spec: ColumnSpec, raw: unknown, errors: string[]): unknown {
  if (raw == null || (typeof raw === "string" && raw.trim() === "")) {
    return spec.jsonArray ? JSON.stringify([]) : null;
  }
  const str = typeof raw === "string" ? raw.trim() : String(raw).trim();

  if (spec.jsonArray) {
    const parts = str.split(",").map((p) => p.trim()).filter((p) => p.length > 0);
    return JSON.stringify(parts);
  }
  if (spec.allowedValues && !spec.allowedValues.includes(str)) {
    errors.push(`"${spec.header}": value "${str}" not allowed (expected: ${spec.allowedValues.join(", ")}).`);
    return null;
  }
  if (isYesNoColumn(spec)) {
    const lower = str.toLowerCase();
    if (lower === "yes" || lower === "true" || lower === "1") return 1;
    if (lower === "no" || lower === "false" || lower === "0") return 0;
    errors.push(`"${spec.header}": "${str}" is not Yes or No.`);
    return null;
  }
  if (spec.type === "INTEGER" && !spec.fk) {
    const n = Number(str);
    if (!Number.isInteger(n)) {
      errors.push(`"${spec.header}": "${str}" is not a whole number.`);
      return null;
    }
    return n;
  }
  return str;
}

/** Parse an uploaded .xlsx/.csv buffer into per-row column values + errors. */
async function parseRows(db: Db, entity: EntityConfig, fileBuffer: Buffer): Promise<ParsedRow[]> {
  return parseWithSpecs(await getColumnSpecs(db, entity), fileBuffer);
}

/**
 * Spec-driven parse of an uploaded .xlsx/.csv buffer. Also used by custom
 * entities (Users) whose columns are not direct table columns.
 */
export function parseWithSpecs(specs: ColumnSpec[], fileBuffer: Buffer): ParsedRow[] {
  const wb = XLSX.read(fileBuffer, { type: "buffer" });
  const sheetName = wb.SheetNames.find((n) => !isReservedSheet(n)) ?? wb.SheetNames[0];
  if (!sheetName) throw new Error("The uploaded file contains no sheets.");
  const sheet = wb.Sheets[sheetName];
  const aoa = (
    XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: "" }) as unknown[][]
  ).map((row) => (row ?? []).map((c) => (typeof c === "string" ? restoreCsvFormulaPrefix(c) : c)));
  // ^ undo the `'` our own CSV export adds to formula-like text (lib/csvSafe.ts).
  if (aoa.length === 0) throw new Error("The uploaded file is empty.");

  // Map sheet headers → column specs (case-insensitive, accepts header or raw column name).
  const headerRow = (aoa[0] ?? []).map((h) => String(h ?? "").trim());
  const colIndex = new Map<number, ColumnSpec>();
  for (let i = 0; i < headerRow.length; i++) {
    const h = headerRow[i].toLowerCase();
    if (!h) continue;
    const spec = specs.find(
      (s) => s.header.toLowerCase() === h || s.column.toLowerCase() === h,
    );
    if (spec) colIndex.set(i, spec);
  }
  const mappedSpecs = new Set([...colIndex.values()].map((s) => s.column));
  const missingRequired = specs.filter((s) => s.required && !mappedSpecs.has(s.column));
  if (missingRequired.length > 0) {
    throw new Error(
      `Missing required column(s): ${missingRequired.map((s) => s.header).join(", ")}. ` +
      "Download the template to get the expected headers.",
    );
  }

  const out: ParsedRow[] = [];
  for (let r = 1; r < aoa.length; r++) {
    const cells = aoa[r] ?? [];
    const isBlank = cells.every((c) => c == null || String(c).trim() === "");
    if (isBlank) continue;
    const errors: string[] = [];
    const values: Row = {};
    for (const [i, spec] of colIndex.entries()) {
      values[spec.column] = coerceCell(spec, cells[i], errors);
    }
    for (const spec of specs) {
      if (spec.required && (values[spec.column] == null || values[spec.column] === "")) {
        errors.push(`"${spec.header}" is required.`);
      }
    }
    out.push({ rowNumber: r, values, errors });
  }
  return out;
}

interface ResolvedRow extends ParsedRow {
  action: "insert" | "update" | "error";
  existingId: number | null;
  key: string;
}

/**
 * Resolve FKs by natural key + determine insert/update per row.
 * Shared by validate (dry run) and import.
 */
async function resolveRows(
  db: Db,
  tenantId: number,
  entity: EntityConfig,
  parsed: ParsedRow[],
): Promise<ResolvedRow[]> {
  const natural = NATURAL_KEY[entity.table];
  if (!natural || natural.length === 0) {
    throw new Error(`No natural key configured for table ${entity.table}.`);
  }
  const seenKeys = new Map<string, number>(); // key → first rowNumber

  // Sequential (not Promise.all): later rows may reference earlier ones via
  // `seenKeys` for in-file self-referencing FKs.
  const resolved: ResolvedRow[] = [];
  for (const p of parsed) {
    const errors = [...p.errors];
    const values = { ...p.values };

    // FK resolution by natural key of the referenced table.
    for (const [col, fk] of Object.entries(entity.fks ?? {})) {
      const raw = values[col];
      if (raw == null || raw === "") {
        values[col] = null;
        continue;
      }
      const ref = (await db.get(
        `SELECT id FROM ${fk.refTable} WHERE tenant_id = ? AND ${fk.refColumn} = ?`,
        [tenantId, String(raw)],
      )) as { id: number } | undefined;
      if (ref) {
        values[col] = ref.id;
      } else if (
        // Self-referencing FK may point at a row defined EARLIER in this file
        // (e.g. a therapy-area child under a parent added by the same upload).
        fk.refTable === entity.table &&
        fk.refColumn === (NATURAL_KEY[entity.table]?.[0] ?? "") &&
        seenKeys.has(String(raw))
      ) {
        values[col] = { __inFileRef: String(raw) } as unknown;
      } else {
        errors.push(
          `"${fk.header}": no ${fk.refTable} row named "${String(raw)}" exists` +
          (fk.refTable === entity.table
            ? " (in-file parents must appear on an earlier row)."
            : "."),
        );
        values[col] = null;
      }
    }

    for (const [col, fk] of Object.entries(entity.jsonFkArrayColumns ?? {})) {
      if (values[col] === undefined) continue;
      const header = fk.header;
      const names = parseJsonArray(values[col]).map((v) => String(v).trim()).filter((s) => s.length > 0);
      const resolvedIds: unknown[] = [];
      for (const name of names) {
        const ref = (await db.get(
          `SELECT id FROM ${fk.refTable} WHERE tenant_id = ? AND ${fk.refColumn} = ?`,
          [tenantId, name],
        )) as { id: number } | undefined;
        if (ref) {
          resolvedIds.push(ref.id);
        } else if (
          fk.refTable === entity.table &&
          fk.refColumn === (NATURAL_KEY[entity.table]?.[0] ?? "") &&
          seenKeys.has(name)
        ) {
          resolvedIds.push({ __inFileRef: name });
        } else {
          errors.push(
            `"${header}": no ${fk.refTable} row named "${name}" exists` +
            (fk.refTable === entity.table
              ? " (in-file parents must appear on an earlier row)."
              : "."),
          );
        }
      }
      values[col] = resolvedIds;
    }

    // Natural-key lookup → insert vs update.
    const keyParts = natural.map((c) => values[c]);
    const key = keyParts.map((v) => (v == null ? "" : String(v))).join(" / ");
    let existingId: number | null = null;
    if (keyParts.every((v) => v != null && v !== "")) {
      const dupRow = seenKeys.get(key);
      if (dupRow != null) {
        errors.push(`Duplicate of row ${dupRow}: natural key "${key}" appears more than once in the file.`);
      } else {
        seenKeys.set(key, p.rowNumber);
      }
      const where = natural.map((c) => `${c} IS NOT DISTINCT FROM ?`).join(" AND ");
      const existing = (await db.get(
        `SELECT id FROM ${entity.table} WHERE tenant_id = ? AND ${where}`,
        [tenantId, ...keyParts.map((v) => v ?? null)],
      )) as { id: number } | undefined;
      existingId = existing?.id ?? null;
    }

    const action: ResolvedRow["action"] =
      errors.length > 0 ? "error" : existingId != null ? "update" : "insert";
    resolved.push({ ...p, errors, values, action, existingId, key });
  }
  return resolved;
}

export async function validateMasterData(
  db: Db,
  tenantId: number,
  entity: EntityConfig,
  fileBuffer: Buffer,
): Promise<ValidationReport> {
  const resolved = await resolveRows(db, tenantId, entity, await parseRows(db, entity, fileBuffer));
  return {
    entity: entity.slug,
    totalRows: resolved.length,
    inserts: resolved.filter((r) => r.action === "insert").length,
    updates: resolved.filter((r) => r.action === "update").length,
    errorRows: resolved.filter((r) => r.action === "error").length,
    rows: resolved.map((r) => ({
      rowNumber: r.rowNumber,
      action: r.action,
      key: r.key,
      errors: r.errors,
    })),
  };
}

// ---------------------------------------------------------------------------
// Import (all-or-nothing)
// ---------------------------------------------------------------------------

export interface MasterDataImportResult {
  entity: string;
  inserted: number;
  updated: number;
  total: number;
}

export async function importMasterData(
  db: Db,
  tenantId: number,
  entity: EntityConfig,
  fileBuffer: Buffer,
): Promise<MasterDataImportResult | { report: ValidationReport }> {
  let inserted = 0;
  let updated = 0;

  try {
    await withTransaction(async (tx) => {
    // Re-parse and re-resolve INSIDE the transaction so FK/natural-key lookups
    // see a consistent snapshot.
    const resolved = await resolveRows(tx, tenantId, entity, await parseRows(tx, entity, fileBuffer));
    if (resolved.some((r) => r.action === "error")) {
      const report: ValidationReport = {
        entity: entity.slug,
        totalRows: resolved.length,
        inserts: resolved.filter((r) => r.action === "insert").length,
        updates: resolved.filter((r) => r.action === "update").length,
        errorRows: resolved.filter((r) => r.action === "error").length,
        rows: resolved.map((r) => ({
          rowNumber: r.rowNumber,
          action: r.action,
          key: r.key,
          errors: r.errors,
        })),
      };
      throw new BlockingErrors(report);
    }
    for (const r of resolved) {
      // Resolve in-file self-references now that earlier rows are inserted.
      for (const [col, fk] of Object.entries(entity.fks ?? {})) {
        const v = r.values[col];
        if (isInFileRef(v)) {
          const ref = (await tx.get(
            `SELECT id FROM ${fk.refTable} WHERE tenant_id = ? AND ${fk.refColumn} = ?`,
            [tenantId, v.__inFileRef],
          )) as { id: number } | undefined;
          if (!ref) {
            throw new Error(
              `Row ${r.rowNumber}: in-file reference "${v.__inFileRef}" could not be resolved.`,
            );
          }
          r.values[col] = ref.id;
        }
      }
      for (const [col, fk] of Object.entries(entity.jsonFkArrayColumns ?? {})) {
        if (!Array.isArray(r.values[col])) continue;
        const items = r.values[col] as unknown[];
        const ids: number[] = [];
        for (const item of items) {
          if (isInFileRef(item)) {
            const ref = (await tx.get(
              `SELECT id FROM ${fk.refTable} WHERE tenant_id = ? AND ${fk.refColumn} = ?`,
              [tenantId, item.__inFileRef],
            )) as { id: number } | undefined;
            if (!ref) {
              throw new Error(
                `Row ${r.rowNumber}: in-file reference "${item.__inFileRef}" could not be resolved.`,
              );
            }
            ids.push(ref.id);
          } else {
            ids.push(Number(item));
          }
        }
        r.values[col] = JSON.stringify(ids);
      }
      if (r.existingId != null) {
        const cols = Object.keys(r.values).filter((c) => r.values[c] !== undefined);
        const sets = cols.map((c) => `${c} = ?`).join(", ");
        await tx.run(
          `UPDATE ${entity.table} SET ${sets} WHERE tenant_id = ? AND id = ?`,
          [...cols.map((c) => r.values[c]), tenantId, r.existingId],
        );
        updated++;
      } else {
        if (entity.insertDefaults) {
          for (const [k, v] of Object.entries(entity.insertDefaults)) {
            if (r.values[k] === undefined) r.values[k] = v;
          }
        }
        const cols = Object.keys(r.values).filter((c) => r.values[c] !== undefined);
        const insertCols = [...cols, "tenant_id"];
        const placeholders = insertCols.map(() => "?").join(",");
        await tx.run(
          `INSERT INTO ${entity.table} (${insertCols.join(",")}) VALUES (${placeholders})`,
          [...cols.map((c) => r.values[c]), tenantId],
        );
        inserted++;
      }
    }
    });
  } catch (err) {
    if (err instanceof BlockingErrors) return { report: err.report };
    throw err;
  }
  return { entity: entity.slug, inserted, updated, total: inserted + updated };
}

export class BlockingErrors extends Error {
  constructor(public readonly report: ValidationReport) {
    super("blocking_errors");
  }
}
