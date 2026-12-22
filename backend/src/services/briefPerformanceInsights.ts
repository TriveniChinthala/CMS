/**
 * Performance-informed briefs (F3).
 *
 * "Similar content we've published before performed like this" — shown on the
 * brief wizard's messages step so an author writes with evidence rather than
 * from memory.
 *
 * ---------------------------------------------------------------------------
 * THE MOST IMPORTANT BEHAVIOUR HERE IS REFUSING TO ANSWER
 * ---------------------------------------------------------------------------
 * Engagement data in this system is sparse: distribution_tracking rows only
 * exist for material that was actually published through a tracked channel and
 * actually opened. An open rate computed from two sends is not an insight, it is
 * noise that will be read as one — and a pharmaceutical marketer making a
 * messaging decision on a spurious 100% open rate is worse off than one told
 * "we don't know yet".
 *
 * So there is a hard floor (MIN_PUBLICATIONS_FOR_RATES) below which this returns
 * `has_enough_data: false` and NO rates at all. The counts are still returned,
 * because "we have published three of these" is true and useful; the derived
 * percentages are not.
 *
 * ---------------------------------------------------------------------------
 * WHAT COUNTS AS AN "OPEN RATE" HERE
 * ---------------------------------------------------------------------------
 * distribution_tracking records per-recipient ACTIONS ('sent', 'opened',
 * 'clicked', …), not a denominator. The rate is therefore distinct openers over
 * distinct recipients that were sent to, computed per publication and then
 * averaged across publications — NOT total opens over total sends, which a
 * single heavily-forwarded email would dominate. Recipients are counted
 * distinctly because one person opening an email four times is one reader.
 */

import type { TenantDb } from "../db/pg/tenantDb.js";
import { canonicalCountrySql } from "../lib/countryCodes.js";

/** Below this many tracked publications, no rates are reported. */
export const MIN_PUBLICATIONS_FOR_RATES = 3;
/** Below this many sent recipients, a publication's own rate is not computed. */
export const MIN_RECIPIENTS_FOR_RATE = 5;

export interface PerformanceInsightsQuery {
  brandId?: number | null;
  /** content_taxonomy id, matching documents.document_type_id. */
  contentTypeId?: number | null;
  /** Free text, matched against the document's target country / audience hints. */
  countryCode?: string | null;
}

export interface TopPerformer {
  document_id: number;
  document_title: string;
  document_number: string;
  open_rate: number;
  click_rate: number;
  recipients: number;
}

export interface PerformanceInsights {
  has_enough_data: boolean;
  /** Why not, when has_enough_data is false — shown verbatim in the UI. */
  message: string | null;
  similar_content_count: number;
  published_count: number;
  tracked_publication_count: number;
  avg_open_rate: number | null;
  avg_click_rate: number | null;
  top_performing: TopPerformer | null;
  /** Everything with a computable rate, best first. */
  performers: TopPerformer[];
}

interface PerPublicationRow {
  publication_id: number;
  document_id: number;
  document_title: string;
  document_number: string;
  sent_recipients: number;
  opened_recipients: number;
  clicked_recipients: number;
}

export async function getPerformanceInsights(
  tdb: TenantDb, query: PerformanceInsightsQuery,
): Promise<PerformanceInsights> {
  const where: string[] = ["d.is_disabled = 0"];
  const params: unknown[] = [];
  if (query.brandId != null) { where.push("d.brand_id = ?"); params.push(query.brandId); }
  if (query.contentTypeId != null) { where.push("d.document_type_id = ?"); params.push(query.contentTypeId); }
  // M13 — either spelling of the country (IN / IND) matches.
  if (query.countryCode) {
    where.push(`${canonicalCountrySql("d.target_country")} = ${canonicalCountrySql("?")}`);
    params.push(query.countryCode);
  }
  const clause = `WHERE ${where.join(" AND ")}`;

  // How many comparable documents exist at all, published or not.
  const similar = await tdb.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM documents d ${clause}`, params,
  );
  const similarCount = Number(similar?.n ?? 0);

  // How many of those are live. publication_records.status = 'active' is the
  // "in market now" state this system uses.
  const published = await tdb.get<{ n: number }>(
    `SELECT COUNT(DISTINCT pr.id) AS n
       FROM publication_records pr
       JOIN documents d ON d.id = pr.document_id
      ${clause} AND pr.status = 'active'`,
    params,
  );
  const publishedCount = Number(published?.n ?? 0);

  // Per publication: distinct recipients sent to, opened, clicked. DISTINCT on
  // recipient_id because one person opening four times is one reader; COALESCE
  // to recipient_name then the row id so a channel that records no stable
  // recipient id still counts each row once rather than collapsing to one.
  const rows = await tdb.all<PerPublicationRow>(
    `SELECT pr.id AS publication_id,
            d.id AS document_id, d.title AS document_title, d.document_number,
            COUNT(DISTINCT CASE WHEN dt.action = 'sent'
                  THEN COALESCE(dt.recipient_id, dt.recipient_name, CAST(dt.id AS text)) END) AS sent_recipients,
            COUNT(DISTINCT CASE WHEN dt.action = 'opened'
                  THEN COALESCE(dt.recipient_id, dt.recipient_name, CAST(dt.id AS text)) END) AS opened_recipients,
            COUNT(DISTINCT CASE WHEN dt.action = 'clicked'
                  THEN COALESCE(dt.recipient_id, dt.recipient_name, CAST(dt.id AS text)) END) AS clicked_recipients
       FROM publication_records pr
       JOIN documents d ON d.id = pr.document_id
       JOIN distribution_tracking dt ON dt.publication_id = pr.id
      ${clause} AND pr.status = 'active'
      GROUP BY pr.id, d.id, d.title, d.document_number`,
    params,
  );

  const performers: TopPerformer[] = [];
  for (const r of rows) {
    const sent = Number(r.sent_recipients);
    if (sent < MIN_RECIPIENTS_FOR_RATE) continue;
    performers.push({
      document_id: r.document_id,
      document_title: r.document_title,
      document_number: r.document_number,
      recipients: sent,
      open_rate: Number((Number(r.opened_recipients) / sent).toFixed(4)),
      click_rate: Number((Number(r.clicked_recipients) / sent).toFixed(4)),
    });
  }
  performers.sort((a, b) => b.open_rate - a.open_rate);

  if (performers.length < MIN_PUBLICATIONS_FOR_RATES) {
    return {
      has_enough_data: false,
      message: similarCount === 0
        ? "No comparable material has been created for this brand and content type yet, so there is nothing to compare against."
        : `Found ${similarCount} comparable ${similarCount === 1 ? "piece" : "pieces"} of content, but only ` +
          `${performers.length} of ${publishedCount} published ${publishedCount === 1 ? "record" : "records"} has enough tracked ` +
          `engagement to measure. Rates are withheld until at least ${MIN_PUBLICATIONS_FOR_RATES} do — ` +
          "a percentage from this little data would be misleading rather than useful.",
      similar_content_count: similarCount,
      published_count: publishedCount,
      tracked_publication_count: performers.length,
      avg_open_rate: null,
      avg_click_rate: null,
      top_performing: null,
      performers: [],
    };
  }

  // Mean of the per-publication rates, not total opens over total sends: the
  // latter lets one large send decide the answer for every other piece.
  const avg = (pick: (p: TopPerformer) => number) =>
    Number((performers.reduce((sum, p) => sum + pick(p), 0) / performers.length).toFixed(4));

  return {
    has_enough_data: true,
    message: null,
    similar_content_count: similarCount,
    published_count: publishedCount,
    tracked_publication_count: performers.length,
    avg_open_rate: avg((p) => p.open_rate),
    avg_click_rate: avg((p) => p.click_rate),
    top_performing: performers[0] ?? null,
    performers,
  };
}
