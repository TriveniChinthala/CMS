/**
 * Search analytics — Roadmap #124.
 *
 * "Track searched-but-not-found queries to surface content gaps."
 *
 * Two halves: a fire-and-forget logger the document search calls on every
 * query, and the report that reads the log back as a ranked list of content
 * gaps.
 *
 * -------------------------------------------------------------------------
 * LOGGING MUST NEVER BREAK A SEARCH
 * -------------------------------------------------------------------------
 * `logSearchQuery` is called with `void` from the search endpoint, matching the
 * convention writeAudit and the notification dispatchers already use in this
 * codebase, and it swallows every error it can produce. That is not laziness
 * about error handling — it is the requirement. Search is the primary way
 * people find anything in this library; an analytics write that could fail it,
 * or even delay it, would be a straight downgrade in exchange for a metric.
 *
 * So: nothing here throws, nothing here is awaited by the request, and the
 * INSERT is one statement with no reads. If the log is unavailable the search
 * still returns and the only cost is a missing row.
 *
 * -------------------------------------------------------------------------
 * WHAT COUNTS AS A QUERY WORTH LOGGING
 * -------------------------------------------------------------------------
 * Not every keystroke. `q` reaches the search endpoint as the user types, so
 * logging everything would fill the table with the prefixes of real queries —
 * "o", "on", "onc" — each of them a zero-result row, and the gap report would
 * rank those above the questions people actually asked.
 *
 * MIN_QUERY_LENGTH (2) drops the shortest; normalisation (trim, collapse inner
 * whitespace, lower-case) means "Oncology  Dosing" and "oncology dosing" are
 * the same question, which is what the report has to believe for its counts to
 * mean anything. The original casing is deliberately NOT preserved — a gap
 * report is about what was asked, not how it was typed.
 */

import type { Db } from "../db/pg/index.js";
import type { TenantDb } from "../db/pg/tenantDb.js";
import { logger } from "../lib/logger.js";

/** Below this, a `q` is a prefix on the way to a query, not a query. */
export const MIN_QUERY_LENGTH = 2;
/** Long enough for any real search; bounds what one row can cost. */
export const MAX_QUERY_LENGTH = 300;

/**
 * The canonical form the gap report groups by.
 *
 * Returns null for anything not worth logging, so the caller has one check.
 */
export function normaliseQuery(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const q = raw.trim().replace(/\s+/g, " ").toLowerCase();
  if (q.length < MIN_QUERY_LENGTH) return null;
  return q.slice(0, MAX_QUERY_LENGTH);
}

/**
 * Record one search. Fire-and-forget: call it with `void`, never `await` it in
 * a request path, and never let its result gate a response.
 *
 * Takes the raw `Db` and an explicit tenant id rather than a TenantDb because
 * its one caller — the document search endpoint — already works that way, for
 * the reason services/documentSearch.ts's header gives.
 */
export async function logSearchQuery(
  db: Db,
  tenantId: number,
  userId: number | null,
  queryText: unknown,
  resultCount: number,
): Promise<void> {
  try {
    const q = normaliseQuery(queryText);
    if (q === null) return;
    if (!Number.isInteger(tenantId) || tenantId <= 0) return;
    const count = Number.isFinite(resultCount) ? Math.max(0, Math.trunc(resultCount)) : 0;
    await db.run(
      `INSERT INTO search_query_log (tenant_id, user_id, query_text, result_count)
       VALUES (?, ?, ?, ?)`,
      [tenantId, userId, q, count],
    );
  } catch (e) {
    // Logged, never rethrown — see the module header.
    logger.warn({ err: (e as Error).message }, "search-analytics: query log insert failed");
  }
}

// ---------------------------------------------------------------------------
// The gap report
// ---------------------------------------------------------------------------

export interface ContentGapRow {
  query_text: string;
  /** How many times this query was run in the window. */
  search_count: number;
  /** How many distinct people ran it. */
  user_count: number;
  /** Best result count the query ever achieved in the window. */
  best_result_count: number;
  last_searched_at: string;
}

export interface SearchAnalyticsSummary {
  window_days: number;
  total_searches: number;
  zero_result_searches: number;
  /** Share of searches that found nothing, 0–100. */
  zero_result_rate: number;
  distinct_queries: number;
}

export const DEFAULT_WINDOW_DAYS = 90;
export const MAX_WINDOW_DAYS = 730;

export function normaliseWindowDays(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return DEFAULT_WINDOW_DAYS;
  return Math.min(MAX_WINDOW_DAYS, n);
}

/**
 * The window's start, as a bound parameter.
 *
 * Computed in JS rather than written as `NOW() - INTERVAL '1 day' * N` in SQL
 * for a concrete reason: these three queries go through the TenantDb wrapper,
 * which parses every statement with node-sql-parser to inject the tenant
 * predicate, and interval arithmetic is exactly the kind of Postgres-specific
 * expression that parser stumbles on (the same wall `::jsonb` casts and
 * full-text `@@` hit — see services/documentSearch.ts's header). A bound
 * timestamp keeps these queries on the ordinary, automatically-tenant-scoped
 * path, which for a table read by a reporting endpoint is where they belong.
 */
function windowStart(windowDays: number, now: Date = new Date()): string {
  return new Date(now.getTime() - windowDays * 86_400_000).toISOString();
}

/**
 * Queries that found little or nothing, ranked by how often people asked.
 *
 * `maxResults` is a THRESHOLD, not a page size: 0 means "only searches that
 * returned nothing at all", and a small positive number widens it to "returned
 * almost nothing", which is the other shape a content gap takes — a library
 * with one ageing piece on a topic people keep searching for is a gap too, and
 * a strict zero filter would never show it.
 *
 * Grouped by query text with `best_result_count` as MAX rather than MIN: a
 * query that returned nothing for one user and plenty for another is not a
 * missing-content gap, it is a visibility question, and reporting the best
 * outcome keeps those two findings apart. HAVING on that maximum is therefore
 * the filter, not a per-row WHERE.
 */
export async function getContentGapQueries(
  tdb: TenantDb,
  opts: { windowDays?: number; maxResults?: number; limit?: number } = {},
): Promise<ContentGapRow[]> {
  const windowDays = normaliseWindowDays(opts.windowDays);
  const maxResults = Number.isInteger(opts.maxResults) && opts.maxResults! >= 0
    ? Math.min(100, opts.maxResults!)
    : 0;
  const limit = Number.isInteger(opts.limit) && opts.limit! > 0
    ? Math.min(500, opts.limit!)
    : 50;

  const rows = await tdb.all<{
    query_text: string;
    search_count: string | number;
    user_count: string | number;
    best_result_count: string | number;
    last_searched_at: string;
  }>(
    `SELECT query_text,
            COUNT(*) AS search_count,
            COUNT(DISTINCT user_id) AS user_count,
            MAX(result_count) AS best_result_count,
            MAX(searched_at) AS last_searched_at
       FROM search_query_log
      WHERE searched_at >= ?
      GROUP BY query_text
     HAVING MAX(result_count) <= ?
      ORDER BY search_count DESC, last_searched_at DESC, query_text
      LIMIT ${limit}`,
    [windowStart(windowDays), maxResults],
  );

  return rows.map((r) => ({
    query_text: r.query_text,
    search_count: Number(r.search_count),
    user_count: Number(r.user_count),
    best_result_count: Number(r.best_result_count),
    last_searched_at: r.last_searched_at,
  }));
}

/** Headline numbers for the same window — how much searching finds nothing. */
export async function getSearchSummary(
  tdb: TenantDb,
  windowDaysRaw?: unknown,
): Promise<SearchAnalyticsSummary> {
  const windowDays = normaliseWindowDays(windowDaysRaw);
  const row = await tdb.get<{
    total: string | number; zero: string | number; distinct_queries: string | number;
  }>(
    // SUM(CASE ...) rather than COUNT(*) FILTER (WHERE ...): the aggregate
    // FILTER clause is another construct the tenantDb parser cannot read, and
    // a portable CASE costs nothing here.
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN result_count = 0 THEN 1 ELSE 0 END) AS zero,
            COUNT(DISTINCT query_text) AS distinct_queries
       FROM search_query_log
      WHERE searched_at >= ?`,
    [windowStart(windowDays)],
  );
  const total = Number(row?.total ?? 0);
  const zero = Number(row?.zero ?? 0);
  return {
    window_days: windowDays,
    total_searches: total,
    zero_result_searches: zero,
    zero_result_rate: total === 0 ? 0 : Math.round((zero / total) * 1000) / 10,
    distinct_queries: Number(row?.distinct_queries ?? 0),
  };
}

/**
 * The most-run queries regardless of outcome.
 *
 * The counterpart the gap list needs to be read against: "oncology dosing
 * returned nothing twice" means something different when the tenant ran four
 * searches that month than when it ran four thousand.
 */
export async function getTopQueries(
  tdb: TenantDb,
  opts: { windowDays?: number; limit?: number } = {},
): Promise<ContentGapRow[]> {
  const windowDays = normaliseWindowDays(opts.windowDays);
  const limit = Number.isInteger(opts.limit) && opts.limit! > 0
    ? Math.min(500, opts.limit!)
    : 20;
  const rows = await tdb.all<{
    query_text: string; search_count: string | number; user_count: string | number;
    best_result_count: string | number; last_searched_at: string;
  }>(
    `SELECT query_text,
            COUNT(*) AS search_count,
            COUNT(DISTINCT user_id) AS user_count,
            MAX(result_count) AS best_result_count,
            MAX(searched_at) AS last_searched_at
       FROM search_query_log
      WHERE searched_at >= ?
      GROUP BY query_text
      ORDER BY search_count DESC, last_searched_at DESC, query_text
      LIMIT ${limit}`,
    [windowStart(windowDays)],
  );
  return rows.map((r) => ({
    query_text: r.query_text,
    search_count: Number(r.search_count),
    user_count: Number(r.user_count),
    best_result_count: Number(r.best_result_count),
    last_searched_at: r.last_searched_at,
  }));
}
