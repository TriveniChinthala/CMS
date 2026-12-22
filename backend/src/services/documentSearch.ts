/**
 * Full-text + faceted search over documents (and claims), backed by the
 * `search_vector` tsvector columns added in pg-migrations/047.
 *
 * Why this takes the raw `Db` plus an explicit tenant id instead of the
 * tenantDb wrapper: the wrapper rewrites every query through node-sql-parser to
 * inject `tenant_id` predicates, and that parser cannot read Postgres full-text
 * syntax — `search_vector @@ plainto_tsquery(...)` fails to parse, exactly as
 * `::jsonb` casts do. services/dam/asset-library.ts hit the same wall and
 * settled on this shape: raw Db, explicit `tenant_id = ?`, written by hand.
 * `documents` and `claims` stay registered in TENANT_SCOPED_TABLES for every
 * other code path.
 *
 * Tenant scoping here therefore has to be deliberate and total. Every table in
 * the query — including the ones inside the visibility predicate's correlated
 * subqueries — carries its own tenant clause; buildVisibilityPredicate's
 * `rawTenantId` argument exists for precisely this caller.
 *
 * Visibility is NOT re-implemented: it reuses resolveVisibility /
 * buildVisibilityPredicate, the same policy the paginated documents list uses.
 * External designers have a per-document rule that does not reduce to a
 * predicate (`usePredicate === false`); search refuses to run for them rather
 * than silently applying a weaker filter.
 */

import type { Db } from "../db/pg/index.js";
import { getTenantDb } from "../db/pg/tenantDb.js";
import { canonicalCountryArraySql, canonicalCountryCode, canonicalCountryList, canonicalCountrySql, mergeCountryRows } from "../lib/countryCodes.js";
import { resolveBinderAccess, resolveBinderScope } from "./documentBinder.js";
import { buildVisibilityPredicate, type VisibilityContext } from "./documentVisibility.js";

export type ExpiryBucket = "active" | "expiring_soon" | "expired" | "none";
export type SlaBucket = "breached" | "ok";
export const EXPIRY_BUCKETS: readonly ExpiryBucket[] = ["active", "expiring_soon", "expired", "none"];
export const SLA_BUCKETS: readonly SlaBucket[] = ["breached", "ok"];
export type ArchivedFilter = "exclude" | "include" | "only";
export const ARCHIVED_FILTERS: readonly ArchivedFilter[] = ["exclude", "include", "only"];

/** The effective archived mode for a filter set (M9): see DocumentSearchFilters.archived. */
export function archivedMode(f: Pick<DocumentSearchFilters, "archived" | "binderId">): ArchivedFilter {
  if (f.archived) return f.archived;
  return typeof f.binderId === "number" && f.binderId > 0 ? "include" : "exclude";
}

export interface DocumentSearchFilters {
  q?: string;
  /** document_states.id values, as strings (that is what the facet emits). */
  statuses?: string[];
  contentTypes?: string[];
  brandIds?: number[];
  therapyIds?: number[];
  countries?: string[];
  /**
   * Further document fields, used by binder auto-filing rules (the same WHERE
   * builder the Library uses, so a rule matches exactly what a search would).
   */
  moleculeIds?: number[];
  divisionIds?: number[];
  campaignIds?: number[];
  /** document_type_id IN (…) — callers expand a type to its subtypes. */
  documentTypeIds?: number[];
  /** Any of these language codes in languages_json. */
  languages?: string[];
  /**
   * Binder / folder navigation context (Roadmap #15). Narrows the result set to
   * the members of one binder.
   *
   * Deliberately NOT part of what services/documentSavedSearch.ts persists: a
   * saved search is a filter set, while the selected binder is where the user
   * currently is in the tree. Saving it would silently teleport them somewhere
   * else when they re-applied the search. normaliseFilters() whitelists the six
   * filter keys and drops this one, which is why it is optional here.
   */
  binderId?: number;
  /**
   * With a binderId: include documents filed in ANY section beneath it
   * (default true). `false` narrows to the binder's direct members.
   */
  includeDescendants?: boolean;

  // --- Documents list sidebar filters (beta blocker B3) ---------------------
  // These used to run in the browser over the full, unpaged document set. Each
  // one reproduces the browser predicate it replaces (document-filters.tsx
  // matchesFilters); the values are the option values the filter panel sends.
  /** current_stage_id IN (…) */
  stageIds?: number[];
  /** created_by IN (…) */
  createdByIds?: number[];
  /** skus.code IN (…) */
  skuCodes?: string[];
  /** products.name IN (…) — the product name, so every variant row of it matches. */
  productNames?: string[];
  /** content_taxonomy.type_code IN (…) — the exact type, no subtype expansion. */
  documentTypeCodes?: string[];
  /**
   * The sidebar's Content Type filter. Kept apart from `contentTypes` (the
   * search facet) so the two AND together instead of merging into one IN list.
   */
  listContentTypes?: string[];
  /** Any of these methods of delivery. */
  methodIds?: number[];
  expiry?: ExpiryBucket[];
  /** Metadata chip values ("indication-disease" / "audience" fields). */
  indications?: string[];
  audiences?: string[];
  /** languages_json slugs OR the legacy "language" metadata chip. */
  languageSlugs?: string[];
  /** Any of these codes in countries_json (not target_country). */
  countryCodes?: string[];
  sla?: SlaBucket[];
  aiGenerated?: boolean;
  /**
   * Archived documents (tracker M9). "Archived" is the existing `is_disabled`
   * flag — Bulk Archive and the single-document Disable toggle both set it;
   * there is no separate lifecycle state. Non-admins never see an archived
   * document at all (buildVisibilityPredicate), so this only changes what a
   * tenant admin sees:
   *   exclude  hidden (the default for the library, search, facets and
   *            "select all matching")
   *   include  shown alongside everything else (with an Archived badge)
   *   only     nothing but archived documents
   * Without a value the default is `exclude`, except inside a binder
   * (`binderId`), where a document someone deliberately filed stays listed
   * (badged) — see archivedMode().
   */
  archived?: ArchivedFilter;

  /**
   * Column sort (SORT_KEYS). Without one: relevance when there is a query,
   * newest first otherwise.
   */
  sort?: string;
  dir?: "asc" | "desc";

  page?: number;
  pageSize?: number;
}

export interface FacetBucket {
  value: string;
  label?: string;
  count: number;
}

export interface DocumentFacets {
  status: FacetBucket[];
  content_type: FacetBucket[];
  brand: FacetBucket[];
  country: FacetBucket[];
  therapy: FacetBucket[];
}

/**
 * Deliberately a SUBSET of the documents-list row: the enrichment the list does
 * (SLA maths, metadata chips, delivery methods, translations, thumbnails) is
 * not what a search result is for. The fields here are the ones the list table
 * actually renders; GET /api/documents returns the full list row instead.
 */
export interface DocumentSearchRow {
  id: number;
  document_number: string;
  title: string;
  object_type_id: number;
  content_type: string;
  brand_id: number | null;
  brand_name: string | null;
  molecule_name: string | null;
  therapy_area_id: number | null;
  therapy_area_name: string | null;
  target_country: string | null;
  current_stage_id: number;
  current_stage_name: string | null;
  current_stage_color: string | null;
  current_stage_sla_days: number | null;
  document_state_id: number | null;
  document_state_name: string | null;
  document_state_color: string | null;
  document_type_code: string | null;
  document_type_label: string | null;
  document_type_category: string | null;
  division_id: number | null;
  division_name: string | null;
  created_by: number;
  created_by_name: string | null;
  created_at: string;
  approved_at: string | null;
  expires_at: string | null;
  is_disabled: number;
  /** ts_rank against the query; 0 when browsing without a query. */
  rank: number;
  /** ts_headline fragment with <mark>…</mark> around the matched terms. */
  snippet: string | null;
}

export interface DocumentSearchResult {
  documents: DocumentSearchRow[];
  facets: DocumentFacets;
  total: number;
  page: number;
  page_size: number;
}

export class SearchUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SearchUnavailableError";
  }
}

const JOINS = `
  LEFT JOIN stages st ON st.id = d.current_stage_id AND st.tenant_id = d.tenant_id
  LEFT JOIN document_states ds ON ds.id = st.document_state_id AND ds.tenant_id = d.tenant_id
  LEFT JOIN brands b ON b.id = d.brand_id AND b.tenant_id = d.tenant_id
  LEFT JOIN molecules mo ON mo.id = d.molecule_id AND mo.tenant_id = d.tenant_id
  LEFT JOIN therapy_areas ta ON ta.id = d.therapy_area_id AND ta.tenant_id = d.tenant_id
  LEFT JOIN content_taxonomy ct ON ct.id = d.document_type_id AND ct.tenant_id = d.tenant_id
  LEFT JOIN divisions dv ON dv.id = d.division_id AND dv.tenant_id = d.tenant_id
  LEFT JOIN skus sk ON sk.id = d.sku_id AND sk.tenant_id = d.tenant_id
  LEFT JOIN products pr ON pr.id = d.product_id AND pr.tenant_id = d.tenant_id
  LEFT JOIN users cu ON cu.id = d.created_by AND cu.tenant_id = d.tenant_id`;

/** The text ts_headline highlights — the same columns the vector indexes. */
const HEADLINE_SOURCE =
  "concat_ws(' · ', d.title, d.document_number, d.target_country, d.re_review_reason, d.restart_reason)";

const HEADLINE_OPTS =
  "StartSel=<mark>, StopSel=</mark>, MaxFragments=2, FragmentDelimiter= … , MinWords=4, MaxWords=20";

interface Where {
  sql: string;
  params: unknown[];
}

// ---------------------------------------------------------------------------
// Typed search → SQL (beta blocker B4)
//
// plainto_tsquery only matched whole stemmed words, so "Leafl" found nothing
// and "0025" never matched WCK-2026-0025 (the english parser stores that tail
// as the lexeme '-0025'). A query is now split into terms; each term must
// match EITHER as a word prefix in the document's tsvector OR as a substring
// of the document number, title or an issued approval code (trigram-indexed,
// pg-migrations/120). The whole query also still matches brand / molecule /
// owner names, which live in joined tables and are not in the vector.
//
// Nothing the user types reaches tsquery syntax: a term is reduced to runs of
// letters and digits before ':*' is appended, so & | ! ( ) : * ' and friends
// can only ever be separators. LIKE wildcards (% _) and the escape character
// are backslash-escaped, so they match themselves.
// ---------------------------------------------------------------------------

const MAX_QUERY_LENGTH = 200;
const MAX_QUERY_TERMS = 8;

export interface ParsedSearchTerm {
  /** ILIKE pattern, wildcards escaped: %term%. */
  like: string;
  /** Prefix tsquery for this term ("glarg:*"), or null if it has no word characters. */
  tsquery: string | null;
}

export interface ParsedSearch {
  /** Trimmed query, as typed (bounded). */
  text: string;
  /** ILIKE pattern for the whole query. */
  like: string;
  terms: ParsedSearchTerm[];
  /** Every term's prefix lexemes AND-ed — what ranking and highlighting use. */
  tsquery: string | null;
}

export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (m) => `\\${m}`);
}

function prefixTsquery(tokens: string[]): string | null {
  const uniq = Array.from(new Set(tokens));
  return uniq.length === 0 ? null : uniq.map((t) => `${t}:*`).join(" & ");
}

export function parseSearchQuery(raw: string | undefined | null): ParsedSearch | null {
  const text = (raw ?? "").trim().slice(0, MAX_QUERY_LENGTH);
  if (!text) return null;
  const words = text.split(/\s+/).filter(Boolean).slice(0, MAX_QUERY_TERMS);
  const all: string[] = [];
  const terms = words.map((w) => {
    const tokens = (w.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).map((t) => t.slice(0, 64));
    all.push(...tokens);
    return { like: `%${escapeLike(w)}%`, tsquery: prefixTsquery(tokens) };
  });
  return { text, like: `%${escapeLike(text)}%`, terms, tsquery: prefixTsquery(all) };
}

function searchPredicate(s: ParsedSearch): Where {
  const parts: string[] = [];
  const params: unknown[] = [];
  for (const t of s.terms) {
    const alts: string[] = [];
    if (t.tsquery) {
      alts.push("d.search_vector @@ to_tsquery('english', ?)");
      params.push(t.tsquery);
    }
    alts.push(
      "d.document_number ILIKE ?",
      "d.title ILIKE ?",
      `EXISTS (SELECT 1 FROM approval_codes ac
                WHERE ac.document_id = d.id AND ac.tenant_id = d.tenant_id AND ac.code ILIKE ?)`,
    );
    params.push(t.like, t.like, t.like);
    parts.push(`(${alts.join(" OR ")})`);
  }
  // Brand / molecule / owner live in joined tables, so they are not part of the
  // document's own tsvector — a trigger would have to re-stamp every document
  // whenever a brand was renamed. They stay searchable as whole-query ILIKE
  // fallbacks (their ts_rank is 0, so real text hits sort above them).
  params.push(s.like, s.like, s.like, s.like, s.like);
  return {
    sql: `((${parts.join(" AND ")}) OR b.name ILIKE ? OR mo.inn_name ILIKE ? OR cu.name ILIKE ? OR pr.name ILIKE ? OR pr.code ILIKE ?)`,
    params,
  };
}

/**
 * Relevance columns for a query, in SELECT order: an exact document-number hit
 * first, then full-text rank, then trigram similarity (which is what orders
 * fragment-only matches such as "0025" or "Leafl").
 */
function relevanceSelect(s: ParsedSearch | null): Where {
  if (!s) return { sql: "0::int AS exact, 0::real AS rank, 0::real AS sim", params: [] };
  const params: unknown[] = [s.text];
  let rank = "0::real";
  if (s.tsquery) {
    rank = "ts_rank(d.search_vector, to_tsquery('english', ?))";
    params.push(s.tsquery);
  }
  params.push(s.text, s.text);
  return {
    sql: `(CASE WHEN lower(d.document_number) = lower(?) THEN 1 ELSE 0 END) AS exact,
          ${rank} AS rank,
          GREATEST(similarity(d.title, ?), similarity(d.document_number, ?)) AS sim`,
    params,
  };
}

// ---------------------------------------------------------------------------
// Sidebar filter attributes
//
// Each attribute is ONE SQL expression over `d` and the JOINS above, used both
// to filter the list (buildWhere) and, in a materialised CTE, to count the
// filter panel's facets — so a count can never disagree with what selecting
// that value then returns. Everything is inlined (no bind parameters): the
// only interpolated value is the integer tenant id, validated by the callers.
// The JSON / timestamp helpers are in pg-migrations/119.
// ---------------------------------------------------------------------------

const NOW_UTC = "(now() AT TIME ZONE 'UTC')";
const TODAY_UTC = `${NOW_UTC}::date`;

/**
 * Where an attribute expression reads the parsed version data and the
 * countries_json codes from. The list filter (buildWhere) parses them inline,
 * only for the filters that are on; the facet query parses each ONCE per
 * document in a LATERAL and every dimension reads the parsed value.
 */
interface AttrCtx {
  t: number;
  /** jsonb of the current version's data_json (NULL when missing/invalid). */
  data: string;
  /** text[] of countries_json codes. */
  countries: string;
}

function listCtx(t: number): AttrCtx {
  return {
    t,
    data: `cms_try_jsonb((SELECT v.data_json FROM document_versions v WHERE v.id = d.current_version_id AND v.tenant_id = ${t}))`,
    countries: "cms_json_array_text(d.countries_json)",
  };
}

/** The LATERAL the facet query joins (alias vd) to parse once per document. */
function facetLateral(t: number): string {
  // OFFSET 0 keeps the planner from pulling the subquery up and re-evaluating
  // the parse for every reference.
  return `LEFT JOIN LATERAL (
            SELECT cms_try_jsonb((SELECT v.data_json FROM document_versions v
                                   WHERE v.id = d.current_version_id AND v.tenant_id = ${t})) AS data,
                   cms_json_array_text(d.countries_json) AS countries
            OFFSET 0) vd ON true`;
}
function facetCtx(t: number): AttrCtx {
  return { t, data: "vd.data", countries: "vd.countries" };
}

/**
 * Values of one metadata chip — present only when the document's object type
 * defines that field, exactly as the list builds metadata_chips.
 */
function chipValues(c: AttrCtx, slug: "indication-disease" | "audience" | "language"): string {
  // Uncorrelated, so PostgreSQL evaluates the object-type list once per query
  // (an InitPlan) instead of probing field_definitions for every document.
  return `(CASE WHEN d.object_type_id = ANY (ARRAY(SELECT fd.object_type_id FROM field_definitions fd
                                                     WHERE fd.slug = '${slug}' AND fd.tenant_id = ${c.t}))
               THEN cms_jsonb_key_values(${c.data}, '${slug}')
               ELSE '{}'::text[] END)`;
}

/** When the document entered its current stage (fallback: created_at). */
function stageEnteredAt(t: number): string {
  return `COALESCE((SELECT MAX(tr.performed_at) FROM document_transitions tr
                     WHERE tr.document_id = d.id AND tr.to_stage_id = d.current_stage_id
                       AND tr.parallel_assignment_id IS NULL AND tr.tenant_id = ${t}),
                   d.created_at)`;
}

/** The document's own country calendar (target_country, else first of countries_json). */
function stageCalendarId(c: AttrCtx): string {
  return `(SELECT cc.id FROM country_calendars cc
            WHERE cc.tenant_id = ${c.t}
              AND ${canonicalCountrySql("cc.country_code")}
                  = ${canonicalCountrySql(`COALESCE(NULLIF(d.target_country, ''), NULLIF((${c.countries})[1], ''))`)}
            ORDER BY cc.id DESC LIMIT 1)`;
}

/** Stage SLA working days remaining (negative = overdue); NULL without a stage SLA. */
function slaRemaining(c: AttrCtx): string {
  return `(CASE WHEN st.sla_days IS NULL THEN NULL
               ELSE st.sla_days - cms_working_days(cms_utc_timestamp(${stageEnteredAt(c.t)})::date,
                                                   ${TODAY_UTC}, ${stageCalendarId(c)}) END)`;
}

function expiryBucket(): string {
  const exp = "cms_utc_timestamp(d.expires_at)";
  return `(CASE WHEN ${exp} IS NULL THEN 'none'
               WHEN ${exp} < ${NOW_UTC} THEN 'expired'
               WHEN cms_working_days(${TODAY_UTC}, ${exp}::date, d.expiry_calendar_id) < 30 THEN 'expiring_soon'
               ELSE 'active' END)`;
}

type SidebarDim =
  | "stage" | "owner" | "sku" | "docType" | "contentType" | "division" | "method"
  | "expiry" | "ind" | "aud" | "lang" | "country" | "sla" | "product";

export const SIDEBAR_DIMS: readonly SidebarDim[] = [
  "stage", "owner", "sku", "docType", "contentType", "division", "method",
  "expiry", "ind", "aud", "lang", "country", "sla", "product",
];

interface DimDef {
  /** SQL expression (scalar, or text[]/int[] when `array`). */
  expr: (c: AttrCtx) => string;
  array?: boolean;
  /** Array element type for the && comparison. */
  elem?: "text" | "int";
  /** Optional label expression for the facet bucket. */
  label?: string;
  /** Facet buckets skip NULL values (the browser skipped them too). */
  values: (f: DocumentSearchFilters) => Array<string | number> | undefined;
  /** Folds a selected value onto the form `expr` produces (M13: country codes). */
  normalise?: (v: string) => string;
}

const DIMS: Record<SidebarDim, DimDef> = {
  stage: { expr: () => "d.current_stage_id", values: (f) => f.stageIds },
  owner: { expr: () => "d.created_by", label: "COALESCE(cu.name, cu.email)", values: (f) => f.createdByIds },
  sku: { expr: () => "sk.code", label: "sk.label", values: (f) => f.skuCodes },
  // The product NAME: a document holding any variant row of it matches.
  product: { expr: () => "pr.name", label: "pr.name", values: (f) => f.productNames },
  docType: { expr: () => "ct.type_code", label: "ct.type_label", values: (f) => f.documentTypeCodes },
  contentType: { expr: () => "d.content_type", values: (f) => f.listContentTypes },
  division: { expr: () => "d.division_id", label: "dv.name", values: (f) => f.divisionIds },
  method: {
    expr: (c) => `ARRAY(SELECT x.method_id FROM document_methods_of_delivery x
                         JOIN methods_of_delivery m ON m.id = x.method_id AND m.tenant_id = ${c.t}
                        WHERE x.document_id = d.id AND x.tenant_id = ${c.t})`,
    array: true, elem: "int", values: (f) => f.methodIds,
  },
  expiry: { expr: () => expiryBucket(), values: (f) => f.expiry },
  ind: { expr: (c) => chipValues(c, "indication-disease"), array: true, elem: "text", values: (f) => f.indications },
  aud: { expr: (c) => chipValues(c, "audience"), array: true, elem: "text", values: (f) => f.audiences },
  lang: {
    expr: (c) => `(cms_json_array_text(d.languages_json) || ${chipValues(c, "language")})`,
    array: true, elem: "text", values: (f) => f.languageSlugs,
  },
  // M13 — canonical, de-duplicated codes, so "IN" and "IND" are one bucket and
  // selecting either matches documents stored with either.
  country: {
    expr: (c) => canonicalCountryArraySql(c.countries), array: true, elem: "text",
    values: (f) => f.countryCodes, normalise: (v) => canonicalCountryCode(v) ?? v,
  },
  sla: {
    expr: (c) => `(CASE WHEN COALESCE(${slaRemaining(c)} < 0, false) THEN 'breached' ELSE 'ok' END)`,
    values: (f) => f.sla,
  },
};

/** Predicate "column matches any selected value" for one sidebar dimension. */
function dimPredicate(dim: SidebarDim, col: string, f: DocumentSearchFilters): Where | null {
  const def = DIMS[dim];
  const raw = def.values(f);
  if (!raw || raw.length === 0) return null;
  const isInt = def.elem === "int" || ["stage", "owner", "division"].includes(dim);
  const values = isInt
    ? raw.map(Number).filter((n) => Number.isInteger(n))
    : raw.map(String).map((v) => (def.normalise ? def.normalise(v) : v));
  if (values.length === 0) return { sql: "1=0", params: [] };
  if (def.array) {
    return { sql: `(${col} && ?::${def.elem === "int" ? "int" : "text"}[])`, params: [values] };
  }
  return { sql: `${col} IN (${values.map(() => "?").join(",")})`, params: values };
}

// ---------------------------------------------------------------------------
// Column sort — the list's sortable columns (frontend list-views.tsx). Empty
// values always sort last, in either direction, as the browser sort did; text
// compares case-insensitively.
// ---------------------------------------------------------------------------

const SORT_KEYS: Record<string, (t: number) => string> = {
  created_at: () => "d.created_at",
  document_number: () => "lower(d.document_number)",
  title: () => "lower(NULLIF(d.title, ''))",
  content_type: () => "d.content_type",
  classification: () => "d.classification",
  document_type_label: () => "lower(NULLIF(ct.type_label, ''))",
  brand_name: () => "lower(NULLIF(b.name, ''))",
  molecule_name: () => "lower(NULLIF(mo.inn_name, ''))",
  therapy_area_name: () => "lower(NULLIF(ta.name, ''))",
  sku_code: () => "lower(NULLIF(sk.code, ''))",
  product_name: () => "lower(NULLIF(pr.name, ''))",
  target_country: () => "lower(NULLIF(d.target_country, ''))",
  expires_at: () => "NULLIF(d.expires_at, '')",
  // Alphabetical order on the priority string would read high → low → medium →
  // urgent, which is meaningless. Rank explicitly.
  priority: () => "CASE d.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END",
  compliance_risk: () => "d.compliance_risk_score",
  current_stage_name: () => "lower(NULLIF(st.name, ''))",
  created_by_name: () => "lower(NULLIF(COALESCE(cu.name, cu.email), ''))",
  sla: (t) => slaRemaining(listCtx(t)),
};

export function isSortKey(k: unknown): k is string {
  return typeof k === "string" && Object.prototype.hasOwnProperty.call(SORT_KEYS, k);
}

function orderByFor(t: number, f: DocumentSearchFilters, hasQuery: boolean): string {
  if (f.sort && isSortKey(f.sort)) {
    const dir = f.dir === "asc" ? "ASC" : "DESC";
    return `${SORT_KEYS[f.sort](t)} ${dir} NULLS LAST, d.id DESC`;
  }
  return hasQuery
    ? "exact DESC, rank DESC, sim DESC, d.created_at DESC, d.id DESC"
    : "d.created_at DESC, d.id DESC";
}

/**
 * Every optional filter is appended conditionally rather than parameterised as
 * a nullable comparison: binding a genuine NULL into `? IS NULL` fails in this
 * Postgres setup with "could not determine data type of parameter".
 *
 * `visibility === null` is the external-designer path: the caller authorises
 * each candidate per document afterwards, so only the tenant clause applies.
 * `omitDims` drops sidebar dimensions — the facet query applies them itself.
 */
function buildWhere(
  visibility: VisibilityContext | null,
  tenantId: number,
  f: DocumentSearchFilters,
  binderScope: number[] | null,
  omitDims: readonly SidebarDim[] = [],
): Where {
  if (!Number.isInteger(tenantId)) throw new Error("documentSearch: tenantId must be an integer");
  const vis = visibility
    ? buildVisibilityPredicate(visibility, "d", tenantId)
    : { sql: `(d.tenant_id = ${tenantId})`, params: [] as unknown[] };
  const where: string[] = [vis.sql];
  const params: unknown[] = [...vis.params];

  const search = parseSearchQuery(f.q);
  if (search) {
    const p = searchPredicate(search);
    where.push(p.sql);
    params.push(...p.params);
  }
  if (f.statuses?.length) {
    const ids = f.statuses.map(Number).filter(Number.isInteger);
    if (ids.length === 0) where.push("1=0");
    else {
      where.push(`ds.id IN (${ids.map(() => "?").join(",")})`);
      params.push(...ids);
    }
  }
  if (f.contentTypes?.length) {
    where.push(`d.content_type IN (${f.contentTypes.map(() => "?").join(",")})`);
    params.push(...f.contentTypes);
  }
  if (f.brandIds?.length) {
    where.push(`d.brand_id IN (${f.brandIds.map(() => "?").join(",")})`);
    params.push(...f.brandIds);
  }
  if (f.therapyIds?.length) {
    where.push(`d.therapy_area_id IN (${f.therapyIds.map(() => "?").join(",")})`);
    params.push(...f.therapyIds);
  }
  if (f.countries?.length) {
    // M13 — either spelling of a country matches documents stored with either.
    const codes = canonicalCountryList(f.countries);
    where.push(`${canonicalCountrySql("d.target_country")} IN (${codes.map(() => "?").join(",")})`);
    params.push(...codes);
  }
  const intIn = (col: string, values: number[] | undefined) => {
    if (!values?.length) return;
    const ids = values.map(Number).filter(Number.isInteger);
    if (ids.length === 0) { where.push("1=0"); return; }
    where.push(`${col} IN (${ids.map(() => "?").join(",")})`);
    params.push(...ids);
  };
  intIn("d.molecule_id", f.moleculeIds);
  // The sidebar's Division filter is the same column; the facet query applies
  // it itself (dimension "division"), hence the omit check.
  if (!omitDims.includes("division")) intIn("d.division_id", f.divisionIds);
  intIn("d.campaign_id", f.campaignIds);
  intIn("d.document_type_id", f.documentTypeIds);
  if (f.languages?.length) {
    // languages_json is TEXT holding a JSON array of codes; a quoted-token
    // LIKE matches a code exactly without a cast that malformed rows would break.
    where.push(`(${f.languages.map(() => "d.languages_json LIKE ?").join(" OR ")})`);
    params.push(...f.languages.map((l) => `%"${l.replace(/[%_"\\]/g, "")}"%`));
  }
  if (typeof f.aiGenerated === "boolean") where.push(`d.ai_generated = ${f.aiGenerated ? "true" : "false"}`);
  // M9 — archived (is_disabled) documents are out of the default result set.
  // Part of the base WHERE (not a sidebar dimension), so the total, every
  // facet count and "select all matching" all follow the same default.
  const archived = archivedMode(f);
  if (archived === "exclude") where.push("d.is_disabled = 0");
  else if (archived === "only") where.push("d.is_disabled = 1");

  for (const dim of SIDEBAR_DIMS) {
    if (dim === "division" || omitDims.includes(dim)) continue;
    const p = dimPredicate(dim, DIMS[dim].expr(listCtx(tenantId)), f);
    if (p) { where.push(p.sql); params.push(...p.params); }
  }

  // Binder membership (Roadmap #15). EXISTS rather than a JOIN so a document
  // filed in the binder more than once could never duplicate a result row, and
  // so the facet queries — which reuse this same Where — keep counting
  // documents rather than memberships. This runs on the RAW Db (see the module
  // header), so the membership subquery carries its own tenant clause, exactly
  // as buildVisibilityPredicate's subqueries do.
  //
  // `binderScope` is the binder plus (by default) every section beneath it,
  // resolved up front by resolveBinderScopeFor — a parent binder shows the
  // documents of its sub-binders, not only its direct members.
  // An EMPTY scope means the caller may not see that binder (migration 112):
  // the filter then matches nothing rather than being dropped.
  if (binderScope && binderScope.length === 0) where.push("1 = 0");
  if (binderScope && binderScope.length > 0) {
    where.push(
      `EXISTS (SELECT 1 FROM document_binder_members dbm
                WHERE dbm.document_id = d.id AND dbm.binder_id IN (${binderScope.map(() => "?").join(",")})
                  AND dbm.tenant_id = ${tenantId})`,
    );
    params.push(...binderScope);
  }
  return { sql: where.join(" AND "), params };
}

/**
 * The binder ids a binder filter means (the binder, and by default its whole
 * subtree), resolved through the tenant wrapper's recursive CTE. `null` when
 * no binder filter is set.
 */
async function resolveBinderScopeFor(
  db: Db,
  tenantId: number,
  f: Pick<DocumentSearchFilters, "binderId" | "includeDescendants">,
  userId: number,
): Promise<number[] | null> {
  if (!(typeof f.binderId === "number" && Number.isInteger(f.binderId) && f.binderId > 0)) return null;
  const tdb = getTenantDb(db, tenantId);
  // Binder visibility (migration 112): a binder the caller may not see
  // resolves to [] (matches nothing); hidden sections are left out.
  return resolveBinderScope(tdb, f.binderId, f.includeDescendants !== false, await resolveBinderAccess(tdb, userId));
}

const SEARCH_FACET_COLUMNS: Array<{ key: keyof DocumentFacets; value: string; label: string }> = [
  { key: "status", value: "ds.id::text", label: "ds.name" },
  { key: "content_type", value: "d.content_type", label: "NULL::text" },
  { key: "brand", value: "d.brand_id::text", label: "b.name" },
  // Single-country facet: `target_country` is the one country column that is
  // always a plain code. `countries_json` is free-form TEXT holding JSON (the
  // sidebar's country filter, computeSidebarFacets, reads that one).
  // M13 — folded onto the canonical code, so one country is one bucket.
  { key: "country", value: canonicalCountrySql("d.target_country"), label: "NULL::text" },
  { key: "therapy", value: "d.therapy_area_id::text", label: "ta.name" },
];
const FACET_LIMIT = 50;

/**
 * The match count plus the search facets, in ONE scan: the matching rows are
 * materialised once and every facet is a GROUP BY over them (it used to be six
 * separate passes over the full WHERE, which dominated a search request).
 *
 * Facet counts are computed over the CURRENT filter set (not "everything except
 * my own dimension"), which is exactly what the DAM library does — counts
 * narrow as filters are applied. Top 50 values per facet, most frequent first.
 */
async function countWithFacets(db: Db, where: Where): Promise<{ total: number; facets: DocumentFacets }> {
  const cols = SEARCH_FACET_COLUMNS.map((c) => `${c.value} AS ${c.key}, ${c.label} AS ${c.key}_label`).join(", ");
  const groups = SEARCH_FACET_COLUMNS.map((c) =>
    `SELECT '${c.key}' AS dim, ${c.key} AS value, MAX(${c.key}_label) AS label, COUNT(*) AS n
       FROM m WHERE ${c.key} IS NOT NULL GROUP BY ${c.key}`,
  );
  const rows = await db.all<{ dim: string; value: string | null; label: string | null; n: string | number }>(
    `WITH m AS MATERIALIZED (
       SELECT ${cols} FROM documents d ${JOINS} WHERE ${where.sql}
     )
     SELECT 'total' AS dim, NULL::text AS value, NULL::text AS label, COUNT(*) AS n FROM m
     UNION ALL ${groups.join("\n     UNION ALL ")}`,
    where.params,
  );
  const facets: DocumentFacets = { status: [], content_type: [], brand: [], country: [], therapy: [] };
  let total = 0;
  for (const r of rows) {
    if (r.dim === "total") { total = Number(r.n); continue; }
    facets[r.dim as keyof DocumentFacets].push({
      value: String(r.value),
      label: r.label ?? undefined,
      count: Number(r.n),
    });
  }
  for (const k of Object.keys(facets) as Array<keyof DocumentFacets>) {
    facets[k] = facets[k]
      .sort((x, y) => y.count - x.count || (x.value < y.value ? -1 : x.value > y.value ? 1 : 0))
      .slice(0, FACET_LIMIT);
  }
  return { total, facets };
}

async function countOnly(db: Db, where: Where): Promise<number> {
  const row = await db.get<{ n: string | number }>(
    `SELECT COUNT(*) AS n FROM documents d ${JOINS} WHERE ${where.sql}`,
    where.params,
  );
  return Number(row?.n ?? 0);
}

export const MAX_PAGE_SIZE = 200;

function assertSearchable(visibility: VisibilityContext): void {
  if (!visibility.usePredicate) {
    // External designers: visibility is per-document involvement, which has no
    // SQL form. Refusing is the only safe answer — a predicate that "mostly"
    // matches their rule would leak documents.
    throw new SearchUnavailableError("search_unavailable_for_external_designer");
  }
}

export interface DocumentListPage {
  /** Ids of this page, in display order, with their relevance. */
  rows: Array<{ id: number; rank: number; snippet: string | null }>;
  total: number;
  page: number;
  page_size: number;
  /** The search-mode facets — only when asked for. */
  facets?: DocumentFacets;
}

/**
 * One page of the documents list: visibility, typed search, search facets,
 * sidebar filters, binder scope and column sort, all in SQL. Returns ids only
 * (plus rank / snippet); the caller loads and decorates the rows it shows.
 */
export async function listDocumentPage(
  db: Db,
  tenantId: number,
  visibility: VisibilityContext,
  filters: DocumentSearchFilters,
  opts: { facets?: boolean } = {},
): Promise<DocumentListPage> {
  assertSearchable(visibility);
  const page = Math.max(1, Math.floor(Number(filters.page)) || 1);
  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(Number(filters.pageSize)) || 25));
  const offset = (page - 1) * pageSize;
  const where = buildWhere(
    visibility, tenantId, filters, await resolveBinderScopeFor(db, tenantId, filters, visibility.userId),
  );
  const search = parseSearchQuery(filters.q);

  // Relevance / headline need the query text again, and those parameters land
  // in the SELECT list — i.e. BEFORE the WHERE parameters.
  const rel = relevanceSelect(search);
  const snippetParams: unknown[] = search?.tsquery ? [search.tsquery] : [];
  const snippetExpr = search?.tsquery
    ? `ts_headline('english', ${HEADLINE_SOURCE}, to_tsquery('english', ?), '${HEADLINE_OPTS}')`
    : "NULL";

  // PostgreSQL defers the (expensive) ts_headline until after ORDER BY/LIMIT,
  // so the snippet is only ever computed for the rows of this page.
  const [rows, counted] = await Promise.all([
    db.all<{ id: number; rank: string | number; snippet: string | null }>(
      `SELECT d.id, ${rel.sql}, ${snippetExpr} AS snippet
         FROM documents d ${JOINS}
        WHERE ${where.sql}
        ORDER BY ${orderByFor(tenantId, filters, !!search)}
        LIMIT ${pageSize} OFFSET ${offset}`,
      [...rel.params, ...snippetParams, ...where.params],
    ),
    opts.facets
      ? countWithFacets(db, where)
      : countOnly(db, where).then((total) => ({ total, facets: undefined })),
  ]);

  return {
    rows: rows.map((r) => ({ id: Number(r.id), rank: Number(r.rank), snippet: r.snippet })),
    total: counted.total,
    page,
    page_size: pageSize,
    ...(counted.facets ? { facets: counted.facets } : {}),
  };
}

/**
 * Ordered ids of every document matching `filters` WITHOUT the visibility
 * predicate — for the external-designer list path, which authorises each
 * candidate per document afterwards (their rule has no SQL form). Same WHERE
 * builder, so their filters and sort mean exactly what everyone else's do.
 */
export async function listCandidateDocumentIds(
  db: Db,
  tenantId: number,
  userId: number,
  filters: Omit<DocumentSearchFilters, "page" | "pageSize">,
): Promise<number[]> {
  const where = buildWhere(null, tenantId, filters, await resolveBinderScopeFor(db, tenantId, filters, userId));
  const search = parseSearchQuery(filters.q);
  const rel = relevanceSelect(search);
  const rows = await db.all<{ id: number }>(
    `SELECT d.id, ${rel.sql}
       FROM documents d ${JOINS}
      WHERE ${where.sql}
      ORDER BY ${orderByFor(tenantId, filters, !!search)}`,
    [...rel.params, ...where.params],
  );
  return rows.map((r) => Number(r.id));
}

export async function searchDocuments(
  db: Db,
  tenantId: number,
  visibility: VisibilityContext,
  filters: DocumentSearchFilters,
): Promise<DocumentSearchResult> {
  const listed = await listDocumentPage(db, tenantId, visibility, filters, { facets: true });
  const ids = listed.rows.map((r) => r.id);
  const byId = new Map<number, DocumentSearchRow>();
  if (ids.length > 0) {
    const rows = await db.all<Omit<DocumentSearchRow, "rank" | "snippet">>(
      `SELECT d.id, d.document_number, d.title, d.object_type_id, d.content_type,
              d.brand_id, b.name AS brand_name, mo.inn_name AS molecule_name,
              d.therapy_area_id, ta.name AS therapy_area_name, d.target_country,
              d.current_stage_id, st.name AS current_stage_name, st.color AS current_stage_color,
              st.sla_days AS current_stage_sla_days,
              ds.id AS document_state_id, ds.name AS document_state_name, ds.color AS document_state_color,
              ct.type_code AS document_type_code, ct.type_label AS document_type_label,
              ct.category AS document_type_category,
              d.division_id, dv.name AS division_name,
              d.created_by, cu.name AS created_by_name, d.created_at,
              d.approved_at, d.expires_at, d.is_disabled
         FROM documents d ${JOINS}
        WHERE d.tenant_id = ${tenantId} AND d.id IN (${ids.map(() => "?").join(",")})`,
      ids,
    );
    for (const r of rows) byId.set(Number(r.id), { ...r, rank: 0, snippet: null });
  }
  const documents: DocumentSearchRow[] = [];
  for (const r of listed.rows) {
    const row = byId.get(r.id);
    if (row) documents.push({ ...row, rank: r.rank, snippet: r.snippet });
  }
  return {
    documents,
    facets: listed.facets!,
    total: listed.total,
    page: listed.page,
    page_size: listed.page_size,
  };
}

/**
 * Ids (not rows) of every document matching the same filter set
 * searchDocuments / the browse list use — for "select all N matching" in the
 * bulk-action toolbar. Same WHERE builder, same visibility predicate, same
 * ordering, so the selection is exactly what the user sees, in the order they
 * see it. Capped at `limit`; `total` is the full match count.
 */
export async function searchDocumentIds(
  db: Db,
  tenantId: number,
  visibility: VisibilityContext,
  filters: Omit<DocumentSearchFilters, "page" | "pageSize">,
  limit: number,
): Promise<{ ids: number[]; total: number }> {
  assertSearchable(visibility);
  const cap = Math.max(1, Math.floor(limit));
  const where = buildWhere(
    visibility, tenantId, filters, await resolveBinderScopeFor(db, tenantId, filters, visibility.userId),
  );
  const search = parseSearchQuery(filters.q);
  const rel = relevanceSelect(search);
  const [rows, total] = await Promise.all([
    db.all<{ id: number }>(
      `SELECT d.id, ${rel.sql}
         FROM documents d ${JOINS}
        WHERE ${where.sql}
        ORDER BY ${orderByFor(tenantId, filters, !!search)}
        LIMIT ${cap}`,
      [...rel.params, ...where.params],
    ),
    countOnly(db, where),
  ]);
  return { ids: rows.map((r) => Number(r.id)), total };
}

// ---------------------------------------------------------------------------
// Filter-panel facets (beta blocker B3)
//
// The panel shows, per sidebar filter, every value present in the documents
// the caller can see (within the search / binder context), each with the
// number of documents that would match if that value were chosen while every
// OTHER active filter stays on. That is precisely what the browser computed
// over the full document set; here it is one statement: the attributes are
// computed once per visible document in a materialised CTE, and each
// dimension is a GROUP BY with a FILTER clause for "all other filters".
// ---------------------------------------------------------------------------

export type SidebarFacets = Record<SidebarDim, FacetBucket[]>;

export async function computeSidebarFacets(
  db: Db,
  tenantId: number,
  visibility: VisibilityContext,
  filters: Omit<DocumentSearchFilters, "page" | "pageSize">,
): Promise<SidebarFacets> {
  assertSearchable(visibility);
  const base = buildWhere(
    visibility, tenantId, filters,
    await resolveBinderScopeFor(db, tenantId, filters, visibility.userId),
    SIDEBAR_DIMS,
  );
  const cols = SIDEBAR_DIMS.map((dim) => {
    const def = DIMS[dim];
    const label = def.label ? `, ${def.label} AS ${dim}_label` : "";
    return `${def.expr(facetCtx(tenantId))} AS ${dim}${label}`;
  }).join(",\n            ");

  const params: unknown[] = [...base.params];
  const selects: string[] = [];
  for (const dim of SIDEBAR_DIMS) {
    const def = DIMS[dim];
    const others: string[] = [];
    for (const o of SIDEBAR_DIMS) {
      if (o === dim) continue;
      const p = dimPredicate(o, `base.${o}`, filters);
      if (p) { others.push(p.sql); params.push(...p.params); }
    }
    const filter = others.length ? others.join(" AND ") : "TRUE";
    const label = def.label ? `MAX(base.${dim}_label)` : "NULL";
    if (def.array) {
      selects.push(
        `SELECT '${dim}' AS dim, v.value::text AS value, NULL::text AS label,
                COUNT(DISTINCT base.id) FILTER (WHERE ${filter}) AS n
           FROM base, unnest(base.${dim}) AS v(value)
          WHERE v.value IS NOT NULL
          GROUP BY 2`,
      );
    } else {
      selects.push(
        `SELECT '${dim}' AS dim, base.${dim}::text AS value, ${label}::text AS label,
                COUNT(*) FILTER (WHERE ${filter}) AS n
           FROM base
          WHERE base.${dim} IS NOT NULL
          GROUP BY 2`,
      );
    }
  }

  const rows = await db.all<{ dim: SidebarDim; value: string; label: string | null; n: string | number }>(
    `WITH base AS MATERIALIZED (
       SELECT d.id,
            ${cols}
         FROM documents d ${JOINS}
         ${facetLateral(tenantId)}
        WHERE ${base.sql}
     )
     ${selects.join("\nUNION ALL\n")}`,
    params,
  );
  const out = Object.fromEntries(SIDEBAR_DIMS.map((d) => [d, [] as FacetBucket[]])) as SidebarFacets;
  for (const r of rows) {
    out[r.dim].push({ value: String(r.value), ...(r.label != null ? { label: r.label } : {}), count: Number(r.n) });
  }
  for (const d of SIDEBAR_DIMS) out[d].sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
  return out;
}

/**
 * Display labels for the array-valued sidebar facets, resolved the same way
 * the list row resolves them (countries_in_scope, languages, the field's own
 * option labels, the indications table). A value with no label keeps its code.
 */
export async function labelSidebarFacets(db: Db, tenantId: number, facets: SidebarFacets): Promise<SidebarFacets> {
  if (!Number.isInteger(tenantId)) throw new Error("documentSearch: tenantId must be an integer");
  const [methods, countries, languages, fields, indications] = await Promise.all([
    db.all<{ id: number; name: string }>(
      "SELECT id, name FROM methods_of_delivery WHERE tenant_id = ?", [tenantId],
    ),
    db.all<{ country_code: string; country_name: string | null }>(
      "SELECT country_code, country_name FROM countries_in_scope WHERE tenant_id = ?", [tenantId],
    ),
    db.all<{ slug: string; name: string }>(
      "SELECT slug, name FROM languages WHERE tenant_id = ?", [tenantId],
    ).catch(() => [] as Array<{ slug: string; name: string }>),
    db.all<{ slug: string; field_type: string; config_json: string | null }>(
      `SELECT slug, field_type, config_json FROM field_definitions
        WHERE tenant_id = ? AND slug IN ('indication-disease', 'audience', 'language')
        ORDER BY object_type_id, order_index`,
      [tenantId],
    ),
    db.all<{ code: string; label: string }>(
      "SELECT code, label FROM indications WHERE tenant_id = ? AND is_active = 1", [tenantId],
    ),
  ]);
  const optionLabels: Record<string, Map<string, string>> = {
    "indication-disease": new Map(), audience: new Map(), language: new Map(),
  };
  for (const f of fields) {
    const m = optionLabels[f.slug];
    if (!m) continue;
    if (f.field_type === "indication_picker") {
      for (const i of indications) if (!m.has(i.code)) m.set(i.code, i.label);
      continue;
    }
    try {
      const cfg = JSON.parse(f.config_json || "{}") as { options?: Array<{ value: unknown; label: unknown }> };
      for (const o of cfg.options ?? []) {
        const v = String(o.value);
        if (!m.has(v)) m.set(v, String(o.label ?? o.value));
      }
    } catch { /* malformed config: codes stay as labels */ }
  }
  const methodName = new Map(methods.map((m) => [String(m.id), m.name]));
  // Facet values are canonical codes (M13); label them from the merged rows.
  const countryName = new Map(mergeCountryRows(countries).map((c) => [c.country_code, c.country_name ?? c.country_code]));
  const languageName = new Map(languages.map((l) => [l.slug, l.name]));
  const relabel = (buckets: FacetBucket[], lookup: (v: string) => string | undefined): FacetBucket[] =>
    buckets.map((b) => ({ ...b, label: lookup(b.value) ?? b.label ?? b.value }));
  return {
    ...facets,
    method: relabel(facets.method, (v) => methodName.get(v)),
    country: relabel(facets.country, (v) => countryName.get(v)),
    lang: relabel(facets.lang, (v) => languageName.get(v) ?? optionLabels.language.get(v)),
    ind: relabel(facets.ind, (v) => optionLabels["indication-disease"].get(v)),
    aud: relabel(facets.aud, (v) => optionLabels.audience.get(v)),
  };
}

// ---------------------------------------------------------------------------
// Request parsing — ONE reader for every surface that takes this filter set
// (GET /api/documents, GET /api/documents/filter-facets, POST
// /api/documents/bulk/resolve-selection), so "select all N matching" can never
// interpret a filter differently from the list it selects from. Accepts a
// query object (strings / repeated params) or a JSON body (arrays).
// ---------------------------------------------------------------------------

function strList(v: unknown, splitCommas: boolean): string[] {
  const raw: unknown[] = Array.isArray(v) ? v : v === undefined || v === null ? [] : [v];
  const out: string[] = [];
  for (const x of raw) {
    if (typeof x !== "string" && typeof x !== "number") continue;
    const s = String(x);
    for (const part of splitCommas ? s.split(",") : [s]) {
      const t = part.trim();
      if (t !== "") out.push(t.slice(0, 200));
    }
  }
  return Array.from(new Set(out)).slice(0, 100);
}

function intList(v: unknown, splitCommas = true): number[] {
  return strList(v, splitCommas).map(Number).filter((n) => Number.isInteger(n) && n > 0);
}

function boolParam(v: unknown): boolean | undefined {
  if (v === true || v === "true" || v === "1" || v === 1) return true;
  if (v === false || v === "false" || v === "0" || v === 0) return false;
  return undefined;
}

/**
 * `archived=exclude|include|only`; `include_archived=1` (the binder list's
 * spelling) is accepted as `include`. Anything else means "the default".
 */
function parseArchived(v: unknown, legacy: unknown): ArchivedFilter | undefined {
  if (typeof v === "string" && (ARCHIVED_FILTERS as readonly string[]).includes(v)) return v as ArchivedFilter;
  return boolParam(legacy) === true ? "include" : undefined;
}

export function parseDocumentListFilters(src: Record<string, unknown>): DocumentSearchFilters {
  // Single-valued parameters may arrive as a one-element array (a JSON body
  // built from the same parameter map as the query string) or repeated.
  const one = (v: unknown): unknown => (Array.isArray(v) ? v[0] : v);
  const qRaw = one(src.q);
  const q = typeof qRaw === "string" ? qRaw.trim() : "";
  const perPageRaw = Math.floor(Number(one(src.per_page)));
  const pageRaw = Math.floor(Number(one(src.page)));
  const desc = one(src.include_descendants);
  const nonEmpty = <T>(xs: T[]): T[] | undefined => (xs.length > 0 ? xs : undefined);
  const sortRaw = one(src.sort);
  const sort = typeof sortRaw === "string" && isSortKey(sortRaw) ? sortRaw : undefined;
  const dir = one(src.dir);
  return {
    q: q || undefined,
    // Search facets (comma lists accepted, as before).
    statuses: nonEmpty(strList(src.status, true)),
    contentTypes: nonEmpty(strList(src.content_type, true)),
    brandIds: nonEmpty(intList(src.brand_id)),
    therapyIds: nonEmpty(intList(src.therapy_id)),
    countries: nonEmpty(strList(src.country, true)),
    // Sidebar filters. Values are option values (codes, slugs, chip values) —
    // never split on commas, a metadata value may contain one.
    stageIds: nonEmpty(intList(src.stage_id, false)),
    createdByIds: nonEmpty(intList(src.created_by, false)),
    skuCodes: nonEmpty(strList(src.sku_code, false)),
    productNames: nonEmpty(strList(src.product, false)),
    documentTypeCodes: nonEmpty(strList(src.document_type_code, false)),
    listContentTypes: nonEmpty(strList(src.doc_content_type, false)),
    divisionIds: nonEmpty(intList(src.division_id, false)),
    methodIds: nonEmpty(intList(src.method_id, false)),
    expiry: nonEmpty(strList(src.expiry, false).filter((x): x is ExpiryBucket => (EXPIRY_BUCKETS as readonly string[]).includes(x))),
    indications: nonEmpty(strList(src.indication, false)),
    audiences: nonEmpty(strList(src.audience, false)),
    languageSlugs: nonEmpty(strList(src.language, false)),
    countryCodes: nonEmpty(strList(src.country_code, false)),
    sla: nonEmpty(strList(src.sla, false).filter((x): x is SlaBucket => (SLA_BUCKETS as readonly string[]).includes(x))),
    aiGenerated: boolParam(one(src.ai_generated)),
    archived: parseArchived(one(src.archived), one(src.include_archived)),
    binderId: intList(src.binder_id)[0],
    includeDescendants: !(desc === false || desc === "false" || desc === "0" || desc === "no"),
    sort,
    dir: dir === "asc" || dir === "ASC" ? "asc" : "desc",
    page: Number.isInteger(pageRaw) && pageRaw >= 1 ? pageRaw : 1,
    pageSize: Number.isInteger(perPageRaw) && perPageRaw >= 1 ? Math.min(MAX_PAGE_SIZE, perPageRaw) : 25,
  };
}

// ---------------------------------------------------------------------------
// Claims
// ---------------------------------------------------------------------------

export interface ClaimSearchRow {
  id: number;
  claim_text: string;
  name: string | null;
  claim_type: string;
  approval_status: string;
  brand_id: number | null;
  brand_name: string | null;
  rank: number;
  snippet: string | null;
}

/**
 * Claims are tenant master data, gated by the caller's brand DAC scope rather
 * than by the document visibility rules. `brandScope === null` means unscoped
 * (sees every brand); an empty array means scoped to nothing.
 */
export async function searchClaims(
  db: Db,
  tenantId: number,
  q: string,
  brandScope: number[] | null,
  limit = 20,
): Promise<ClaimSearchRow[]> {
  const search = parseSearchQuery(q);
  if (!search) return [];
  // Same term semantics as the document search: every term must match as a
  // word prefix in the claim's vector OR as a substring of its text or name.
  const where: string[] = ["c.tenant_id = ?"];
  const params: unknown[] = [tenantId];
  for (const t of search.terms) {
    const alts: string[] = [];
    if (t.tsquery) {
      alts.push("c.search_vector @@ to_tsquery('english', ?)");
      params.push(t.tsquery);
    }
    alts.push("c.claim_text ILIKE ?", "c.name ILIKE ?");
    params.push(t.like, t.like);
    where.push(`(${alts.join(" OR ")})`);
  }
  if (brandScope !== null) {
    if (brandScope.length === 0) where.push("1=0");
    else {
      where.push(`c.brand_id IN (${brandScope.map(() => "?").join(",")})`);
      params.push(...brandScope);
    }
  }
  const capped = Math.min(100, Math.max(1, Math.trunc(limit)));
  const selectParams: unknown[] = search.tsquery ? [search.tsquery, search.tsquery] : [];
  const rankExpr = search.tsquery ? "ts_rank(c.search_vector, to_tsquery('english', ?))" : "0::real";
  const snippetExpr = search.tsquery
    ? `ts_headline('english', concat_ws(' · ', c.name, c.claim_text), to_tsquery('english', ?), '${HEADLINE_OPTS}')`
    : "NULL";
  const rows = await db.all<ClaimSearchRow & { rank: string | number }>(
    `SELECT c.id, c.claim_text, c.name, c.claim_type, c.approval_status, c.brand_id,
            b.name AS brand_name,
            ${rankExpr} AS rank,
            ${snippetExpr} AS snippet
       FROM claims c
       LEFT JOIN brands b ON b.id = c.brand_id AND b.tenant_id = c.tenant_id
      WHERE ${where.join(" AND ")}
      ORDER BY rank DESC, similarity(c.claim_text, ?) DESC, c.created_at DESC, c.id DESC
      LIMIT ${capped}`,
    [...selectParams, ...params, search.text],
  );
  return rows.map((r) => ({ ...r, rank: Number(r.rank) }));
}
