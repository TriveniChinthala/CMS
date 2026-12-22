/**
 * Scheduled publishing — turning booked publications live at their appointed
 * moment.
 *
 * ---------------------------------------------------------------------------
 * THE GATE IS RE-RUN, AND THAT IS THE ENTIRE POINT
 * ---------------------------------------------------------------------------
 * A publication booked on the 1st for the 15th was validated against the facts
 * of the 1st. Seven of the ten compliance checks are about things that change
 * without anyone touching the document — an approval code gets revoked, an
 * asset licence lapses, an expiry arrives, a legal hold lands, a PI is
 * superseded, a pack shot is replaced, a channel is reconfigured. Two weeks is
 * plenty of time for any of them.
 *
 * So this does NOT simply flip status='scheduled' to 'active'. It re-runs
 * validateForPublishing and, if anything now blocks, the publication FAILS
 * rather than going out. A scheduler that trusted the validation done at
 * booking time would be a way to publish revoked material by scheduling it
 * before the revocation — which is a hole in the gate, not a convenience.
 *
 * WARNINGS acknowledged at booking time ARE honoured; NEW warnings are not
 * treated as acknowledged and fail the publication, for the same reason. If a
 * PI was superseded after the schedule was made, nobody has seen that warning.
 *
 * ---------------------------------------------------------------------------
 * A FAILURE IS RECORDED AND ANNOUNCED
 * ---------------------------------------------------------------------------
 * status='failed', the blockers go into metadata.failure_reason, and the person
 * who booked it is told. Leaving the row 'scheduled' would make it retry every
 * five minutes for ever; leaving it 'failed' silently would mean whoever
 * scheduled it finds out when somebody asks why the campaign did not go live.
 *
 * IT DOES NOT RETRY. A blocked publication needs a person to fix something,
 * and a scheduler that kept trying would send a fresh failure notification
 * every five minutes.
 *
 * ---------------------------------------------------------------------------
 * ONE ROW, NOT TWO
 * ---------------------------------------------------------------------------
 * The booked row BECOMES the live one (materialisePublication's
 * existingPublicationId). Creating a second row would leave a 'scheduled'
 * record sitting behind a live one, and every "what is in market" query would
 * have to learn the difference.
 */

import type { Db } from "../../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../../db/pg/tenantDb.js";
import { logger } from "../../lib/logger.js";
import { writeAudit } from "../audit.js";
import { buildDocumentUrl, sendNotification } from "../notifications.js";
import { getChannel } from "./channels.js";
import {
  materialisePublication, PublicationAlreadyClaimedError,
  type PublishMailer, type PublishResult,
} from "./publish-engine.js";
import { validateForPublishing, type ValidationResult } from "./publish-validator.js";

export interface ScheduledRunResult {
  processed: number;
  published: number;
  failed: number;
}

interface DuePublication {
  id: number;
  tenant_id: number;
  document_id: number;
  channel_id: number;
  published_by: number;
  scheduled_at: string;
  target_countries: unknown;
  target_audiences: unknown;
  publication_notes: string | null;
  metadata: Record<string, unknown>;
}

function asArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
  if (typeof v === "string") {
    try {
      const parsed: unknown = JSON.parse(v);
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
    } catch { return []; }
  }
  return [];
}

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
 * Process every due scheduled publication for ONE tenant.
 *
 * Per tenant because every write goes through the tenant wrapper; the
 * cross-tenant driver is processScheduledPublications below, the same
 * arrangement services/reportSchedule.ts uses.
 */
export async function processScheduledPublicationsForTenant(
  db: Db,
  tenantId: number,
  now: Date = new Date(),
  mailer?: PublishMailer,
): Promise<ScheduledRunResult> {
  const tdb = getTenantDb(db, tenantId);
  const result: ScheduledRunResult = { processed: 0, published: 0, failed: 0 };

  const due = (await tdb.all<DuePublication>(
    `SELECT id, tenant_id, document_id, channel_id, published_by,
            CAST(scheduled_at AS text) AS scheduled_at,
            target_countries, target_audiences, publication_notes, metadata
       FROM publication_records
      WHERE status = 'scheduled'
        AND scheduled_at IS NOT NULL
        AND scheduled_at <= CAST(? AS timestamptz)
      ORDER BY scheduled_at`,
    [now.toISOString()],
  )).map((r) => ({ ...r, metadata: asObject(r.metadata) }));

  for (const row of due) {
    result.processed += 1;
    try {
      const published = await executeScheduledPublication(db, tdb, tenantId, row, now, mailer);
      if (published) result.published += 1; else result.failed += 1;
    } catch (e) {
      if (e instanceof PublicationAlreadyClaimedError) {
        // Not a failure — a concurrent run (an overlapping tick, or a manual
        // publish/recall racing the scheduler) already claimed this row
        // first. It must NOT be counted as failed and failPublication must
        // NOT run: the row already carries whatever status that other run
        // gave it, and overwriting it here would be the same bug this guard
        // exists to prevent, just on the write instead of the send.
        logger.info(
          { publicationId: row.id, tenantId },
          "scheduled-publish: publication already claimed by another run, skipping",
        );
        continue;
      }
      // A genuinely unexpected failure (a conversion crash, a missing file)
      // still has to leave the row in a terminal state — otherwise it retries
      // every five minutes for ever.
      logger.error(
        { err: (e as Error).message, publicationId: row.id, tenantId },
        "scheduled-publish: execution threw",
      );
      await failPublication(db, tdb, tenantId, row, [{
        check: "execution",
        status: "fail",
        message: `Publishing failed: ${(e as Error).message}`,
      }], now);
      result.failed += 1;
    }
  }

  return result;
}

async function executeScheduledPublication(
  db: Db, tdb: TenantDb, tenantId: number,
  row: DuePublication, now: Date, mailer?: PublishMailer,
): Promise<boolean> {
  const doc = await tdb.get<{
    id: number; document_number: string; title: string;
    created_by: number; version_number: number;
  }>(
    "SELECT id, document_number, title, created_by, version_number FROM documents WHERE id = ?",
    [row.document_id],
  );
  if (!doc) {
    await failPublication(db, tdb, tenantId, row, [{
      check: "document_status", status: "fail",
      message: "The document no longer exists.",
    }], now);
    return false;
  }

  const channel = await getChannel(tdb, row.channel_id);
  if (!channel) {
    await failPublication(db, tdb, tenantId, row, [{
      check: "channel_compatibility", status: "fail",
      message: "The publishing channel no longer exists.",
    }], now);
    return false;
  }

  const targetCountries = asArray(row.target_countries);
  const targetAudiences = asArray(row.target_audiences);

  // THE RE-CHECK. See the module header — this is the reason the whole file
  // exists rather than a five-line UPDATE.
  const report = await validateForPublishing(
    tdb, row.document_id, row.channel_id, targetCountries, now,
  );
  if (!report.canPublish) {
    await failPublication(db, tdb, tenantId, row, report.blockers, now, doc, channel.channel_name);
    return false;
  }

  // Warnings acknowledged at BOOKING time carry over; anything new does not.
  // A PI superseded after the schedule was made is a warning nobody has seen.
  const acknowledged = new Set(asArray(row.metadata.acknowledged_warnings));
  const unseen = report.warnings.filter((w) => !acknowledged.has(w.check));
  if (unseen.length > 0) {
    await failPublication(db, tdb, tenantId, row, unseen.map((w) => ({
      ...w,
      message: `New warning since this was scheduled, not acknowledged: ${w.message}`,
    })), now, doc, channel.channel_name);
    return false;
  }

  const approval = await tdb.get<{ code: string; issued_at: string; expiry_date: string | null }>(
    `SELECT code, issued_at, expiry_date FROM approval_codes
      WHERE document_id = ? ORDER BY issued_at DESC, id DESC LIMIT 1`,
    [row.document_id],
  );
  if (!approval) {
    await failPublication(db, tdb, tenantId, row, [{
      check: "approval_code", status: "fail",
      message: "The document no longer has an approval code.",
    }], now, doc, channel.channel_name);
    return false;
  }

  const listId = Number(row.metadata.distribution_list_id);
  const published: PublishResult = await materialisePublication(db, tdb, tenantId, {
    doc,
    channel,
    approval,
    userId: row.published_by,
    now,
    targetCountries,
    targetAudiences,
    distributionListId: Number.isInteger(listId) && listId > 0 ? listId : null,
    publicationNotes: row.publication_notes,
    acknowledgedWarnings: [...acknowledged],
    warnings: report.warnings,
    mailer,
    existingPublicationId: row.id,
    source: "scheduler",
  });

  logger.info(
    { publicationId: published.publication_id, tenantId, channel: channel.channel_code },
    "scheduled-publish: published",
  );
  return true;
}

/**
 * Mark a due publication failed, record why, and tell the person who booked it.
 *
 * `failure_reason` is the human sentence and `failure_blockers` the structured
 * list, because the UI needs the first and a later investigation needs the
 * second — and a JSON blob rendered into a notification email is unreadable.
 */
async function failPublication(
  db: Db, tdb: TenantDb, tenantId: number,
  row: DuePublication, blockers: ValidationResult[], now: Date,
  doc?: { id: number; document_number: string; title: string; created_by: number },
  channelName?: string,
): Promise<void> {
  const reason = blockers.map((b) => b.message).join("; ");

  await tdb.run(
    `UPDATE publication_records
        SET status = 'failed',
            metadata = metadata || CAST(? AS jsonb),
            updated_at = NOW()
      WHERE id = ? AND status = 'scheduled'`,
    [
      JSON.stringify({
        failure_reason: reason,
        failure_blockers: blockers,
        failed_at: now.toISOString(),
      }),
      row.id,
    ],
  );

  await tdb.run(
    `INSERT INTO distribution_tracking
       (publication_id, channel, action, action_at, metadata)
     VALUES (?, ?, 'publish_failed', CAST(? AS timestamptz), ?)`,
    [
      row.id, channelName ?? "system", now.toISOString(),
      JSON.stringify({ failure_reason: reason, blockers }),
    ],
  );

  await writeAudit(db, {
    actorId: null,
    actorType: "system",
    action: "scheduled_publish_failed",
    tenantId,
    module: "publishing",
    entityType: "publication_record",
    entityId: row.id,
    entityLabel: doc ? `${doc.document_number} -> ${channelName ?? "channel"}` : null,
    targetType: "document",
    targetId: row.document_id,
    source: "scheduler",
    result: "failed",
    errorMessage: reason,
    after: { blockers, scheduled_at: row.scheduled_at },
  });

  if (doc) {
    void sendNotification({
      tenant_id: tenantId,
      event_type: "scheduled_publish_failed",
      document_id: doc.id,
      recipient_user_ids: [...new Set(
        [row.published_by, doc.created_by].filter((n): n is number => typeof n === "number"),
      )],
      context: {
        document_number: doc.document_number,
        document_title: doc.title,
        document_url: buildDocumentUrl(doc.id),
        channel_name: channelName,
        scheduled_at: row.scheduled_at,
        failure_reason: reason,
      },
    }).catch((e) => logger.error(
      { err: (e as Error).message, publicationId: row.id },
      "scheduled-publish: failure notification failed",
    ));
  }

  logger.warn(
    { publicationId: row.id, tenantId, reason },
    "scheduled-publish: blocked at execution time",
  );
}

/**
 * The cross-tenant tick.
 *
 * Finds the tenants that actually have something due rather than looping every
 * tenant — this runs every five minutes, and on almost all of those runs the
 * answer is "nobody".
 */
export async function processScheduledPublications(
  db: Db, now: Date = new Date(),
): Promise<ScheduledRunResult> {
  const total: ScheduledRunResult = { processed: 0, published: 0, failed: 0 };
  let tenants: Array<{ tenant_id: number }> = [];
  try {
    tenants = await db.all<{ tenant_id: number }>(
      `SELECT DISTINCT tenant_id FROM publication_records
        WHERE status = 'scheduled' AND scheduled_at IS NOT NULL AND scheduled_at <= $1`,
      [now.toISOString()],
    );
  } catch (e) {
    logger.error({ err: (e as Error).message }, "scheduled-publish: tenant scan failed");
    return total;
  }
  if (tenants.length === 0) return total;

  for (const t of tenants) {
    try {
      const r = await processScheduledPublicationsForTenant(db, t.tenant_id, now);
      total.processed += r.processed;
      total.published += r.published;
      total.failed += r.failed;
    } catch (e) {
      logger.error(
        { err: (e as Error).message, tenantId: t.tenant_id },
        "scheduled-publish: tenant tick failed",
      );
    }
  }
  return total;
}
