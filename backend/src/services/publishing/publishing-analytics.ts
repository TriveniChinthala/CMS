/**
 * Publishing analytics — what is in market, what is waiting, what is about to
 * fall out.
 *
 * ---------------------------------------------------------------------------
 * THE THREE QUESTIONS THIS ANSWERS, AND WHY THEY ARE DIFFERENT
 * ---------------------------------------------------------------------------
 *   1. WHAT IS IN MARKET — counts by status, channel and country. Backwards
 *      looking, and the one a compliance officer asks.
 *   2. WHAT IS APPROVED BUT NOT PUBLISHED — the pending queue. Forward looking,
 *      and the one that represents actual wasted work: material that went
 *      through a full MLR review and then sat in a drawer.
 *   3. WHAT IS ABOUT TO EXPIRE — the only one with a deadline attached.
 *
 * All three are grouped into ONE endpoint because they are one screen, and
 * three round trips to paint one dashboard is three chances for it to render
 * half-empty.
 *
 * ---------------------------------------------------------------------------
 * COUNT DISTINCT DOCUMENTS, NOT PUBLICATIONS, WHEREVER THE ANSWER IS ABOUT
 * MATERIAL
 * ---------------------------------------------------------------------------
 * publication_records is an event log: one document published to three channels
 * is three rows. "How much material is live?" is a question about DOCUMENTS and
 * "how many publications are live?" is a question about CHANNELS, and reporting
 * one as the other inflates every number on the page by the average channel
 * count. Each field below says which it is in its name.
 *
 * ---------------------------------------------------------------------------
 * NO `--` COMMENTS IN ANY SQL STRING HERE
 * ---------------------------------------------------------------------------
 * tenantDb's prepareSql converts `?` to `$n` before parsing and its comment
 * handling swallows the rest of the statement, so a placeholder after a `--`
 * line never gets converted and the whole query is refused as unparseable.
 * Explanations live in TypeScript comments outside the template literals.
 */

import type { TenantDb } from "../../db/pg/tenantDb.js";

export interface PublishingSummary {
  /** Publications, not documents — this is a channel count. */
  total_published: number;
  active: number;
  scheduled: number;
  expired: number;
  recalled: number;
  failed: number;
  published_this_week: number;
  published_this_month: number;
  /** Distinct DOCUMENTS with at least one live publication. */
  documents_live: number;
  /** Distinct CHANNELS carrying at least one live publication. */
  channels_live: number;
}

export interface ChannelBreakdown {
  channel_id: number;
  channel_code: string;
  channel_name: string;
  channel_type: string;
  total: number;
  active: number;
  recalled: number;
  expired: number;
}

export interface CountryBreakdown {
  country_code: string;
  total: number;
  active: number;
}

export interface PendingDocument {
  document_id: number;
  document_number: string;
  title: string;
  brand_name: string | null;
  content_type: string | null;
  approved_at: string | null;
  approval_code: string | null;
  expires_at: string | null;
  days_since_approval: number | null;
  /** An Approved Email's review document: it is published to the CRM from CRM Publishing, not the generic publisher. */
  is_crm_email: boolean;
}

export interface ExpiringPublication {
  publication_id: number;
  document_id: number;
  document_number: string;
  title: string;
  channel_name: string;
  expires_at: string;
  days_remaining: number;
}

export interface RecentPublication {
  publication_id: number;
  document_id: number;
  document_number: string;
  title: string;
  channel_name: string;
  status: string;
  published_at: string | null;
  published_by_name: string | null;
}

export interface RecentRecall {
  publication_id: number;
  document_id: number;
  document_number: string;
  title: string;
  channel_name: string;
  recall_reason: string | null;
  recalled_at: string | null;
  recalled_by_name: string | null;
}

export interface CalendarEntry {
  date: string;
  document_id: number;
  document_number: string;
  channel_name: string;
  kind: "published" | "scheduled" | "expiring";
}

export interface PublishingDashboard {
  summary: PublishingSummary;
  by_channel: ChannelBreakdown[];
  by_country: CountryBreakdown[];
  pending_queue: PendingDocument[];
  expiring_soon: ExpiringPublication[];
  recent_publications: RecentPublication[];
  recent_recalls: RecentRecall[];
  calendar: CalendarEntry[];
}

export const EXPIRING_SOON_DAYS = 30;
export const PENDING_QUEUE_LIMIT = 50;
export const RECENT_LIMIT = 10;

export async function getPublishingSummary(tdb: TenantDb): Promise<PublishingSummary> {
  const row = await tdb.get<PublishingSummary>(
    `SELECT
       COUNT(*)::int AS total_published,
       COUNT(*) FILTER (WHERE p.status = 'active')::int AS active,
       COUNT(*) FILTER (WHERE p.status = 'scheduled')::int AS scheduled,
       COUNT(*) FILTER (WHERE p.status = 'expired')::int AS expired,
       COUNT(*) FILTER (WHERE p.status = 'recalled')::int AS recalled,
       COUNT(*) FILTER (WHERE p.status = 'failed')::int AS failed,
       COUNT(*) FILTER (WHERE p.published_at >= NOW() - INTERVAL '7 days')::int
         AS published_this_week,
       COUNT(*) FILTER (WHERE p.published_at >= NOW() - INTERVAL '30 days')::int
         AS published_this_month,
       COUNT(DISTINCT p.document_id) FILTER (WHERE p.status = 'active')::int
         AS documents_live,
       COUNT(DISTINCT p.channel_id) FILTER (WHERE p.status = 'active')::int
         AS channels_live
     FROM publication_records p`,
  );
  return row ?? {
    total_published: 0, active: 0, scheduled: 0, expired: 0, recalled: 0, failed: 0,
    published_this_week: 0, published_this_month: 0, documents_live: 0, channels_live: 0,
  };
}

/**
 * Every channel, including the ones with nothing on them.
 *
 * A LEFT JOIN from publishing_channels rather than a GROUP BY over
 * publication_records, because "we have never published to the brand portal" is
 * exactly the finding this chart exists to surface, and a grouped query over
 * the log cannot show a zero.
 */
export async function getChannelBreakdown(tdb: TenantDb): Promise<ChannelBreakdown[]> {
  return tdb.all<ChannelBreakdown>(
    `SELECT c.id AS channel_id, c.channel_code, c.channel_name, c.channel_type,
            COUNT(p.id)::int AS total,
            COUNT(p.id) FILTER (WHERE p.status = 'active')::int AS active,
            COUNT(p.id) FILTER (WHERE p.status = 'recalled')::int AS recalled,
            COUNT(p.id) FILTER (WHERE p.status = 'expired')::int AS expired
       FROM publishing_channels c
       LEFT JOIN publication_records p ON p.channel_id = c.id
      WHERE c.is_active = true
      GROUP BY c.id, c.channel_code, c.channel_name, c.channel_type, c.sort_order
      ORDER BY c.sort_order, c.id`,
  );
}

/**
 * Publications per market.
 *
 * target_countries is a jsonb ARRAY, so a row contributes to every country it
 * names. A publication to three markets is genuinely three facts about three
 * markets, and counting it once against its first country would under-report
 * every secondary one — which is usually the market a compliance question is
 * actually about.
 *
 * AGGREGATED IN TYPESCRIPT, not with a lateral unnest, and that is a real
 * constraint rather than a preference: tenantDb rewrites every statement
 * through node-sql-parser to inject the tenant predicate, and that parser drops
 * the column alias on
 * `CROSS JOIN LATERAL jsonb_array_elements_text(...) AS country(code)` — the
 * rewritten SQL then fails with "missing FROM-clause entry for table country".
 * The alternative is the raw-Db escape hatch with a hand-written tenant
 * predicate (services/documentSearch.ts's shape), and that is the wrong trade
 * for a dashboard count: this way the query stays fail-closed inside the
 * wrapper, and the row count is one tenant's publications, which is small.
 */
export async function getCountryBreakdown(tdb: TenantDb): Promise<CountryBreakdown[]> {
  const rows = await tdb.all<{ status: string; target_countries: unknown }>(
    "SELECT status, target_countries FROM publication_records",
  );
  const byCountry = new Map<string, CountryBreakdown>();
  for (const r of rows) {
    const raw = r.target_countries;
    const codes = Array.isArray(raw)
      ? raw.filter((x): x is string => typeof x === "string")
      : typeof raw === "string"
        ? (() => {
            try {
              const parsed: unknown = JSON.parse(raw);
              return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
            } catch { return []; }
          })()
        : [];
    for (const code of codes) {
      const entry = byCountry.get(code) ?? { country_code: code, total: 0, active: 0 };
      entry.total += 1;
      if (r.status === "active") entry.active += 1;
      byCountry.set(code, entry);
    }
  }
  return [...byCountry.values()].sort(
    (a, b) => b.total - a.total || a.country_code.localeCompare(b.country_code),
  );
}

/**
 * Approved documents with NO live publication.
 *
 * This is the number that represents wasted work: material that went through a
 * full MLR cycle and then never reached anybody. `NOT EXISTS` over active and
 * scheduled — a document with a scheduled publication is not pending, it is
 * booked, and listing it here would make the queue permanently non-empty.
 *
 * Recalled and expired publications do NOT count as "published" for this
 * purpose, deliberately: a document whose only publication was recalled is
 * back to being approved-and-not-in-market, which is exactly what this queue is
 * for.
 */
export async function getPendingQueue(
  tdb: TenantDb, limit = PENDING_QUEUE_LIMIT,
): Promise<PendingDocument[]> {
  return tdb.all<PendingDocument>(
    `SELECT d.id AS document_id, d.document_number, d.title,
            b.name AS brand_name,
            ct.type_label AS content_type,
            d.approved_at,
            ac.code AS approval_code,
            CAST(ac.expiry_date AS text) AS expires_at,
            CASE WHEN d.approved_at IS NULL THEN NULL
                 ELSE EXTRACT(DAY FROM (NOW() - CAST(d.approved_at AS timestamptz)))::int
            END AS days_since_approval,
            EXISTS (SELECT 1 FROM crm_email_template_lifecycle l WHERE l.document_id = d.id) AS is_crm_email
       FROM documents d
       JOIN stages s ON s.id = d.current_stage_id
       LEFT JOIN brands b ON b.id = d.brand_id
       LEFT JOIN content_taxonomy ct ON ct.id = d.document_type_id
       LEFT JOIN LATERAL (
         SELECT code, expiry_date FROM approval_codes
          WHERE document_id = d.id
          ORDER BY issued_at DESC, id DESC LIMIT 1
       ) ac ON true
      WHERE s.issues_approval_code = 1
        AND d.is_disabled = 0
        AND d.superseded_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM publication_records p
           WHERE p.document_id = d.id AND p.status IN ('active', 'scheduled')
        )
      ORDER BY d.approved_at DESC NULLS LAST, d.id DESC
      LIMIT ?`,
    [limit],
  );
}

export async function getExpiringSoon(
  tdb: TenantDb, days = EXPIRING_SOON_DAYS,
): Promise<ExpiringPublication[]> {
  return tdb.all<ExpiringPublication>(
    `SELECT p.id AS publication_id, p.document_id,
            d.document_number, d.title,
            c.channel_name,
            CAST(p.expires_at AS text) AS expires_at,
            EXTRACT(DAY FROM (p.expires_at - NOW()))::int AS days_remaining
       FROM publication_records p
       JOIN documents d ON d.id = p.document_id
       JOIN publishing_channels c ON c.id = p.channel_id
      WHERE p.status = 'active'
        AND p.expires_at IS NOT NULL
        AND p.expires_at > NOW()
        AND p.expires_at <= NOW() + (? * INTERVAL '1 day')
      ORDER BY p.expires_at
      LIMIT 100`,
    [days],
  );
}

export async function getRecentPublications(
  tdb: TenantDb, limit = RECENT_LIMIT,
): Promise<RecentPublication[]> {
  return tdb.all<RecentPublication>(
    `SELECT p.id AS publication_id, p.document_id, p.status,
            d.document_number, d.title,
            c.channel_name,
            CAST(p.published_at AS text) AS published_at,
            u.name AS published_by_name
       FROM publication_records p
       JOIN documents d ON d.id = p.document_id
       JOIN publishing_channels c ON c.id = p.channel_id
       LEFT JOIN users u ON u.id = p.published_by
      ORDER BY COALESCE(p.published_at, p.scheduled_at, p.created_at) DESC, p.id DESC
      LIMIT ?`,
    [limit],
  );
}

export async function getRecentRecalls(
  tdb: TenantDb, limit = RECENT_LIMIT,
): Promise<RecentRecall[]> {
  return tdb.all<RecentRecall>(
    `SELECT p.id AS publication_id, p.document_id, p.recall_reason,
            d.document_number, d.title,
            c.channel_name,
            CAST(p.recalled_at AS text) AS recalled_at,
            u.name AS recalled_by_name
       FROM publication_records p
       JOIN documents d ON d.id = p.document_id
       JOIN publishing_channels c ON c.id = p.channel_id
       LEFT JOIN users u ON u.id = p.recalled_by
      WHERE p.status = 'recalled'
      ORDER BY p.recalled_at DESC NULLS LAST, p.id DESC
      LIMIT ?`,
    [limit],
  );
}

/**
 * Dots for a month view: what went out, what is booked, what falls out.
 *
 * One row per (publication, kind), so a publication that was published in the
 * window AND expires in it appears twice — which is right, because they are two
 * different days with two different meanings.
 */
export async function getPublishingCalendar(
  tdb: TenantDb, monthStart: string, monthEnd: string,
): Promise<CalendarEntry[]> {
  const published = await tdb.all<CalendarEntry>(
    `SELECT to_char(p.published_at, 'YYYY-MM-DD') AS date,
            p.document_id, d.document_number, c.channel_name,
            'published' AS kind
       FROM publication_records p
       JOIN documents d ON d.id = p.document_id
       JOIN publishing_channels c ON c.id = p.channel_id
      WHERE p.published_at >= CAST(? AS timestamptz)
        AND p.published_at < CAST(? AS timestamptz)`,
    [monthStart, monthEnd],
  );
  const scheduled = await tdb.all<CalendarEntry>(
    `SELECT to_char(p.scheduled_at, 'YYYY-MM-DD') AS date,
            p.document_id, d.document_number, c.channel_name,
            'scheduled' AS kind
       FROM publication_records p
       JOIN documents d ON d.id = p.document_id
       JOIN publishing_channels c ON c.id = p.channel_id
      WHERE p.status = 'scheduled'
        AND p.scheduled_at >= CAST(? AS timestamptz)
        AND p.scheduled_at < CAST(? AS timestamptz)`,
    [monthStart, monthEnd],
  );
  const expiring = await tdb.all<CalendarEntry>(
    `SELECT to_char(p.expires_at, 'YYYY-MM-DD') AS date,
            p.document_id, d.document_number, c.channel_name,
            'expiring' AS kind
       FROM publication_records p
       JOIN documents d ON d.id = p.document_id
       JOIN publishing_channels c ON c.id = p.channel_id
      WHERE p.status = 'active'
        AND p.expires_at >= CAST(? AS timestamptz)
        AND p.expires_at < CAST(? AS timestamptz)`,
    [monthStart, monthEnd],
  );
  return [...published, ...scheduled, ...expiring];
}

/** The whole dashboard in one round trip — see the module header. */
export async function getPublishingDashboard(
  tdb: TenantDb,
  opts: { monthStart?: string; monthEnd?: string } = {},
): Promise<PublishingDashboard> {
  const now = new Date();
  const start = opts.monthStart
    ?? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const end = opts.monthEnd
    ?? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();

  const [
    summary, by_channel, by_country, pending_queue,
    expiring_soon, recent_publications, recent_recalls, calendar,
  ] = await Promise.all([
    getPublishingSummary(tdb),
    getChannelBreakdown(tdb),
    getCountryBreakdown(tdb),
    getPendingQueue(tdb),
    getExpiringSoon(tdb),
    getRecentPublications(tdb),
    getRecentRecalls(tdb),
    getPublishingCalendar(tdb, start, end),
  ]);

  return {
    summary, by_channel, by_country, pending_queue,
    expiring_soon, recent_publications, recent_recalls, calendar,
  };
}

/**
 * The Insights "Publishing Pipeline" widget (feature 10).
 *
 * Deliberately a SEPARATE, much cheaper query than the dashboard: the Insights
 * page loads for every user on every visit and must not pay for the pending
 * queue's LATERAL join and the calendar's three scans to render five numbers.
 */
export interface PublishingPipelineWidget {
  ready_to_publish: number;
  active_publications: number;
  live_channels: number;
  scheduled: number;
  expiring_30d: number;
  recalled_30d: number;
  by_channel: Array<{ channel_name: string; active: number }>;
}

export async function getPublishingPipeline(
  tdb: TenantDb,
): Promise<PublishingPipelineWidget> {
  const counts = await tdb.get<{
    active_publications: number; live_channels: number; scheduled: number;
    expiring_30d: number; recalled_30d: number;
  }>(
    `SELECT
       COUNT(*) FILTER (WHERE p.status = 'active')::int AS active_publications,
       COUNT(DISTINCT p.channel_id) FILTER (WHERE p.status = 'active')::int AS live_channels,
       COUNT(*) FILTER (WHERE p.status = 'scheduled')::int AS scheduled,
       COUNT(*) FILTER (
         WHERE p.status = 'active' AND p.expires_at IS NOT NULL
           AND p.expires_at > NOW() AND p.expires_at <= NOW() + INTERVAL '30 days'
       )::int AS expiring_30d,
       COUNT(*) FILTER (
         WHERE p.status = 'recalled' AND p.recalled_at >= NOW() - INTERVAL '30 days'
       )::int AS recalled_30d
     FROM publication_records p`,
  );

  const ready = await tdb.get<{ n: number }>(
    `SELECT COUNT(*)::int AS n
       FROM documents d
       JOIN stages s ON s.id = d.current_stage_id
      WHERE s.issues_approval_code = 1
        AND d.is_disabled = 0
        AND d.superseded_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM publication_records p
           WHERE p.document_id = d.id AND p.status IN ('active', 'scheduled')
        )`,
  );

  const byChannel = await tdb.all<{ channel_name: string; active: number }>(
    `SELECT c.channel_name, COUNT(p.id)::int AS active
       FROM publishing_channels c
       LEFT JOIN publication_records p
              ON p.channel_id = c.id AND p.status = 'active'
      WHERE c.is_active = true
      GROUP BY c.channel_name, c.sort_order
      ORDER BY c.sort_order`,
  );

  return {
    ready_to_publish: ready?.n ?? 0,
    active_publications: counts?.active_publications ?? 0,
    live_channels: counts?.live_channels ?? 0,
    scheduled: counts?.scheduled ?? 0,
    expiring_30d: counts?.expiring_30d ?? 0,
    recalled_30d: counts?.recalled_30d ?? 0,
    by_channel: byChannel,
  };
}
