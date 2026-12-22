/**
 * Distribution tracking — what happened to material after it left the building.
 *
 * ---------------------------------------------------------------------------
 * THE TENANT COMES FROM THE PUBLICATION, NEVER FROM THE REQUEST
 * ---------------------------------------------------------------------------
 * This is the only part of the publishing module with a PUBLIC, unauthenticated
 * entry point: an email tracking pixel is fetched by a mail client that has no
 * session and never will. So the usual protection — a tenant id from the
 * session, a tenantDb wrapper injecting a predicate — is not available on the
 * one path most exposed to the outside world.
 *
 * Every function here therefore resolves the tenant by READING THE PUBLICATION
 * ROW, and writes with a tenantDb built from THAT id. A caller cannot name a
 * tenant, and cannot write a tracking event into a tenant other than the one
 * that owns the publication they named. Forging another tenant's distribution
 * evidence is the attack this shape exists to make impossible.
 *
 * An unknown publication id is a silent no-op rather than an error. A pixel
 * that returns 404 tells whoever is probing which ids exist, and a tracking
 * endpoint that 500s on a stale link fills the error log with other people's
 * mail clients.
 *
 * ---------------------------------------------------------------------------
 * `opened` IS THE ONLY ACTION THAT ALSO UPDATES publication_recipients
 * ---------------------------------------------------------------------------
 * distribution_tracking is the event log — every open is a row, because "opened
 * four times" is a real and useful fact. publication_recipients.opened_at is
 * the FIRST open, because "has this person seen it at all" is the compliance
 * question and it wants one answer, not a count.
 */

import type { Db } from "../../db/pg/index.js";
import { getTenantDb } from "../../db/pg/tenantDb.js";
import { logger } from "../../lib/logger.js";

/**
 * The closed set of trackable actions.
 *
 * Closed because the analytics rollups below compute rates from named actions
 * — an open rate is opens over deliveries — and a free-text action would be
 * silently excluded from every metric while still filling the table. A caller
 * sending something unknown gets a 400 rather than a row nobody will ever
 * count.
 */
export const TRACKING_ACTIONS = [
  "delivered",
  "opened",
  "viewed",
  "downloaded",
  "presented",
  "clicked",
  "printed",
  "forwarded",
  "recalled",
] as const;
export type TrackingAction = (typeof TRACKING_ACTIONS)[number];

export function isTrackingAction(s: unknown): s is TrackingAction {
  return typeof s === "string" && (TRACKING_ACTIONS as readonly string[]).includes(s);
}

export interface TrackEventInput {
  action: TrackingAction;
  recipientType?: string | null;
  /** The EXTERNAL system's identifier — a device id, a CRM key, an opaque token. */
  recipientId?: string | null;
  recipientName?: string | null;
  countryCode?: string | null;
  durationSeconds?: number | null;
  deviceType?: string | null;
  metadata?: Record<string, unknown>;
}

export interface TrackResult {
  recorded: boolean;
  /** Absent when the publication did not exist — see the module header. */
  publicationId?: number;
}

interface PublicationOwner {
  id: number;
  tenant_id: number;
  channel_code: string;
}

/**
 * Resolve the publication and its OWNING TENANT with the raw handle.
 *
 * Deliberately un-scoped, and it is the one query in this module that has to
 * be: the caller has no session, so there is no tenant to scope to yet. It
 * reads exactly three columns and its result is what every subsequent write is
 * scoped BY — which is why nothing else here touches the raw handle.
 */
async function resolvePublication(
  db: Db, publicationId: number,
): Promise<PublicationOwner | null> {
  if (!Number.isInteger(publicationId) || publicationId <= 0) return null;
  try {
    const row = await db.get<PublicationOwner>(
      `SELECT p.id, p.tenant_id, c.channel_code
         FROM publication_records p
         JOIN publishing_channels c ON c.id = p.channel_id
        WHERE p.id = $1`,
      [publicationId],
    );
    return row ?? null;
  } catch (e) {
    logger.error(
      { err: (e as Error).message, publicationId },
      "tracking: publication lookup failed",
    );
    return null;
  }
}

/**
 * Record one distribution event.
 *
 * Never throws. This is called from a public endpoint that a mail client
 * retries, from a CLM app on a flaky tablet connection, and from a website tag;
 * none of those callers can do anything useful with an exception, and a tracking
 * failure must never break the thing being tracked.
 */
export async function trackDistributionEvent(
  db: Db,
  publicationId: number,
  input: TrackEventInput,
): Promise<TrackResult> {
  const publication = await resolvePublication(db, publicationId);
  if (!publication) return { recorded: false };

  const tdb = getTenantDb(db, publication.tenant_id);
  try {
    await tdb.run(
      `INSERT INTO distribution_tracking
         (publication_id, channel, recipient_type, recipient_id, recipient_name,
          country_code, action, duration_seconds, device_type, metadata)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        publication.id,
        publication.channel_code,
        input.recipientType ?? null,
        input.recipientId ?? null,
        input.recipientName ?? null,
        input.countryCode ?? null,
        input.action,
        Number.isInteger(input.durationSeconds) ? input.durationSeconds : null,
        input.deviceType ?? null,
        JSON.stringify(input.metadata ?? {}),
      ],
    );

    // The FIRST open, on the recipient row. The event log keeps every open;
    // this column answers "has this person seen it at all", which wants one
    // answer rather than a count. COALESCE so a later open never overwrites
    // the first.
    if (input.action === "opened" && input.recipientId) {
      const recipientId = Number(input.recipientId);
      if (Number.isInteger(recipientId) && recipientId > 0) {
        await tdb.run(
          `UPDATE publication_recipients
              SET opened_at = COALESCE(opened_at, NOW())
            WHERE publication_id = ? AND id = ?`,
          [publication.id, recipientId],
        );
      }
    }

    return { recorded: true, publicationId: publication.id };
  } catch (e) {
    logger.error(
      { err: (e as Error).message, publicationId, action: input.action },
      "tracking: event insert failed",
    );
    return { recorded: false, publicationId: publication.id };
  }
}

/**
 * Does this recipient belong to this publication?
 *
 * The pixel and click URLs carry both ids, and a mismatched pair means somebody
 * has edited the URL. Checked before anything is recorded, so a crafted link
 * cannot attribute an open to a prescriber who never received the message —
 * which would be fabricated distribution evidence in a regulated record.
 */
export async function recipientBelongsToPublication(
  db: Db, publicationId: number, recipientId: number,
): Promise<boolean> {
  const publication = await resolvePublication(db, publicationId);
  if (!publication) return false;
  if (!Number.isInteger(recipientId) || recipientId <= 0) return false;
  const tdb = getTenantDb(db, publication.tenant_id);
  try {
    const row = await tdb.get<{ n: number }>(
      "SELECT COUNT(*)::int AS n FROM publication_recipients WHERE publication_id = ? AND id = ?",
      [publicationId, recipientId],
    );
    return (row?.n ?? 0) > 0;
  } catch (e) {
    logger.error({ err: (e as Error).message, publicationId }, "tracking: recipient check failed");
    return false;
  }
}

// ---------------------------------------------------------------------------
// Redirect safety
// ---------------------------------------------------------------------------

/**
 * Is this redirect target safe to send a browser to?
 *
 * A click-tracking endpoint that redirects to whatever it is handed is an OPEN
 * REDIRECT, and an open redirect on a PHARMACEUTICAL COMPANY'S DOMAIN is worth
 * more to a phisher than most: a link that genuinely starts at the
 * manufacturer's own hostname is exactly what makes a fake HCP portal
 * convincing.
 *
 * Two things are allowed and nothing else:
 *
 *   1. A relative path beginning with a single `/` — same origin by
 *      construction. `//evil.example` is REJECTED, because a protocol-relative
 *      URL looks like a path and is not one; that single case is the most
 *      commonly missed open-redirect bug there is.
 *   2. An absolute http(s) URL whose host is on the tenant's allowlist.
 *
 * Everything else — javascript:, data:, a bare hostname, a backslash-obfuscated
 * `/\evil.example` — is refused, and the caller sends the visitor to the
 * publication instead of to a stranger.
 */
export function isSafeRedirect(raw: string, allowedHosts: string[]): boolean {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) return false;
  // Control characters and whitespace are used to smuggle a scheme past a
  // naive check ("java\nscript:").
  if (/[ -\s]/.test(raw)) return false;

  if (raw.startsWith("/")) {
    // Protocol-relative (`//host`) and the backslash variant browsers
    // normalise (`/\host`) are NOT relative paths.
    return !raw.startsWith("//") && !raw.startsWith("/\\");
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (allowedHosts.length === 0) return false;

  const host = url.hostname.toLowerCase();
  return allowedHosts.some((allowed) => {
    const a = allowed.trim().toLowerCase();
    if (a.length === 0) return false;
    // An entry allows the host itself and its subdomains, and the dot in the
    // suffix test is what stops "evil-example.com" matching "example.com".
    return host === a || host.endsWith(`.${a}`);
  });
}

/**
 * Hosts a click may redirect to, for one tenant.
 *
 * Read from the publishing channel's own `config.allowed_redirect_hosts` — the
 * website and portal channels are where an outbound link legitimately points,
 * and their configuration is already the place a tenant records their own
 * domains. An empty list means NO absolute redirects are permitted for that
 * tenant, which is the correct default: a tenant that has not named its domains
 * has not authorised any.
 */
export async function allowedRedirectHosts(
  db: Db, tenantId: number,
): Promise<string[]> {
  const tdb = getTenantDb(db, tenantId);
  try {
    const rows = await tdb.all<{ config: unknown }>(
      "SELECT config FROM publishing_channels WHERE is_active = true",
    );
    const hosts = new Set<string>();
    for (const r of rows) {
      const cfg = r.config && typeof r.config === "object" && !Array.isArray(r.config)
        ? r.config as Record<string, unknown>
        : {};
      const list = cfg.allowed_redirect_hosts;
      if (Array.isArray(list)) {
        for (const h of list) if (typeof h === "string" && h.trim()) hosts.add(h.trim());
      }
    }
    return [...hosts];
  } catch (e) {
    logger.error({ err: (e as Error).message, tenantId }, "tracking: redirect allowlist read failed");
    return [];
  }
}

/** The tenant that owns a publication, for the public endpoints' own use. */
export async function tenantForPublication(
  db: Db, publicationId: number,
): Promise<number | null> {
  return (await resolvePublication(db, publicationId))?.tenant_id ?? null;
}

// ---------------------------------------------------------------------------
// The 1x1 pixel
// ---------------------------------------------------------------------------

/**
 * A real, valid 1x1 transparent GIF — 43 bytes, the canonical one.
 *
 * A real image rather than a 204 or an empty body: several mail clients treat a
 * non-image response as a broken image and show a placeholder, which tells the
 * recipient they are being tracked in the most alarming way available.
 */
export const TRACKING_PIXEL = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  "base64",
);

// ---------------------------------------------------------------------------
// Engagement analytics
// ---------------------------------------------------------------------------

export interface EngagementTotals {
  deliveries: number;
  opens: number;
  clicks: number;
  views: number;
  downloads: number;
  open_rate: number;
  click_rate: number;
  avg_duration_seconds: number | null;
}

export interface ChannelEngagement extends EngagementTotals {
  channel: string;
}

export interface CountryEngagement extends EngagementTotals {
  country_code: string;
}

export interface DocumentEngagement extends EngagementTotals {
  document_id: number;
  document_number: string;
  title: string;
}

export interface TrendPoint {
  date: string;
  deliveries: number;
  opens: number;
  clicks: number;
}

export interface PerformanceReport {
  overall: EngagementTotals;
  by_channel: ChannelEngagement[];
  by_country: CountryEngagement[];
  by_document: DocumentEngagement[];
  engagement_trend: TrendPoint[];
}

interface RawCounts {
  deliveries: number;
  opens: number;
  clicks: number;
  views: number;
  downloads: number;
  total_duration: number | null;
  duration_events: number;
}

/**
 * Rates are OPENS OVER DELIVERIES, and both are counts of EVENTS.
 *
 * Stated because the alternative — unique recipients — is the other reasonable
 * reading and produces different numbers, and a report that silently switches
 * between them is unusable. Events is the right choice here because the same
 * publication genuinely reaches the same person more than once (a re-send, a
 * forwarded copy), and because `delivered` events are what
 * publication_recipients produces one of per person per publication anyway.
 *
 * Zero deliveries gives a rate of ZERO, not NaN and not 100%. An empty campaign
 * has not achieved a perfect open rate.
 */
function ratesFrom(c: RawCounts): EngagementTotals {
  return {
    deliveries: c.deliveries,
    opens: c.opens,
    clicks: c.clicks,
    views: c.views,
    downloads: c.downloads,
    open_rate: c.deliveries > 0 ? Number((c.opens / c.deliveries).toFixed(4)) : 0,
    click_rate: c.deliveries > 0 ? Number((c.clicks / c.deliveries).toFixed(4)) : 0,
    avg_duration_seconds: c.duration_events > 0 && c.total_duration != null
      ? Number((c.total_duration / c.duration_events).toFixed(1))
      : null,
  };
}

const COUNT_COLS = `
  COUNT(*) FILTER (WHERE t.action = 'delivered')::int AS deliveries,
  COUNT(*) FILTER (WHERE t.action = 'opened')::int AS opens,
  COUNT(*) FILTER (WHERE t.action = 'clicked')::int AS clicks,
  COUNT(*) FILTER (WHERE t.action IN ('viewed', 'presented'))::int AS views,
  COUNT(*) FILTER (WHERE t.action = 'downloaded')::int AS downloads,
  SUM(t.duration_seconds)::int AS total_duration,
  COUNT(*) FILTER (WHERE t.duration_seconds IS NOT NULL)::int AS duration_events`;

/**
 * Every engagement event the Publishing analytics count, in distribution_tracking's shape.
 *
 * Approved Emails are sent by reps from Salesforce or the iPad, not by the CMS, so their activity never lands in
 * distribution_tracking. It is in the CRM email tables instead, and is counted here (channel "approved_email", apart
 * from Head Office mass email) against the email version's
 * publication record (crmEmailPublication.ts, metadata.crm_email_lifecycle_id):
 *   - an email Salesforce reported as sent (crm_email_send_log, not a test send) → "delivered";
 *   - a recipient opening a document linked in that email (crm_email_view_events "open") → "clicked".
 * Email opens are tracked by Salesforce and not reported to the CMS, so they are not counted for these emails.
 */
const EVENTS_SQL = `
  SELECT publication_id, channel, country_code, action, action_at, duration_seconds
    FROM distribution_tracking
  UNION ALL
  SELECT p.id, 'approved_email', NULL, 'delivered', CAST(s.initiated_at || '+00' AS timestamptz), NULL
    FROM crm_email_send_log s
    JOIN publication_records p
      ON p.tenant_id = s.tenant_id AND p.metadata ->> 'crm_email_lifecycle_id' = CAST(s.lifecycle_id AS text)
   WHERE s.status = 'sent' AND COALESCE(s.is_test, 0) = 0
  UNION ALL
  SELECT p.id, 'approved_email', NULL, 'clicked', CAST(e.occurred_at || '+00' AS timestamptz), NULL
    FROM crm_email_view_events e
    JOIN crm_email_view_links v ON v.id = e.link_id AND v.tenant_id = e.tenant_id
    JOIN crm_email_send_log s ON s.tenant_id = v.tenant_id AND s.request_id = v.request_id
    JOIN publication_records p
      ON p.tenant_id = s.tenant_id AND p.metadata ->> 'crm_email_lifecycle_id' = CAST(s.lifecycle_id AS text)
   WHERE e.kind = 'open' AND COALESCE(s.is_test, 0) = 0`;

export interface PerformanceFilter {
  documentId?: number | null;
  channelId?: number | null;
  dateFrom?: string | null;
  dateTo?: string | null;
}

function buildWhere(filter: PerformanceFilter): { sql: string; params: unknown[] } {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.documentId) { where.push("p.document_id = ?"); params.push(filter.documentId); }
  if (filter.channelId) { where.push("p.channel_id = ?"); params.push(filter.channelId); }
  if (filter.dateFrom) { where.push("t.action_at >= CAST(? AS timestamptz)"); params.push(filter.dateFrom); }
  if (filter.dateTo) { where.push("t.action_at <= CAST(? AS timestamptz)"); params.push(filter.dateTo); }
  return { sql: where.length > 0 ? `WHERE ${where.join(" AND ")}` : "", params };
}

export async function getPerformanceReport(
  tdb: import("../../db/pg/tenantDb.js").TenantDb,
  filter: PerformanceFilter = {},
): Promise<PerformanceReport> {
  const { sql: whereSql, params } = buildWhere(filter);

  const overall = await tdb.get<RawCounts>(
    `SELECT ${COUNT_COLS}
       FROM (${EVENTS_SQL}) t
       JOIN publication_records p ON p.id = t.publication_id
     ${whereSql}`,
    params,
  );

  const byChannel = await tdb.all<RawCounts & { channel: string }>(
    `SELECT t.channel, ${COUNT_COLS}
       FROM (${EVENTS_SQL}) t
       JOIN publication_records p ON p.id = t.publication_id
     ${whereSql}
      GROUP BY t.channel
      ORDER BY 2 DESC`,
    params,
  );

  const byCountry = await tdb.all<RawCounts & { country_code: string }>(
    `SELECT t.country_code, ${COUNT_COLS}
       FROM (${EVENTS_SQL}) t
       JOIN publication_records p ON p.id = t.publication_id
     ${whereSql}${whereSql ? " AND" : " WHERE"} t.country_code IS NOT NULL
      GROUP BY t.country_code
      ORDER BY 2 DESC`,
    params,
  );

  const byDocument = await tdb.all<RawCounts & {
    document_id: number; document_number: string; title: string;
  }>(
    `SELECT p.document_id, d.document_number, d.title, ${COUNT_COLS}
       FROM (${EVENTS_SQL}) t
       JOIN publication_records p ON p.id = t.publication_id
       JOIN documents d ON d.id = p.document_id
     ${whereSql}
      GROUP BY p.document_id, d.document_number, d.title
      ORDER BY 4 DESC
      LIMIT 25`,
    params,
  );

  const trend = await tdb.all<TrendPoint>(
    `SELECT to_char(date_trunc('day', t.action_at), 'YYYY-MM-DD') AS date,
            COUNT(*) FILTER (WHERE t.action = 'delivered')::int AS deliveries,
            COUNT(*) FILTER (WHERE t.action = 'opened')::int AS opens,
            COUNT(*) FILTER (WHERE t.action = 'clicked')::int AS clicks
       FROM (${EVENTS_SQL}) t
       JOIN publication_records p ON p.id = t.publication_id
     ${whereSql}
      GROUP BY 1
      ORDER BY 1`,
    params,
  );

  const empty: RawCounts = {
    deliveries: 0, opens: 0, clicks: 0, views: 0, downloads: 0,
    total_duration: null, duration_events: 0,
  };

  return {
    overall: ratesFrom(overall ?? empty),
    by_channel: byChannel.map((r) => ({ channel: r.channel, ...ratesFrom(r) })),
    by_country: byCountry.map((r) => ({ country_code: r.country_code, ...ratesFrom(r) })),
    by_document: byDocument.map((r) => ({
      document_id: r.document_id,
      document_number: r.document_number,
      title: r.title,
      ...ratesFrom(r),
    })),
    engagement_trend: trend,
  };
}

export interface RecipientEngagement {
  recipient_id: number | null;
  recipient_name: string | null;
  recipient_email: string | null;
  delivery_status: string;
  delivered_at: string | null;
  opened_at: string | null;
}

export interface DocumentEngagementDetail {
  overall: EngagementTotals;
  by_channel: ChannelEngagement[];
  by_publication: Array<{
    publication_id: number;
    channel_name: string;
    status: string;
    recipients: RecipientEngagement[];
  } & EngagementTotals>;
}

/** Per-channel and per-recipient detail for ONE document. */
export async function getDocumentEngagement(
  tdb: import("../../db/pg/tenantDb.js").TenantDb,
  documentId: number,
): Promise<DocumentEngagementDetail> {
  const report = await getPerformanceReport(tdb, { documentId });

  const publications = await tdb.all<RawCounts & {
    publication_id: number; channel_name: string; status: string;
  }>(
    `SELECT p.id AS publication_id, c.channel_name, p.status, ${COUNT_COLS}
       FROM publication_records p
       JOIN publishing_channels c ON c.id = p.channel_id
       LEFT JOIN (${EVENTS_SQL}) t ON t.publication_id = p.id
      WHERE p.document_id = ?
      GROUP BY p.id, c.channel_name, p.status
      ORDER BY p.id DESC`,
    [documentId],
  );

  const byPublication = [];
  for (const p of publications) {
    const recipients = await tdb.all<RecipientEngagement>(
      `SELECT id AS recipient_id, recipient_name, recipient_email,
              delivery_status,
              CAST(delivered_at AS text) AS delivered_at,
              CAST(opened_at AS text) AS opened_at
         FROM publication_recipients
        WHERE publication_id = ?
        ORDER BY recipient_name, id`,
      [p.publication_id],
    );
    byPublication.push({
      publication_id: p.publication_id,
      channel_name: p.channel_name,
      status: p.status,
      recipients,
      ...ratesFrom(p),
    });
  }

  return {
    overall: report.overall,
    by_channel: report.by_channel,
    by_publication: byPublication,
  };
}
