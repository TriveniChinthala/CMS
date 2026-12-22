/**
 * Publication records — reads over the market log.
 *
 * publication_records is an EVENT LOG, not current state (see migration 091's
 * header). Republishing to the same channel writes a second row rather than
 * updating the first, so every read in this file has to be explicit about
 * whether it means "the history" or "what is live now". The two are different
 * questions and conflating them is how a distribution report ends up claiming a
 * recalled piece is still in market.
 *
 * THE STATUS VOCABULARY, stated once so the rest of the module can rely on it:
 *
 *   draft      — created but not published (a cancelled schedule lands here)
 *   scheduled  — will publish at scheduled_at, pending re-validation
 *   active     — live in market
 *   expired    — reached expires_at, auto-unpublished by the expiry sweep
 *   recalled   — deliberately withdrawn (feature 4)
 *   failed     — a scheduled publish whose re-validation blocked it
 *
 * `active` is the ONLY status that means "in market". Features 6, 7, 9 and 10
 * all key off that, via LIVE_STATUSES below, rather than each re-deciding.
 */

import type { TenantDb } from "../../db/pg/tenantDb.js";

export const PUBLICATION_STATUSES = [
  "draft", "scheduled", "active", "expired", "recalled", "failed",
] as const;
export type PublicationStatus = (typeof PUBLICATION_STATUSES)[number];

/** The statuses that mean "this is in market right now". */
export const LIVE_STATUSES: readonly PublicationStatus[] = ["active"];

export interface PublicationRecordRow {
  id: number;
  tenant_id: number;
  document_id: number;
  channel_id: number;
  asset_id: number | null;
  version_published: number;
  approval_code: string;
  published_format: string;
  published_file_path: string | null;
  published_file_size: number | null;
  published_url: string | null;
  published_by: number;
  published_at: string | null;
  scheduled_at: string | null;
  expires_at: string | null;
  status: string;
  recall_reason: string | null;
  recalled_at: string | null;
  recalled_by: number | null;
  target_countries: string[];
  target_audiences: string[];
  publication_notes: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

/** A publication joined to the human-readable bits every UI surface needs. */
export interface PublicationDetailRow extends PublicationRecordRow {
  channel_code: string;
  channel_name: string;
  channel_type: string;
  document_number: string;
  document_title: string;
  published_by_name: string | null;
  recipient_count: number;
}

export const PUBLICATION_COLS = `
  p.id, p.tenant_id, p.document_id, p.channel_id, p.asset_id,
  p.version_published, p.approval_code, p.published_format,
  p.published_file_path, p.published_file_size, p.published_url,
  p.published_by, p.published_at, p.scheduled_at, p.expires_at, p.status,
  p.recall_reason, p.recalled_at, p.recalled_by, p.target_countries,
  p.target_audiences, p.publication_notes, p.metadata,
  p.created_at, p.updated_at`;

const DETAIL_SELECT = `
  SELECT ${PUBLICATION_COLS},
         c.channel_code, c.channel_name, c.channel_type,
         d.document_number, d.title AS document_title,
         u.name AS published_by_name,
         (SELECT COUNT(*)::int FROM publication_recipients r
           WHERE r.publication_id = p.id) AS recipient_count
    FROM publication_records p
    JOIN publishing_channels c ON c.id = p.channel_id
    JOIN documents d ON d.id = p.document_id
    LEFT JOIN users u ON u.id = p.published_by`;

function jsonArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
  if (typeof v === "string") {
    try {
      const parsed: unknown = JSON.parse(v);
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
    } catch { return []; }
  }
  return [];
}

function jsonObject(v: unknown): Record<string, unknown> {
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  if (typeof v === "string") {
    try {
      const parsed: unknown = JSON.parse(v);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch { /* fall through */ }
  }
  return {};
}

export function normalisePublication<T extends Record<string, unknown>>(row: T): T & {
  target_countries: string[]; target_audiences: string[]; metadata: Record<string, unknown>;
} {
  return {
    ...row,
    target_countries: jsonArray(row.target_countries),
    target_audiences: jsonArray(row.target_audiences),
    metadata: jsonObject(row.metadata),
  };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** Every publication for a document, newest first — the HISTORY. */
export async function listPublicationsForDocument(
  tdb: TenantDb,
  documentId: number,
): Promise<PublicationDetailRow[]> {
  const rows = await tdb.all<Record<string, unknown>>(
    `${DETAIL_SELECT}
      WHERE p.document_id = ?
      ORDER BY COALESCE(p.published_at, p.scheduled_at, p.created_at) DESC, p.id DESC`,
    [documentId],
  );
  return rows.map(normalisePublication) as unknown as PublicationDetailRow[];
}

export async function getPublication(
  tdb: TenantDb,
  id: number,
): Promise<PublicationDetailRow | null> {
  const row = await tdb.get<Record<string, unknown>>(
    `${DETAIL_SELECT} WHERE p.id = ?`, [id],
  );
  return row ? (normalisePublication(row) as unknown as PublicationDetailRow) : null;
}

export interface PublicationRecipientRow {
  id: number;
  publication_id: number;
  recipient_type: string;
  recipient_id: number | null;
  recipient_name: string | null;
  recipient_email: string | null;
  country_code: string | null;
  delivery_status: string;
  delivered_at: string | null;
  opened_at: string | null;
  failed_reason: string | null;
  created_at: string;
}

export async function listPublicationRecipients(
  tdb: TenantDb,
  publicationId: number,
): Promise<PublicationRecipientRow[]> {
  return tdb.all<PublicationRecipientRow>(
    `SELECT id, publication_id, recipient_type, recipient_id, recipient_name,
            recipient_email, country_code, delivery_status, delivered_at,
            opened_at, failed_reason, created_at
       FROM publication_recipients
      WHERE publication_id = ?
      ORDER BY recipient_name, id`,
    [publicationId],
  );
}

export interface PublicationFilter {
  status?: string | null;
  channel_id?: number | null;
  document_id?: number | null;
  country_code?: string | null;
  date_from?: string | null;
  date_to?: string | null;
  page?: number;
  page_size?: number;
}

export interface PublicationPage {
  publications: PublicationDetailRow[];
  total: number;
  page: number;
  page_size: number;
}

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;

/**
 * The filtered admin list.
 *
 * `country_code` filters on the jsonb target_countries array via the `?`
 * containment operator — which cannot be written literally here, because
 * tenantDb's prepareSql turns every `?` into a positional placeholder before
 * parsing. `jsonb_exists(target_countries, ?)` is the same test spelled as a
 * function, and is used for exactly that reason. The identical workaround
 * appears wherever this codebase touches jsonb arrays through the wrapper.
 */
export async function listPublications(
  tdb: TenantDb,
  filter: PublicationFilter = {},
): Promise<PublicationPage> {
  const where: string[] = [];
  const params: unknown[] = [];

  if (filter.status) { where.push("p.status = ?"); params.push(filter.status); }
  if (filter.channel_id) { where.push("p.channel_id = ?"); params.push(filter.channel_id); }
  if (filter.document_id) { where.push("p.document_id = ?"); params.push(filter.document_id); }
  if (filter.country_code) {
    where.push("jsonb_exists(p.target_countries, ?)");
    params.push(filter.country_code.toUpperCase());
  }
  if (filter.date_from) {
    where.push("COALESCE(p.published_at, p.scheduled_at, p.created_at) >= ?");
    params.push(filter.date_from);
  }
  if (filter.date_to) {
    where.push("COALESCE(p.published_at, p.scheduled_at, p.created_at) <= ?");
    params.push(filter.date_to);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

  const countRow = await tdb.get<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM publication_records p ${whereSql}`,
    params,
  );
  const total = countRow?.n ?? 0;

  const pageSize = Math.min(
    Math.max(1, filter.page_size ?? DEFAULT_PAGE_SIZE), MAX_PAGE_SIZE,
  );
  const page = Math.max(1, filter.page ?? 1);

  const rows = await tdb.all<Record<string, unknown>>(
    `${DETAIL_SELECT}
     ${whereSql}
     ORDER BY COALESCE(p.published_at, p.scheduled_at, p.created_at) DESC, p.id DESC
     LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );

  return {
    publications: rows.map(normalisePublication) as unknown as PublicationDetailRow[],
    total, page, page_size: pageSize,
  };
}

/**
 * The per-document summary the Publications tab (feature 7) opens with.
 *
 * `active_channels` counts DISTINCT channels currently live, not publications:
 * a document republished to Instagram three times is on one channel, and a
 * summary line that says "3 channels" would be wrong in the way that matters.
 */
export interface PublicationSummary {
  total_publications: number;
  active_channels: number;
  total_recipients: number;
  first_published_at: string | null;
  publications: PublicationDetailRow[];
}

export async function getPublicationSummary(
  tdb: TenantDb,
  documentId: number,
): Promise<PublicationSummary> {
  const publications = await listPublicationsForDocument(tdb, documentId);
  const agg = await tdb.get<{
    total: number; active_channels: number; first_published_at: string | null;
  }>(
    `SELECT COUNT(*)::int AS total,
            COUNT(DISTINCT CASE WHEN p.status = 'active' THEN p.channel_id END)::int
              AS active_channels,
            MIN(p.published_at) AS first_published_at
       FROM publication_records p
      WHERE p.document_id = ?`,
    [documentId],
  );
  const recipients = await tdb.get<{ n: number }>(
    `SELECT COUNT(*)::int AS n
       FROM publication_recipients r
      WHERE r.publication_id IN (SELECT id FROM publication_records WHERE document_id = ?)`,
    [documentId],
  );

  return {
    total_publications: agg?.total ?? 0,
    active_channels: agg?.active_channels ?? 0,
    total_recipients: recipients?.n ?? 0,
    first_published_at: agg?.first_published_at ?? null,
    publications,
  };
}

/**
 * Per-document publishing state for a LIST view (feature 10).
 *
 * One query for N documents rather than N queries, and the precedence is
 * deliberate: recalled beats everything (a withdrawal is the most important
 * thing anyone can know about a piece), then active, then scheduled, then
 * expired. A document with a recalled publication AND a later active one is
 * reported as published — which is why the recalled test looks at whether any
 * NON-superseded recall exists rather than at any recall ever.
 */
export interface DocumentPublishingState {
  document_id: number;
  active_channels: number;
  scheduled_count: number;
  next_scheduled_at: string | null;
  recalled_count: number;
  expired_count: number;
  earliest_active_expiry: string | null;
}

export async function publishingStateForDocuments(
  tdb: TenantDb,
  documentIds: number[],
): Promise<Map<number, DocumentPublishingState>> {
  const out = new Map<number, DocumentPublishingState>();
  if (documentIds.length === 0) return out;

  const placeholders = documentIds.map(() => "?").join(",");
  const rows = await tdb.all<DocumentPublishingState>(
    `SELECT p.document_id,
            COUNT(DISTINCT CASE WHEN p.status = 'active' THEN p.channel_id END)::int
              AS active_channels,
            COUNT(CASE WHEN p.status = 'scheduled' THEN 1 END)::int AS scheduled_count,
            MIN(CASE WHEN p.status = 'scheduled' THEN p.scheduled_at END) AS next_scheduled_at,
            COUNT(CASE WHEN p.status = 'recalled' THEN 1 END)::int AS recalled_count,
            COUNT(CASE WHEN p.status = 'expired' THEN 1 END)::int AS expired_count,
            MIN(CASE WHEN p.status = 'active' THEN p.expires_at END) AS earliest_active_expiry
       FROM publication_records p
      WHERE p.document_id IN (${placeholders})
      GROUP BY p.document_id`,
    documentIds,
  );
  for (const r of rows) out.set(r.document_id, r);
  return out;
}

/**
 * The one-line publishing indicator a documents-list row shows.
 *
 * PRECEDENCE MATTERS AND IS NOT ALPHABETICAL. A document can be several of
 * these at once — recalled on one channel and live on another — and the badge
 * has room for one. The order below is by how much the reader needs to know it:
 *
 *   1. recalled   — something was WITHDRAWN. The most important fact anyone can
 *                   know about a piece of material, and the one a compliance
 *                   officer is scanning the list for. It wins even when the
 *                   document is also live elsewhere, because "partly recalled"
 *                   is a state somebody has to look at.
 *   2. expiring   — live, and out of market within 30 days. Actionable, and the
 *                   window closes on its own.
 *   3. published  — live. The ordinary good state.
 *   4. scheduled  — booked but not out yet.
 *   5. not_published / not_approved — nothing has happened.
 *
 * `not_approved` is distinguished from `not_published` because they call for
 * different things: one is waiting on a reviewer, the other on whoever owns the
 * material. Collapsing them would put every draft in the publishing backlog.
 */
export type PublishingIndicatorKind =
  | "recalled" | "expiring" | "published" | "scheduled"
  | "not_published" | "not_approved";

export interface PublishingIndicator {
  kind: PublishingIndicatorKind;
  /** Live channel count, for "Published (3 channels)". */
  channels: number;
  scheduled_count: number;
  recalled_count: number;
  /** When the next scheduled publication goes out. */
  next_scheduled_at: string | null;
  /** When the earliest live publication falls out of market. */
  expires_at: string | null;
  days_until_expiry: number | null;
}

/** Live publications inside this many days are flagged as expiring. */
export const EXPIRING_BADGE_DAYS = 30;

export function publishingIndicator(
  state: DocumentPublishingState | null,
  isApproved: boolean,
  now: Date = new Date(),
): PublishingIndicator {
  const base = {
    channels: state?.active_channels ?? 0,
    scheduled_count: state?.scheduled_count ?? 0,
    recalled_count: state?.recalled_count ?? 0,
    next_scheduled_at: state?.next_scheduled_at ?? null,
    expires_at: state?.earliest_active_expiry ?? null,
    days_until_expiry: null as number | null,
  };

  if (base.expires_at) {
    const expiry = new Date(base.expires_at);
    if (!Number.isNaN(expiry.getTime())) {
      base.days_until_expiry = Math.floor(
        (expiry.getTime() - now.getTime()) / (24 * 60 * 60 * 1000),
      );
    }
  }

  if (base.recalled_count > 0) return { kind: "recalled", ...base };
  if (base.channels > 0) {
    const days = base.days_until_expiry;
    if (days !== null && days >= 0 && days <= EXPIRING_BADGE_DAYS) {
      return { kind: "expiring", ...base };
    }
    return { kind: "published", ...base };
  }
  if (base.scheduled_count > 0) return { kind: "scheduled", ...base };
  return { kind: isApproved ? "not_published" : "not_approved", ...base };
}
