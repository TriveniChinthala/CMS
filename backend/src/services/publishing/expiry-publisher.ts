/**
 * Publication expiry — taking material out of market when its approval runs out.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS IS NOT services/expiry.ts
 * ---------------------------------------------------------------------------
 * That module expires DOCUMENTS: it flips documents.is_expired and warns the
 * creator at 60/30/7/0 working days. This one expires PUBLICATIONS, which is a
 * different fact about a different row, and the two are genuinely independent:
 *
 *   * a document can be expired while nothing was ever published;
 *   * a publication can be extended past a superseded approval (see
 *     extendPublication, which refuses exactly that);
 *   * an expired publication says "this is no longer in market", which is the
 *     question a compliance officer asks, while an expired document says "this
 *     may no longer be distributed", which is the question an author asks.
 *
 * Nothing here touches documents.is_expired, and services/expiry.ts is
 * unchanged. Two sweeps, two tables, one shared source of truth for the date
 * (approval_codes.expiry_date, copied onto publication_records.expires_at at
 * publish time so this sweep is one indexed comparison rather than a join).
 *
 * ---------------------------------------------------------------------------
 * CALENDAR DAYS, NOT WORKING DAYS
 * ---------------------------------------------------------------------------
 * services/expiry.ts counts WORKING days because its thresholds are about
 * getting a re-approval through an MLR workflow, which only happens on working
 * days. These thresholds are about material sitting in a market, and a piece of
 * promotional material is just as live on a Sunday. Using working days here
 * would make "7 days left" mean eleven calendar days, which is the wrong answer
 * to "how long is this still in market".
 *
 * ---------------------------------------------------------------------------
 * DEDUPLICATION
 * ---------------------------------------------------------------------------
 * The sweep runs nightly, so every threshold would fire every night without a
 * memory. The flags live in publication_records.metadata
 * (`expiry_notified_90` / `_30` / `_7`) rather than in new columns — the same
 * shape services/expiry.ts's expiry_notified_days uses, and three booleans on a
 * jsonb blob do not earn three columns.
 */

import type { Db } from "../../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../../db/pg/tenantDb.js";
import { logger } from "../../lib/logger.js";
import { writeAudit } from "../audit.js";
import { buildDocumentUrl, sendNotification } from "../notifications.js";
import { parseStoredTimestamp } from "./publish-validator.js";

/**
 * Days before expiry at which somebody is told, and who.
 *
 * 90 is deliberately OWNER-ONLY and is the one a tenant is most likely to want
 * off: three months out, nobody can do anything yet and a quarterly nag trains
 * people to ignore the 30-day one. It is configurable through
 * `tenant_settings.publication_expiry_warn_90` and defaults to ON so nothing is
 * silently skipped.
 */
export const EXPIRY_THRESHOLDS = [90, 30, 7] as const;
export type ExpiryThreshold = (typeof EXPIRY_THRESHOLDS)[number];

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface ExpirySweepResult {
  expired: number;
  warned: number;
  documentsAffected: number[];
}

interface DuePublication {
  id: number;
  document_id: number;
  channel_name: string;
  channel_type: string;
  channel_code: string;
  approval_code: string;
  expires_at: string;
  published_by: number;
  document_number: string;
  document_title: string;
  created_by: number;
  metadata: Record<string, unknown>;
}

const DUE_SELECT = `
  SELECT p.id, p.document_id, p.approval_code, p.published_by, p.metadata,
         CAST(p.expires_at AS text) AS expires_at,
         c.channel_name, c.channel_type, c.channel_code,
         d.document_number, d.title AS document_title, d.created_by
    FROM publication_records p
    JOIN publishing_channels c ON c.id = p.channel_id
    JOIN documents d ON d.id = p.document_id`;

function asObject(v: unknown): Record<string, unknown> {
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

/**
 * Expire and warn for ONE tenant.
 *
 * Per tenant, not cross-tenant, because every write here goes through the
 * tenant wrapper and every notification is addressed to a tenant's users. The
 * cross-tenant driver is runPublicationExpiry below, which is the same
 * arrangement services/reportSchedule.ts uses for its delivery tick.
 */
export async function checkPublicationExpiry(
  db: Db,
  tenantId: number,
  now: Date = new Date(),
): Promise<ExpirySweepResult> {
  const tdb = getTenantDb(db, tenantId);
  const result: ExpirySweepResult = { expired: 0, warned: 0, documentsAffected: [] };

  // --- 1. Already past --------------------------------------------------
  const due = (await tdb.all<DuePublication>(
    `${DUE_SELECT}
      WHERE p.status = 'active'
        AND p.expires_at IS NOT NULL
        AND p.expires_at <= CAST(? AS timestamptz)`,
    [now.toISOString()],
  )).map((r) => ({ ...r, metadata: asObject(r.metadata) }));

  // Grouped by DOCUMENT so an owner gets one "your material was unpublished
  // from 3 channels" rather than three near-identical emails in a minute.
  const byDocument = new Map<number, DuePublication[]>();
  for (const p of due) {
    const list = byDocument.get(p.document_id) ?? [];
    list.push(p);
    byDocument.set(p.document_id, list);
  }

  for (const [documentId, publications] of byDocument) {
    try {
      const ids = publications.map((p) => p.id);
      const placeholders = ids.map(() => "?").join(",");
      await tdb.run(
        `UPDATE publication_records
            SET status = 'expired', updated_at = NOW()
          WHERE id IN (${placeholders}) AND status = 'active'`,
        ids,
      );

      // The same per-channel record a recall writes, so the distribution log
      // reads consistently whichever way material left the market.
      for (const p of publications) {
        await tdb.run(
          `INSERT INTO distribution_tracking
             (publication_id, channel, action, action_at, metadata)
           VALUES (?, ?, 'expired', CAST(? AS timestamptz), ?)`,
          [
            p.id, p.channel_code, now.toISOString(),
            JSON.stringify({
              expires_at: p.expires_at,
              approval_code: p.approval_code,
              performed_by: "system",
              note: "Automatically unpublished — the approval expired.",
            }),
          ],
        );
      }

      const first = publications[0];
      const channels = [...new Set(publications.map((p) => p.channel_name))];

      await writeAudit(db, {
        actorId: null,
        actorType: "system",
        action: "publication_expired",
        tenantId,
        module: "publishing",
        entityType: "document",
        entityId: documentId,
        entityLabel: `${first.document_number} — ${first.document_title}`,
        targetType: "document",
        targetId: documentId,
        source: "scheduler",
        result: "success",
        after: {
          publications_unpublished: publications.length,
          channels,
          expires_at: first.expires_at,
        },
      });

      void sendNotification({
        tenant_id: tenantId,
        event_type: "publication_unpublished",
        document_id: documentId,
        recipient_user_ids: [...new Set(
          [first.created_by, ...publications.map((p) => p.published_by)]
            .filter((n): n is number => typeof n === "number"),
        )],
        context: {
          document_number: first.document_number,
          document_title: first.document_title,
          document_url: buildDocumentUrl(documentId),
          expires_at: first.expires_at.slice(0, 10),
          publication_channels: channels.join(", "),
          publication_count: publications.length,
        },
      }).catch((e) => logger.error(
        { err: (e as Error).message, documentId }, "publication-expiry: notification failed",
      ));

      result.expired += publications.length;
      result.documentsAffected.push(documentId);
    } catch (e) {
      // Per-document isolation, matching services/expiry.ts: one bad document
      // must not stop the sweep for every other one.
      logger.error(
        { err: (e as Error).message, documentId, tenantId },
        "publication-expiry: failed to expire document's publications",
      );
    }
  }

  // --- 2. Approaching ---------------------------------------------------
  const warnDays = Math.max(...EXPIRY_THRESHOLDS);
  const horizon = new Date(now.getTime() + warnDays * MS_PER_DAY);
  const upcoming = (await tdb.all<DuePublication>(
    `${DUE_SELECT}
      WHERE p.status = 'active'
        AND p.expires_at IS NOT NULL
        AND p.expires_at > CAST(? AS timestamptz)
        AND p.expires_at <= CAST(? AS timestamptz)`,
    [now.toISOString(), horizon.toISOString()],
  )).map((r) => ({ ...r, metadata: asObject(r.metadata) }));

  const warn90 = await ninetyDayWarningsEnabled(tdb);

  const upcomingByDocument = new Map<number, DuePublication[]>();
  for (const p of upcoming) {
    const list = upcomingByDocument.get(p.document_id) ?? [];
    list.push(p);
    upcomingByDocument.set(p.document_id, list);
  }

  for (const [documentId, publications] of upcomingByDocument) {
    try {
      for (const threshold of EXPIRY_THRESHOLDS) {
        if (threshold === 90 && !warn90) continue;

        // The threshold fires once per PUBLICATION, but the email is per
        // document — so a publication is only interesting if it has crossed
        // this line and has not been counted for it yet.
        const crossing = publications.filter((p) => {
          const expiry = parseStoredTimestamp(p.expires_at);
          if (!expiry) return false;
          const daysLeft = Math.floor((expiry.getTime() - now.getTime()) / MS_PER_DAY);
          if (daysLeft > threshold) return false;
          return p.metadata[`expiry_notified_${threshold}`] !== true;
        });
        if (crossing.length === 0) continue;

        const first = crossing[0];
        const expiry = parseStoredTimestamp(first.expires_at)!;
        const daysLeft = Math.max(0, Math.floor((expiry.getTime() - now.getTime()) / MS_PER_DAY));
        const channels = [...new Set(crossing.map((p) => p.channel_name))];

        const recipients = await warningRecipients(tdb, threshold, first.created_by, crossing);
        if (recipients.length > 0) {
          void sendNotification({
            tenant_id: tenantId,
            event_type: "publication_expiring",
            document_id: documentId,
            recipient_user_ids: recipients,
            context: {
              document_number: first.document_number,
              document_title: first.document_title,
              document_url: buildDocumentUrl(documentId),
              days_remaining: daysLeft,
              expires_at: first.expires_at.slice(0, 10),
              approval_code: first.approval_code,
              publication_channels: channels.join(", "),
            },
          }).catch((e) => logger.error(
            { err: (e as Error).message, documentId, threshold },
            "publication-expiry: warning failed",
          ));
        }

        // Stamped whether or not anyone was reachable. A publication with no
        // resolvable recipient would otherwise re-fire every single night.
        for (const p of crossing) {
          await tdb.run(
            `UPDATE publication_records
                SET metadata = jsonb_set(metadata, ?, 'true'::jsonb, true),
                    updated_at = NOW()
              WHERE id = ?`,
            [`{expiry_notified_${threshold}}`, p.id],
          );
        }
        result.warned += crossing.length;
      }
    } catch (e) {
      logger.error(
        { err: (e as Error).message, documentId, tenantId },
        "publication-expiry: warning pass failed for document",
      );
    }
  }

  return result;
}

/**
 * Who hears about an approaching expiry, widening as it gets closer.
 *
 *   90 days — the owner. Nobody else can act this early and a quarterly nag to
 *             a wide list trains people to ignore the 30-day one.
 *   30 days — the owner plus the marketing lead (brand-manager), who is the
 *             person who decides whether the material is still wanted.
 *    7 days — the above plus the country SPOCs (regulatory-reviewer), because
 *             at this point somebody has to either extend it or accept that it
 *             comes out of market.
 */
async function warningRecipients(
  tdb: TenantDb,
  threshold: number,
  ownerId: number,
  publications: DuePublication[],
): Promise<number[]> {
  const ids = new Set<number>();
  if (ownerId) ids.add(ownerId);
  for (const p of publications) if (p.published_by) ids.add(p.published_by);

  const slugs: string[] = [];
  if (threshold <= 30) slugs.push("brand-manager", "marketing-lead");
  if (threshold <= 7) slugs.push("regulatory-reviewer", "compliance-officer");

  if (slugs.length > 0) {
    const rows = await tdb.all<{ user_id: number }>(
      `SELECT ur.user_id
         FROM user_roles ur
         JOIN roles r ON r.id = ur.role_id
        WHERE r.slug = ANY(?)`,
      [slugs],
    );
    for (const r of rows) ids.add(r.user_id);
  }
  return [...ids];
}

/**
 * The 90-day warning is opt-out, through the column migration 092 adds.
 *
 * tenant_settings is a WIDE, one-row-per-tenant table in this schema (see
 * 001_baseline — restrict_source_download, enforce_division_scope and
 * max_upload_mb are all columns on it), so this is a column read, not a
 * key/value lookup.
 *
 * A tenant with NO tenant_settings row at all is ordinary — the row is created
 * on first save — and means "default", which is ON. Failing towards notifying
 * is also the right direction if this read ever breaks: silently dropping a
 * compliance warning is the worse error.
 */
async function ninetyDayWarningsEnabled(tdb: TenantDb): Promise<boolean> {
  try {
    const row = await tdb.get<{ publication_expiry_warn_90: boolean | null }>(
      "SELECT publication_expiry_warn_90 FROM tenant_settings LIMIT 1",
    );
    if (!row || row.publication_expiry_warn_90 == null) return true;
    return row.publication_expiry_warn_90 === true;
  } catch (e) {
    logger.error(
      { err: (e as Error).message },
      "publication-expiry: could not read the 90-day setting; warning anyway",
    );
    return true;
  }
}

/**
 * The cross-tenant nightly driver.
 *
 * Finds tenants that HAVE publications rather than looping every tenant, so a
 * deployment with fifty tenants and two publishers does two passes, not fifty.
 * Uses the raw handle for exactly that one query — the same shape
 * services/reportSchedule.ts's delivery tick uses, and for the same reason.
 */
export async function runPublicationExpiry(
  db: Db, now: Date = new Date(),
): Promise<ExpirySweepResult> {
  const total: ExpirySweepResult = { expired: 0, warned: 0, documentsAffected: [] };
  let tenants: Array<{ tenant_id: number }> = [];
  try {
    tenants = await db.all<{ tenant_id: number }>(
      `SELECT DISTINCT tenant_id FROM publication_records WHERE status = 'active'`,
    );
  } catch (e) {
    logger.error({ err: (e as Error).message }, "publication-expiry: tenant scan failed");
    return total;
  }

  for (const t of tenants) {
    try {
      const r = await checkPublicationExpiry(db, t.tenant_id, now);
      total.expired += r.expired;
      total.warned += r.warned;
      total.documentsAffected.push(...r.documentsAffected);
    } catch (e) {
      logger.error(
        { err: (e as Error).message, tenantId: t.tenant_id },
        "publication-expiry: tenant sweep failed",
      );
    }
  }
  return total;
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export type ExtendErrorCode =
  | "publication_not_found"
  | "not_extendable"
  | "invalid_date"
  | "date_in_past"
  | "exceeds_approval"
  | "approval_not_valid"
  | "reason_required";

export class ExtendError extends Error {
  constructor(
    public readonly code: ExtendErrorCode,
    message?: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message ?? code);
    this.name = "ExtendError";
  }
}

export interface ExtendResult {
  publication_id: number;
  old_expires_at: string | null;
  new_expires_at: string;
}

/**
 * Push a publication's expiry out.
 *
 * THE HARD CEILING IS THE APPROVAL CODE'S OWN EXPIRY, and that is the whole
 * point of this function existing rather than the column simply being editable.
 * A publication is material in market under a specific approval; extending it
 * past that approval would put UNAPPROVED material in market with a database
 * row asserting the opposite — the exact thing the ten-check gate exists to
 * prevent, defeated from behind.
 *
 * A revoked, expired or superseded code cannot be extended at all, for the same
 * reason. Genuinely needing more time means re-approving the document, which
 * issues a new code with a new expiry.
 */
export async function extendPublication(
  db: Db,
  tdb: TenantDb,
  tenantId: number,
  publicationId: number,
  userId: number,
  input: { newExpiryDate: string; reason: string },
  now: Date = new Date(),
): Promise<ExtendResult> {
  const reason = input.reason?.trim() ?? "";
  if (reason.length === 0) {
    throw new ExtendError("reason_required", "A reason for the extension is required.");
  }

  const pub = await tdb.get<{
    id: number; document_id: number; status: string; approval_code: string;
    expires_at: string | null; document_number: string;
  }>(
    `SELECT p.id, p.document_id, p.status, p.approval_code,
            CAST(p.expires_at AS text) AS expires_at,
            d.document_number
       FROM publication_records p
       JOIN documents d ON d.id = p.document_id
      WHERE p.id = ?`,
    [publicationId],
  );
  if (!pub) throw new ExtendError("publication_not_found");
  if (pub.status !== "active" && pub.status !== "scheduled") {
    throw new ExtendError(
      "not_extendable",
      `Only an active or scheduled publication can be extended; this one is '${pub.status}'. `
      + "Republish it instead.",
    );
  }

  const newExpiry = new Date(input.newExpiryDate);
  if (Number.isNaN(newExpiry.getTime())) {
    throw new ExtendError("invalid_date", "new_expiry_date is not a valid date.");
  }
  if (newExpiry.getTime() <= now.getTime()) {
    throw new ExtendError("date_in_past", "The new expiry date must be in the future.");
  }

  const code = await tdb.get<{ status: string; expiry_date: string | null }>(
    `SELECT status, expiry_date FROM approval_codes
      WHERE document_id = ? ORDER BY issued_at DESC, id DESC LIMIT 1`,
    [pub.document_id],
  );
  if (!code || code.status !== "active") {
    throw new ExtendError(
      "approval_not_valid",
      `The approval code for this document is '${code?.status ?? "missing"}'. `
      + "A publication cannot outlive its approval — re-approve the document instead.",
    );
  }

  const approvalExpiry = parseStoredTimestamp(code.expiry_date);
  if (approvalExpiry && newExpiry.getTime() > approvalExpiry.getTime()) {
    throw new ExtendError(
      "exceeds_approval",
      `The approval expires on ${approvalExpiry.toISOString().slice(0, 10)}. `
      + "A publication cannot be extended beyond its own approval — that would put unapproved "
      + "material in market. Re-approve the document to extend the approval first.",
      { approval_expiry: approvalExpiry.toISOString() },
    );
  }

  await tdb.run(
    `UPDATE publication_records
        SET expires_at = CAST(? AS timestamptz),
            metadata = (metadata - 'expiry_notified_90' - 'expiry_notified_30' - 'expiry_notified_7'),
            updated_at = NOW()
      WHERE id = ?`,
    [newExpiry.toISOString(), publicationId],
  );

  await tdb.run(
    `INSERT INTO distribution_tracking
       (publication_id, channel, action, metadata)
     VALUES (?, 'system', 'expiry_extended', ?)`,
    [
      publicationId,
      JSON.stringify({
        old_expires_at: pub.expires_at, new_expires_at: newExpiry.toISOString(),
        reason, extended_by: userId,
      }),
    ],
  );

  await writeAudit(db, {
    actorId: userId,
    actorType: "user",
    action: "publication_expiry_extended",
    tenantId,
    module: "publishing",
    entityType: "publication_record",
    entityId: publicationId,
    entityLabel: pub.document_number,
    targetType: "document",
    targetId: pub.document_id,
    reason,
    source: "ui",
    result: "success",
    before: { expires_at: pub.expires_at },
    after: { expires_at: newExpiry.toISOString() },
    errorMessage: null,
  });

  return {
    publication_id: publicationId,
    old_expires_at: pub.expires_at,
    new_expires_at: newExpiry.toISOString(),
  };
}
