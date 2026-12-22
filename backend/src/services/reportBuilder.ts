/**
 * Custom Report Builder — Roadmap #69.
 *
 * "User-built reports: field selection, filters, grouping, sort. CSV/PDF
 *  export. Save and share."
 *
 * A user picks columns, filters, a grouping and a sort order; this module turns
 * that into SQL and runs it. Everything about the design below follows from one
 * fact: the report definition is USER INPUT, and it names database columns.
 *
 * -------------------------------------------------------------------------
 * THE ALLOWLIST IS THE WHOLE SECURITY MODEL
 * -------------------------------------------------------------------------
 * A field name cannot be parameterised — `SELECT ?` selects a literal, not a
 * column — so a report builder is, structurally, a place where user-chosen
 * strings become SQL identifiers. There is exactly one safe way to do that:
 * the user's string is a KEY, it is looked up in a hard-coded registry, and
 * what reaches the SQL is the registry's own expression. The user's string is
 * never concatenated into the query, not even after "sanitising" it — an
 * escaping rule is a thing that can be wrong, and a lookup table cannot be.
 *
 * So: `FIELDS[entity][key]` or the request is rejected. Unknown key, a key with
 * a quote in it, a key that is a whole subquery — all the same answer, because
 * none of them is in the map. Filter VALUES, by contrast, are ordinary data and
 * are always bound as parameters.
 *
 * The same validation runs at SAVE time and again at RUN time. That is not
 * redundant: a saved_reports row can outlive the build that wrote it, can come
 * back from a backup, and can be edited straight in the database. Validating
 * only on the way in would mean the SQL builder trusts the contents of a table.
 *
 * -------------------------------------------------------------------------
 * VISIBILITY IS REUSED, NEVER RE-DERIVED
 * -------------------------------------------------------------------------
 * A report must not be a way to read a document you could not otherwise open.
 * Documents therefore go through resolveVisibility / buildVisibilityPredicate —
 * the exact predicate the documents list and the full-text search use — and
 * claims through getBrandScopeForUser, the exact scope the claims surfaces use.
 * There is deliberately no report-specific access rule: a second, nearly-right
 * copy of the visibility policy is how documents leak.
 *
 * External designers are refused outright, for the reason documentSearch.ts
 * gives: their rule is per-document involvement and has no predicate form, and
 * a predicate that "mostly" matches it would leak.
 *
 * -------------------------------------------------------------------------
 * WHY THE RAW `Db`, NOT THE TenantDb WRAPPER
 * -------------------------------------------------------------------------
 * Identical trade to services/documentSearch.ts and services/dam/asset-library.
 * The wrapper rewrites every statement through node-sql-parser to inject
 * tenant predicates, and the report queries it would have to parse are
 * generated: arbitrary GROUP BY expressions, COALESCE, casts, IN-lists of
 * varying width. Relying on a SQL parser to keep up with a query builder is a
 * fragile place to put tenant isolation.
 *
 * So tenant scoping here is explicit and total, exactly as documentSearch.ts
 * does it: `tenant_id = <literal>` on the driving table, and
 * buildVisibilityPredicate's `rawTenantId` argument so every correlated
 * subquery inside the predicate carries its own tenant clause too. The tenant
 * id is an integer that the caller takes from the session — never from the
 * report definition.
 *
 * The CRUD half of the feature (services/savedReport.ts) has no generated SQL
 * and goes through the ordinary TenantDb wrapper, which is the normal path.
 */

import type { Db } from "../db/pg/index.js";
import type { TenantDb } from "../db/pg/tenantDb.js";
import {
  buildVisibilityPredicate,
  resolveVisibility,
  type VisibilityContext,
} from "./documentVisibility.js";
import { getBrandScopeForUser } from "./document.js";
import { canonicalCountryCode, canonicalCountrySql } from "../lib/countryCodes.js";

// ---------------------------------------------------------------------------
// Entities and fields
// ---------------------------------------------------------------------------

export const REPORT_ENTITIES = ["documents", "claims"] as const;
export type ReportEntity = (typeof REPORT_ENTITIES)[number];

export function isReportEntity(v: unknown): v is ReportEntity {
  return typeof v === "string" && (REPORT_ENTITIES as readonly string[]).includes(v);
}

/**
 * How a field behaves, which decides which filter operators it accepts and how
 * its values are coerced. `text` covers the stored-as-TEXT timestamps this
 * schema still uses for documents.created_at and friends — they compare
 * correctly as strings because they are zero-padded `YYYY-MM-DD HH24:MI:SS`,
 * which is exactly why the rest of the codebase compares them that way too.
 */
type FieldType = "text" | "number" | "date" | "boolean";

interface FieldDef {
  /** The SQL expression. Author-written, never user input. */
  sql: string;
  /** Column header in CSV / PDF. */
  label: string;
  type: FieldType;
  /** False for expressions that make no sense as a GROUP BY (free text). */
  groupable?: boolean;
  /** Folds a filter value onto the form `sql` produces (M13: country codes). */
  normalise?: (v: unknown) => unknown;
}

/**
 * Documents. The starting set is services/documentSearch.ts's DocumentSearchRow
 * plus its five facet dimensions, which is the list this application has
 * already decided is "what a document is, for reporting purposes" — rather than
 * a fresh guess at which of `documents`' 48 columns belong on a report.
 *
 * Deliberately absent: search_vector (not data), the *_json free-text columns
 * (they hold hand-edited JSON with no constraint — see migration 081's backfill
 * for what that costs), the notification bookkeeping columns, and the
 * compliance_risk_breakdown blob. A reporting surface over a regulated content
 * library should expose the fields people can reason about, not every column.
 */
const DOCUMENT_FIELDS: Record<string, FieldDef> = {
  document_number: { sql: "d.document_number", label: "Document number", type: "text", groupable: true },
  title: { sql: "d.title", label: "Title", type: "text" },
  material_id: { sql: "d.material_id", label: "Material ID", type: "text", groupable: true },
  content_type: { sql: "d.content_type", label: "Promotional status", type: "text", groupable: true },
  priority: { sql: "d.priority", label: "Priority", type: "text", groupable: true },
  brand_name: { sql: "b.name", label: "Brand", type: "text", groupable: true },
  molecule_name: { sql: "mo.inn_name", label: "Molecule", type: "text", groupable: true },
  therapy_area_name: { sql: "ta.name", label: "Therapy area", type: "text", groupable: true },
  // M13 — the canonical code, so "IN" and "IND" are one country in columns,
  // groupings and filters (a stored filter value in either spelling matches).
  target_country: {
    sql: canonicalCountrySql("d.target_country"), label: "Target country", type: "text", groupable: true,
    normalise: (v) => canonicalCountryCode(v) ?? v,
  },
  division_name: { sql: "dv.name", label: "Division", type: "text", groupable: true },
  document_state_name: { sql: "ds.name", label: "Status", type: "text", groupable: true },
  current_stage_name: { sql: "st.name", label: "Current stage", type: "text", groupable: true },
  document_type_label: { sql: "ct.type_label", label: "Content subtype", type: "text", groupable: true },
  document_type_category: { sql: "ct.category", label: "Content category", type: "text", groupable: true },
  created_by_name: { sql: "cu.name", label: "Created by", type: "text", groupable: true },
  assigned_user_name: { sql: "au.name", label: "Assigned to", type: "text", groupable: true },
  created_at: { sql: "d.created_at", label: "Created at", type: "date", groupable: true },
  approved_at: { sql: "d.approved_at", label: "Approved at", type: "date", groupable: true },
  expires_at: { sql: "d.expires_at", label: "Expires at", type: "date", groupable: true },
  version_number: { sql: "d.version_number", label: "Version", type: "number", groupable: true },
  compliance_risk_score: { sql: "d.compliance_risk_score", label: "Risk score", type: "number", groupable: true },
  is_expired: { sql: "d.is_expired", label: "Expired", type: "number", groupable: true },
  is_disabled: { sql: "d.is_disabled", label: "Disabled", type: "number", groupable: true },
};

/**
 * Claims. Same principle, over the columns the claims library surfaces show.
 */
const CLAIM_FIELDS: Record<string, FieldDef> = {
  name: { sql: "c.name", label: "Claim name", type: "text", groupable: true },
  claim_text: { sql: "c.claim_text", label: "Claim text", type: "text" },
  claim_type: { sql: "c.claim_type", label: "Claim type", type: "text", groupable: true },
  approval_status: { sql: "c.approval_status", label: "Approval status", type: "text", groupable: true },
  brand_name: { sql: "b.name", label: "Brand", type: "text", groupable: true },
  molecule_name: { sql: "mo.inn_name", label: "Molecule", type: "text", groupable: true },
  created_by_name: { sql: "cu.name", label: "Created by", type: "text", groupable: true },
  version: { sql: "c.version", label: "Version", type: "number", groupable: true },
  created_at: { sql: "c.created_at", label: "Created at", type: "date", groupable: true },
  approved_at: { sql: "c.approved_at", label: "Approved at", type: "date", groupable: true },
  expires_at: { sql: "c.expires_at", label: "Expires at", type: "date", groupable: true },
  withdrawn_at: { sql: "c.withdrawn_at", label: "Withdrawn at", type: "date", groupable: true },
};

interface EntityDef {
  fields: Record<string, FieldDef>;
  /** Driving table with its alias. */
  from: string;
  /** Every join the field expressions above can reach. */
  joins: (tenantId: number) => string;
  /** The driving table's alias. */
  alias: string;
  label: string;
}

const ENTITIES: Record<ReportEntity, EntityDef> = {
  documents: {
    fields: DOCUMENT_FIELDS,
    from: "documents d",
    alias: "d",
    label: "Documents",
    // Every join carries its own tenant clause — see the module header. The id
    // is an integer (asserted by the caller) inlined as a literal, exactly as
    // buildVisibilityPredicate and documentSearch.ts's binder subquery do.
    joins: (t) => `
      LEFT JOIN stages st ON st.id = d.current_stage_id AND st.tenant_id = ${t}
      LEFT JOIN document_states ds ON ds.id = st.document_state_id AND ds.tenant_id = ${t}
      LEFT JOIN brands b ON b.id = d.brand_id AND b.tenant_id = ${t}
      LEFT JOIN molecules mo ON mo.id = d.molecule_id AND mo.tenant_id = ${t}
      LEFT JOIN therapy_areas ta ON ta.id = d.therapy_area_id AND ta.tenant_id = ${t}
      LEFT JOIN content_taxonomy ct ON ct.id = d.document_type_id AND ct.tenant_id = ${t}
      LEFT JOIN divisions dv ON dv.id = d.division_id AND dv.tenant_id = ${t}
      LEFT JOIN users cu ON cu.id = d.created_by AND cu.tenant_id = ${t}
      LEFT JOIN users au ON au.id = d.assigned_user_id AND au.tenant_id = ${t}`,
  },
  claims: {
    fields: CLAIM_FIELDS,
    from: "claims c",
    alias: "c",
    label: "Claims",
    joins: (t) => `
      LEFT JOIN brands b ON b.id = c.brand_id AND b.tenant_id = ${t}
      LEFT JOIN molecules mo ON mo.id = c.molecule_id AND mo.tenant_id = ${t}
      LEFT JOIN users cu ON cu.id = c.created_by AND cu.tenant_id = ${t}`,
  },
};

/** The picker payload: which fields exist, for which entity. */
export function listReportFields(entity: ReportEntity): Array<{
  key: string; label: string; type: FieldType; groupable: boolean;
}> {
  const defs = ENTITIES[entity].fields;
  return Object.keys(defs).map((key) => ({
    key,
    label: defs[key]!.label,
    type: defs[key]!.type,
    groupable: defs[key]!.groupable === true,
  }));
}

// ---------------------------------------------------------------------------
// The definition
// ---------------------------------------------------------------------------

export const FILTER_OPS = [
  "eq", "ne", "contains", "in", "gt", "gte", "lt", "lte", "is_null", "is_not_null",
] as const;
export type FilterOp = (typeof FILTER_OPS)[number];

export interface ReportFilter {
  field: string;
  op: FilterOp;
  value?: unknown;
}

export interface ReportSort {
  field: string;
  direction: "asc" | "desc";
}

export interface ReportDefinition {
  entity: ReportEntity;
  fields: string[];
  filters: ReportFilter[];
  groupBy: string | null;
  sort: ReportSort[];
}

export class ReportDefinitionError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "ReportDefinitionError";
  }
}

/** Refused for the same reason searchDocuments refuses — see the module header. */
export class ReportUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReportUnavailableError";
  }
}

export const MAX_REPORT_FIELDS = 30;
export const MAX_REPORT_FILTERS = 30;
/** Bounds an IN-list so one filter cannot build a query with 10k placeholders. */
export const MAX_FILTER_VALUES = 200;
export const MAX_REPORT_ROWS = 5000;
export const DEFAULT_REPORT_ROWS = 500;

/**
 * Which operators each field type accepts.
 *
 * `contains` is text-only on purpose: ILIKE against a number or a boolean would
 * need a cast, and "risk score contains 7" is not a question anyone means to
 * ask. Rejecting it is clearer than quietly casting.
 */
const OPS_BY_TYPE: Record<FieldType, FilterOp[]> = {
  text: ["eq", "ne", "contains", "in", "is_null", "is_not_null"],
  date: ["eq", "ne", "gt", "gte", "lt", "lte", "in", "is_null", "is_not_null"],
  number: ["eq", "ne", "gt", "gte", "lt", "lte", "in", "is_null", "is_not_null"],
  boolean: ["eq", "ne", "is_null", "is_not_null"],
};

function fieldDef(entity: ReportEntity, key: unknown): FieldDef {
  // Own-property lookup, not `defs[key]`: a key of "constructor" or
  // "__proto__" would otherwise resolve to something off Object.prototype and
  // reach the SQL builder as an object rather than failing closed.
  const defs = ENTITIES[entity].fields;
  if (typeof key !== "string" || !Object.prototype.hasOwnProperty.call(defs, key)) {
    throw new ReportDefinitionError(
      "unknown_field",
      `"${String(key)}" is not a reportable field for ${entity}.`,
    );
  }
  return defs[key]!;
}

/**
 * Validate and normalise a definition. Called on save AND on run — see the
 * module header for why both.
 *
 * Throws ReportDefinitionError with a specific code on anything it cannot
 * accept; it never repairs a definition silently, because a report that
 * quietly drops a filter is a report whose numbers are wrong.
 */
export function normaliseDefinition(raw: unknown): ReportDefinition {
  const src = (raw && typeof raw === "object" && !Array.isArray(raw))
    ? raw as Record<string, unknown>
    : {};

  if (!isReportEntity(src.entity)) {
    throw new ReportDefinitionError(
      "unknown_entity",
      `entity must be one of: ${REPORT_ENTITIES.join(", ")}.`,
    );
  }
  const entity = src.entity;

  const rawFields = Array.isArray(src.fields) ? src.fields : [];
  if (rawFields.length === 0) {
    throw new ReportDefinitionError("no_fields", "Select at least one field.");
  }
  if (rawFields.length > MAX_REPORT_FIELDS) {
    throw new ReportDefinitionError(
      "too_many_fields", `A report may select at most ${MAX_REPORT_FIELDS} fields.`,
    );
  }
  const fields: string[] = [];
  for (const f of rawFields) {
    fieldDef(entity, f);            // throws on anything not in the allowlist
    if (!fields.includes(f as string)) fields.push(f as string);
  }

  const rawFilters = Array.isArray(src.filters) ? src.filters : [];
  if (rawFilters.length > MAX_REPORT_FILTERS) {
    throw new ReportDefinitionError(
      "too_many_filters", `A report may carry at most ${MAX_REPORT_FILTERS} filters.`,
    );
  }
  const filters: ReportFilter[] = rawFilters.map((f) => normaliseFilter(entity, f));

  let groupBy: string | null = null;
  if (src.groupBy != null && src.groupBy !== "") {
    const def = fieldDef(entity, src.groupBy);
    if (def.groupable !== true) {
      throw new ReportDefinitionError(
        "field_not_groupable",
        `"${String(src.groupBy)}" cannot be used as a grouping.`,
      );
    }
    groupBy = src.groupBy as string;
  }

  const rawSort = Array.isArray(src.sort) ? src.sort : [];
  const sort: ReportSort[] = rawSort.map((s) => {
    const o = (s && typeof s === "object") ? s as Record<string, unknown> : {};
    // GROUP_COUNT_KEY is a synthetic column that only exists on a grouped
    // report; it is accepted here and dropped at build time if the report is
    // ungrouped (see buildQuery).
    if (o.field !== GROUP_COUNT_KEY) fieldDef(entity, o.field);
    const direction = o.direction === "desc" ? "desc" : "asc";
    return { field: String(o.field), direction };
  });

  return { entity, fields, filters, groupBy, sort };
}

function normaliseFilter(entity: ReportEntity, raw: unknown): ReportFilter {
  const o = (raw && typeof raw === "object" && !Array.isArray(raw))
    ? raw as Record<string, unknown>
    : {};
  const def = fieldDef(entity, o.field);
  const op = o.op;
  if (typeof op !== "string" || !(FILTER_OPS as readonly string[]).includes(op)) {
    throw new ReportDefinitionError("unknown_operator", `"${String(op)}" is not a filter operator.`);
  }
  if (!OPS_BY_TYPE[def.type].includes(op as FilterOp)) {
    throw new ReportDefinitionError(
      "operator_not_allowed",
      `Operator "${op}" cannot be used on a ${def.type} field.`,
    );
  }
  const filterOp = op as FilterOp;

  if (filterOp === "is_null" || filterOp === "is_not_null") {
    return { field: o.field as string, op: filterOp };
  }
  if (filterOp === "in") {
    const values = Array.isArray(o.value) ? o.value : [];
    if (values.length === 0) {
      throw new ReportDefinitionError("empty_in_list", 'The "in" operator needs at least one value.');
    }
    if (values.length > MAX_FILTER_VALUES) {
      throw new ReportDefinitionError(
        "too_many_values", `An "in" filter may list at most ${MAX_FILTER_VALUES} values.`,
      );
    }
    return { field: o.field as string, op: filterOp, value: values.map((v) => coerce(def, v)) };
  }
  if (o.value == null) {
    throw new ReportDefinitionError("value_required", `Operator "${filterOp}" needs a value.`);
  }
  return { field: o.field as string, op: filterOp, value: coerce(def, o.value) };
}

/**
 * Coerce a filter value to the field's type.
 *
 * A number field given "12; DROP TABLE" is rejected rather than bound, even
 * though binding it would be harmless — a filter that silently matches nothing
 * is worse than an error message, because the user reads the empty report as an
 * answer.
 */
function coerce(def: FieldDef, value: unknown): string | number | boolean {
  if (def.type === "number") {
    const n = Number(value);
    if (!Number.isFinite(n)) {
      throw new ReportDefinitionError("invalid_value", `"${String(value)}" is not a number.`);
    }
    return n;
  }
  if (def.type === "boolean") {
    if (typeof value === "boolean") return value;
    if (value === "true" || value === 1 || value === "1") return true;
    if (value === "false" || value === 0 || value === "0") return false;
    throw new ReportDefinitionError("invalid_value", `"${String(value)}" is not a boolean.`);
  }
  // text and date: both compare as strings in this schema (see FieldType).
  return String(value).slice(0, 500);
}

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

/** The synthetic column a grouped report produces beside the group value. */
export const GROUP_COUNT_KEY = "count";

export interface ReportColumn {
  key: string;
  label: string;
}

export interface ReportResult {
  entity: ReportEntity;
  columns: ReportColumn[];
  rows: Array<Record<string, unknown>>;
  /** Total matching rows (or groups) before the row cap was applied. */
  total: number;
  grouped: boolean;
  /**
   * The sort actually applied. A grouped report can only order by its grouping
   * or by the count, so a sort naming some other field is dropped — and said
   * so here rather than silently, so nobody reads an unexpected order as a bug
   * in the data.
   */
  applied_sort: ReportSort[];
  row_limit: number;
  truncated: boolean;
}

interface WherePart { sql: string; params: unknown[] }

function buildFilters(def: ReportDefinition): WherePart {
  const sql: string[] = [];
  const params: unknown[] = [];
  for (const f of def.filters) {
    // Re-resolved from the registry rather than trusting the stored string.
    const fd = fieldDef(def.entity, f.field);
    const expr = fd.sql;
    const norm = (v: unknown): unknown => (fd.normalise ? fd.normalise(v) : v);
    switch (f.op) {
      case "is_null": sql.push(`${expr} IS NULL`); break;
      case "is_not_null": sql.push(`${expr} IS NOT NULL`); break;
      case "contains":
        sql.push(`${expr} ILIKE ?`);
        params.push(`%${String(f.value)}%`);
        break;
      case "in": {
        const values = (f.value as unknown[]).map(norm);
        sql.push(`${expr} IN (${values.map(() => "?").join(",")})`);
        params.push(...values);
        break;
      }
      default: {
        const cmp = { eq: "=", ne: "<>", gt: ">", gte: ">=", lt: "<", lte: "<=" }[f.op];
        sql.push(`${expr} ${cmp} ?`);
        params.push(norm(f.value));
      }
    }
  }
  return { sql: sql.length ? sql.join(" AND ") : "1=1", params };
}

/**
 * The entity's access predicate.
 *
 * Documents: buildVisibilityPredicate, with rawTenantId so the predicate's own
 * subqueries are tenant-scoped too. Claims: the brand DAC scope, which is what
 * every other claims surface applies, plus the table's own tenant clause.
 */
async function buildAccessPredicate(
  entity: ReportEntity,
  tdb: TenantDb,
  tenantId: number,
  userId: number,
  userRoleIds: number[],
): Promise<WherePart> {
  if (entity === "documents") {
    const visibility: VisibilityContext = await resolveVisibility(tdb, userId, userRoleIds);
    if (!visibility.usePredicate) {
      throw new ReportUnavailableError("reports_unavailable_for_external_designer");
    }
    return buildVisibilityPredicate(visibility, "d", tenantId);
  }
  // Claims are tenant master data. External designers have no claims surface at
  // all, so a claims report is refused for them rather than scoped to nothing —
  // the same answer routes/search.ts gives.
  const visibility = await resolveVisibility(tdb, userId, userRoleIds);
  if (visibility.isExternalDesigner) {
    throw new ReportUnavailableError("reports_unavailable_for_external_designer");
  }
  const parts = [`c.tenant_id = ${tenantId}`];
  const params: unknown[] = [];
  const brandScope = await getBrandScopeForUser(tdb, userId);
  if (brandScope !== null) {
    if (brandScope.length === 0) parts.push("1=0");
    else {
      parts.push(`c.brand_id IN (${brandScope.map(() => "?").join(",")})`);
      params.push(...brandScope);
    }
  }
  return { sql: `(${parts.join(" AND ")})`, params };
}

export interface RunOptions {
  /** Row cap, bounded by MAX_REPORT_ROWS. */
  limit?: number;
  offset?: number;
}

/**
 * Run a report definition for one user, in one tenant.
 *
 * The user is not a parameter of the QUESTION — it is a parameter of the
 * ANSWER. The same saved report run by two people returns different rows,
 * because each run applies its own runner's visibility. That is what makes
 * `is_shared` safe.
 */
export async function runReport(
  db: Db,
  tdb: TenantDb,
  tenantId: number,
  userId: number,
  userRoleIds: number[],
  definitionRaw: ReportDefinition | unknown,
  opts: RunOptions = {},
): Promise<ReportResult> {
  if (!Number.isInteger(tenantId)) {
    // The id is inlined as a literal in several places below, so this is a
    // hard precondition rather than a defensive nicety.
    throw new Error("runReport: tenantId must be an integer");
  }
  const def = normaliseDefinition(definitionRaw);
  const entity = ENTITIES[def.entity];

  const access = await buildAccessPredicate(def.entity, tdb, tenantId, userId, userRoleIds);
  const filters = buildFilters(def);

  const whereSql = `${access.sql} AND (${filters.sql})`;
  const whereParams = [...access.params, ...filters.params];

  const limit = Math.min(
    MAX_REPORT_ROWS,
    Math.max(1, Math.trunc(Number(opts.limit) || DEFAULT_REPORT_ROWS)),
  );
  const offset = Math.max(0, Math.trunc(Number(opts.offset) || 0));

  return def.groupBy
    ? runGrouped(db, entity, def, whereSql, whereParams, limit, offset, tenantId)
    : runFlat(db, entity, def, whereSql, whereParams, limit, offset, tenantId);
}

async function runFlat(
  db: Db,
  entity: EntityDef,
  def: ReportDefinition,
  whereSql: string,
  whereParams: unknown[],
  limit: number,
  offset: number,
  tenantId: number,
): Promise<ReportResult> {
  const columns: ReportColumn[] = def.fields.map((key) => ({
    key, label: fieldDef(def.entity, key).label,
  }));
  // `AS "key"` quoted: the keys are allowlist keys (so they are already safe
  // identifiers), and quoting keeps Postgres from case-folding them so the row
  // object's keys match what the caller asked for exactly.
  const selectList = def.fields
    .map((key) => `${fieldDef(def.entity, key).sql} AS "${key}"`)
    .join(", ");

  const applied = def.sort.filter((s) => s.field !== GROUP_COUNT_KEY);
  const orderBy = applied.length
    ? applied
        .map((s) => `${fieldDef(def.entity, s.field).sql} ${s.direction === "desc" ? "DESC" : "ASC"} NULLS LAST`)
        .join(", ")
    // A stable fallback: without one, LIMIT/OFFSET paging over an unordered
    // result is free to return the same row twice and miss another.
    : `${entity.alias}.id DESC`;

  const rows = await db.all<Record<string, unknown>>(
    `SELECT ${selectList}
       FROM ${entity.from} ${entity.joins(tenantId)}
      WHERE ${whereSql}
      ORDER BY ${orderBy}, ${entity.alias}.id DESC
      LIMIT ${limit} OFFSET ${offset}`,
    whereParams,
  );
  const totalRow = await db.get<{ n: string | number }>(
    `SELECT COUNT(*) AS n FROM ${entity.from} ${entity.joins(tenantId)} WHERE ${whereSql}`,
    whereParams,
  );
  const total = Number(totalRow?.n ?? 0);

  return {
    entity: def.entity,
    columns,
    rows,
    total,
    grouped: false,
    applied_sort: applied,
    row_limit: limit,
    truncated: total > offset + rows.length,
  };
}

/**
 * A grouped report is "how many, per X".
 *
 * Only the grouping column and the count come back, which is the honest answer:
 * any other selected field would have to be aggregated to be legal SQL, and
 * picking an aggregate on the user's behalf (MIN? the first row?) would produce
 * a number nobody asked for. The selected `fields` still decide the flat
 * report the same definition produces when its grouping is cleared, so nothing
 * is lost by switching between the two.
 */
async function runGrouped(
  db: Db,
  entity: EntityDef,
  def: ReportDefinition,
  whereSql: string,
  whereParams: unknown[],
  limit: number,
  offset: number,
  tenantId: number,
): Promise<ReportResult> {
  const groupKey = def.groupBy!;
  const groupDef = fieldDef(def.entity, groupKey);

  // Only the grouping itself and the count are orderable here — see
  // ReportResult.applied_sort.
  const applied = def.sort.filter((s) => s.field === groupKey || s.field === GROUP_COUNT_KEY);
  const orderBy = applied.length
    ? applied
        .map((s) => `${s.field === GROUP_COUNT_KEY ? "count" : groupDef.sql} ${s.direction === "desc" ? "DESC" : "ASC"} NULLS LAST`)
        .join(", ")
    : "count DESC, 1 ASC NULLS LAST";

  const rows = await db.all<Record<string, unknown>>(
    `SELECT ${groupDef.sql} AS "${groupKey}", COUNT(*) AS "${GROUP_COUNT_KEY}"
       FROM ${entity.from} ${entity.joins(tenantId)}
      WHERE ${whereSql}
      GROUP BY ${groupDef.sql}
      ORDER BY ${orderBy}
      LIMIT ${limit} OFFSET ${offset}`,
    whereParams,
  );

  const totalRow = await db.get<{ n: string | number }>(
    `SELECT COUNT(*) AS n FROM (
       SELECT 1 FROM ${entity.from} ${entity.joins(tenantId)}
        WHERE ${whereSql}
        GROUP BY ${groupDef.sql}
     ) g`,
    whereParams,
  );
  const total = Number(totalRow?.n ?? 0);

  return {
    entity: def.entity,
    columns: [
      { key: groupKey, label: groupDef.label },
      { key: GROUP_COUNT_KEY, label: "Count" },
    ],
    // COUNT comes back from node-postgres as a string (bigint); a report row
    // that prints "12" in CSV but sorts as a string in the client is a bug
    // waiting to be filed, so it is normalised here once.
    rows: rows.map((r) => ({ ...r, [GROUP_COUNT_KEY]: Number(r[GROUP_COUNT_KEY]) })),
    total,
    grouped: true,
    applied_sort: applied,
    row_limit: limit,
    truncated: total > offset + rows.length,
  };
}

/** Human label for the entity, for report headers. */
export function entityLabel(entity: ReportEntity): string {
  return ENTITIES[entity].label;
}
