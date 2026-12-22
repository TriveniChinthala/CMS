/**
 * The publish action — the moment approved material becomes material in market.
 *
 * ---------------------------------------------------------------------------
 * THE GATE RUNS FIRST, ALWAYS, AND THERE IS NO WAY PAST IT
 * ---------------------------------------------------------------------------
 * validateForPublishing() is called before anything is converted, written or
 * recorded, and a blocker throws. There is no `force` option on this function
 * and no `skipValidation` flag, deliberately: an override parameter on a
 * compliance gate is found and used, and then the gate exists only in the
 * documentation. The one legitimate way to ship blocked material in this
 * codebase is services/emergencyBypass.ts, which records who decided and why.
 *
 * WARNINGS, unlike blockers, may be proceeded past — but only ACKNOWLEDGED.
 * `acknowledgedWarnings` is not a boolean: it is the list of check keys the
 * caller says they have read, and a warning that is raised but not in that list
 * throws. A single "I acknowledge" checkbox would let an author accept a
 * warning that appeared AFTER they ticked it — which is exactly what happens
 * when a PI is superseded between opening the dialog and pressing publish. The
 * acknowledgement is then stored on the publication record, so the answer to
 * "did anyone see that the translation was missing?" is a row, not a memory.
 *
 * ---------------------------------------------------------------------------
 * ORDER OF OPERATIONS, AND WHY IT IS NOT A TRANSACTION
 * ---------------------------------------------------------------------------
 *   validate -> convert (writes files) -> INSERT publication_records
 *            -> recipients -> tracking -> audit -> notify
 *
 * The conversion writes real bytes to disk and, for the email channel, hands
 * messages to an SMTP server. Neither participates in a Postgres transaction,
 * so wrapping the whole thing in one would buy the APPEARANCE of atomicity
 * while leaving files and sent mail behind on a rollback. Instead the
 * expensive, side-effecting work happens BEFORE the row is written, so the
 * failure mode is an orphaned file in uploads/ with no publication record —
 * which is inert — rather than a publication record pointing at a file that was
 * never produced, which is a lie in the market log.
 *
 * ---------------------------------------------------------------------------
 * SCHEDULING
 * ---------------------------------------------------------------------------
 * When `scheduledAt` is in the future the record is written with
 * status='scheduled', nothing is converted, nobody is notified and no
 * recipients are resolved. All of that happens when scheduled-publisher.ts
 * picks it up — and it RE-RUNS the gate at that point, because the whole reason
 * to schedule something is that time passes, and time passing is what breaks
 * seven of the ten checks.
 */

import fs from "node:fs";
import path from "node:path";
import type { Db } from "../../db/pg/index.js";
import type { TenantDb } from "../../db/pg/tenantDb.js";
import { logger } from "../../lib/logger.js";
import { UPLOADS_ROOT } from "../assetStorage.js";
import { writeAudit } from "../audit.js";
import {
  buildDocumentUrl, sendNotification, sendRawEmail,
} from "../notifications.js";
import { getChannel, type PublishingChannelRow } from "./channels.js";
import { resolveListMembers, type ResolvedRecipient } from "./distribution-lists.js";
import {
  convertForChannel, NoPublishableContentError, UnsupportedFormatError,
  type ConversionResult,
} from "./format-converter.js";
import {
  ChannelNotFoundError, DocumentNotFoundError, validateForPublishing,
  type ValidationResult,
} from "./publish-validator.js";

export class PublishBlockedError extends Error {
  constructor(
    public readonly blockers: ValidationResult[],
    public readonly warnings: ValidationResult[] = [],
  ) {
    super(
      `Publishing is blocked by ${blockers.length} compliance `
      + `${blockers.length === 1 ? "issue" : "issues"}: `
      + blockers.map((b) => b.message).join("; "),
    );
    this.name = "PublishBlockedError";
  }
}

export class UnacknowledgedWarningsError extends Error {
  constructor(public readonly warnings: ValidationResult[]) {
    super(
      `${warnings.length} compliance warning${warnings.length === 1 ? "" : "s"} must be `
      + "acknowledged before publishing: "
      + warnings.map((w) => w.message).join("; "),
    );
    this.name = "UnacknowledgedWarningsError";
  }
}

export class NoApprovalCodeError extends Error {
  constructor() {
    super("This document has no approval code, so it cannot be published.");
    this.name = "NoApprovalCodeError";
  }
}

/**
 * Thrown when a booked publication's claiming UPDATE (see
 * materialisePublication below) affects zero rows — the row was NOT still
 * 'scheduled' at the moment this process tried to claim it, so some other
 * invocation already published it (or recalled/reset it) first.
 *
 * This is the guard for the scenario the scheduler's own docstring already
 * names as its one real gap: a run of processScheduledPublications that is
 * still converting/delivering when the next 5-minute tick fires would
 * otherwise re-pick the same 'scheduled' row and send every recipient a
 * second copy. Catching this specific error lets the caller tell "someone
 * else already handled this" apart from a real failure, so it neither
 * re-sends nor overwrites the other run's result with failPublication.
 */
export class PublicationAlreadyClaimedError extends Error {
  constructor(public readonly publicationId: number) {
    super(
      `Publication ${publicationId} was not 'scheduled' when this run tried to claim it — `
      + "another run already published it.",
    );
    this.name = "PublicationAlreadyClaimedError";
  }
}

/** Injected so tests do not need a mail server. Defaults to the real transport. */
export type PublishMailer = (opts: {
  to: string; subject: string; html: string; tdb: TenantDb;
}) => Promise<{ sent: boolean; error?: string }>;

const defaultMailer: PublishMailer = (opts) =>
  sendRawEmail({ to: opts.to, subject: opts.subject, html: opts.html, tdb: opts.tdb, eventKey: "publication" });

export interface PublishOptions {
  targetCountries?: string[];
  targetAudiences?: string[];
  scheduledAt?: Date | null;
  distributionListId?: number | null;
  publicationNotes?: string | null;
  /** Check keys from the validation report the caller has read. */
  acknowledgedWarnings?: string[];
  /** Test seam; defaults to the tenant's configured mail transport. */
  mailer?: PublishMailer;
  /** Test seam for deterministic timestamps. */
  now?: Date;
}

export interface PublishResult {
  publication_id: number;
  status: string;
  published_url: string | null;
  format: string;
  file_size: number | null;
  recipients: number;
  warnings: ValidationResult[];
  note?: string;
}

interface PublishDocRow {
  id: number;
  document_number: string;
  title: string;
  created_by: number;
  version_number: number;
}

/**
 * The approval code a publication goes out under.
 *
 * The MOST RECENT row, matching publish-validator.ts's check #2 exactly. The
 * two must agree: validating one code and stamping a different one onto the
 * artifact would make the gate meaningless.
 */
async function currentApprovalCode(
  tdb: TenantDb, documentId: number,
): Promise<{ code: string; issued_at: string; expiry_date: string | null } | null> {
  const row = await tdb.get<{ code: string; issued_at: string; expiry_date: string | null }>(
    `SELECT code, issued_at, expiry_date FROM approval_codes
      WHERE document_id = ?
      ORDER BY issued_at DESC, id DESC
      LIMIT 1`,
    [documentId],
  );
  return row ?? null;
}

export async function publishToChannel(
  db: Db,
  tdb: TenantDb,
  tenantId: number,
  documentId: number,
  channelId: number,
  userId: number,
  options: PublishOptions = {},
): Promise<PublishResult> {
  const now = options.now ?? new Date();
  const targetCountries = (options.targetCountries ?? []).map((c) => c.trim().toUpperCase())
    .filter((c) => c.length > 0);
  const targetAudiences = options.targetAudiences ?? [];

  const doc = await tdb.get<PublishDocRow>(
    "SELECT id, document_number, title, created_by, version_number FROM documents WHERE id = ?",
    [documentId],
  );
  if (!doc) throw new DocumentNotFoundError(documentId);

  const channel = await getChannel(tdb, channelId);
  if (!channel) throw new ChannelNotFoundError(channelId);

  // --- 1. The gate ---------------------------------------------------------
  const report = await validateForPublishing(tdb, documentId, channelId, targetCountries, now);
  if (!report.canPublish) throw new PublishBlockedError(report.blockers, report.warnings);

  const acknowledged = new Set(options.acknowledgedWarnings ?? []);
  const unacknowledged = report.warnings.filter((w) => !acknowledged.has(w.check));
  if (unacknowledged.length > 0) throw new UnacknowledgedWarningsError(unacknowledged);

  // --- 2. The approval code ------------------------------------------------
  const approval = await currentApprovalCode(tdb, documentId);
  if (!approval) throw new NoApprovalCodeError();

  // --- 3. Scheduled? Record the intent and stop ----------------------------
  const scheduledAt = options.scheduledAt ?? null;
  if (scheduledAt && scheduledAt.getTime() > now.getTime()) {
    return schedulePublication(db, tdb, tenantId, {
      doc, channel, approval, userId, scheduledAt, targetCountries, targetAudiences,
      distributionListId: options.distributionListId ?? null,
      publicationNotes: options.publicationNotes ?? null,
      acknowledgedWarnings: [...acknowledged],
      warnings: report.warnings,
    });
  }

  // --- 4..9. Convert, record, deliver, track, audit, notify ----------------
  return materialisePublication(db, tdb, tenantId, {
    doc, channel, approval, userId, now,
    targetCountries, targetAudiences,
    distributionListId: options.distributionListId ?? null,
    publicationNotes: options.publicationNotes ?? null,
    acknowledgedWarnings: [...acknowledged],
    warnings: report.warnings,
    mailer: options.mailer ?? defaultMailer,
    existingPublicationId: null,
    source: "ui",
  });
}

interface MaterialiseInput {
  doc: PublishDocRow;
  channel: PublishingChannelRow;
  approval: { code: string; issued_at: string; expiry_date: string | null };
  userId: number;
  now: Date;
  targetCountries: string[];
  targetAudiences: string[];
  distributionListId: number | null;
  publicationNotes: string | null;
  acknowledgedWarnings: string[];
  warnings: ValidationResult[];
  /** Defaults to the tenant's configured transport. */
  mailer?: PublishMailer;
  /**
   * The scheduled row to turn live, or null to create a new one.
   *
   * This is the whole reason this function is extracted. A scheduled
   * publication must become the SAME row it was booked as — a second row would
   * leave a 'scheduled' record sitting behind a live one, and every "what is in
   * market" query would then have to learn about the difference.
   */
  existingPublicationId: number | null;
  source: "ui" | "scheduler";
}

/**
 * Everything after the gate: convert, write the record, resolve the audience,
 * track, audit and notify.
 *
 * Shared by the immediate publish path and scheduled-publisher.ts, so a
 * scheduled publication goes out through exactly the same code as an immediate
 * one. Two implementations of "publish" would eventually disagree about
 * something that matters — which asset, which watermark, which recipients —
 * and the scheduled one is the path nobody watches.
 *
 * The expensive, side-effecting work (writing bytes, handing mail to SMTP)
 * happens BEFORE the row is written or updated, so a failure leaves an orphaned
 * file with no record (inert) rather than a record pointing at a file that was
 * never produced (a lie in the market log). See the module header.
 */
export async function materialisePublication(
  db: Db, tdb: TenantDb, tenantId: number, input: MaterialiseInput,
): Promise<PublishResult> {
  const {
    doc, channel, approval, userId, now,
    targetCountries, targetAudiences, existingPublicationId,
  } = input;

  const summary = await documentSummary(tdb, doc.id);
  let conversion: ConversionResult;
  try {
    conversion = await convertForChannel(db, tdb, tenantId, {
      documentId: doc.id,
      documentNumber: doc.document_number,
      documentTitle: doc.title,
      approvalCode: approval.code,
      approvalIssuedAt: approval.issued_at,
      approvalExpiry: approval.expiry_date,
      channel,
      summary,
    });
  } catch (e) {
    // Conversion failures are reported as themselves rather than as a generic
    // 500: "this document has no asset" and "SCORM is not implemented" are both
    // things the author can act on, and neither is a bug.
    if (e instanceof NoPublishableContentError || e instanceof UnsupportedFormatError) throw e;
    logger.error(
      { err: (e as Error).message, documentId: doc.id, channelId: channel.id },
      "publishing: conversion failed",
    );
    throw e;
  }

  const expiresAt = approval.expiry_date;
  const metadata = {
    acknowledged_warnings: input.acknowledgedWarnings,
    warnings_at_publish: input.warnings,
    conversion_note: conversion.note ?? null,
  };

  let publicationId: number;
  if (existingPublicationId !== null) {
    // The booked row becomes the live one, in place — but ONLY if it is still
    // 'scheduled' at this exact moment. `AND status = 'scheduled'` is the
    // claim: it is what makes this UPDATE the single atomic point where two
    // overlapping runs (a slow conversion pushing past the next 5-minute
    // tick) stop racing each other. Whichever run's UPDATE lands first wins
    // the row; the loser's `changes` comes back 0, and it must stop here —
    // deliverToList has not been called yet, so stopping now is what keeps
    // every recipient from getting two copies.
    const claim = await tdb.run(
      `UPDATE publication_records
          SET asset_id = ?, version_published = ?, approval_code = ?,
              published_format = ?, published_file_path = ?, published_file_size = ?,
              published_at = CAST(? AS timestamptz), expires_at = CAST(? AS timestamptz),
              status = 'active',
              metadata = metadata || CAST(? AS jsonb),
              updated_at = NOW()
        WHERE id = ? AND status = 'scheduled'`,
      [
        conversion.assetId, doc.version_number, approval.code,
        conversion.format, conversion.filePath, conversion.fileSize,
        now.toISOString(), expiresAt,
        JSON.stringify(metadata),
        existingPublicationId,
      ],
    );
    if (claim.changes === 0) {
      throw new PublicationAlreadyClaimedError(existingPublicationId);
    }
    publicationId = existingPublicationId;
  } else {
    publicationId = Number((await tdb.run(
      `INSERT INTO publication_records
         (document_id, channel_id, asset_id, version_published, approval_code,
          published_format, published_file_path, published_file_size,
          published_by, published_at, scheduled_at, expires_at, status,
          target_countries, target_audiences, publication_notes, metadata)
       VALUES (?, ?, ?, ?, ?,
               ?, ?, ?,
               ?, ?, NULL, CAST(? AS timestamptz), 'active',
               ?, ?, ?, ?)`,
      [
        doc.id, channel.id, conversion.assetId, doc.version_number, approval.code,
        conversion.format, conversion.filePath, conversion.fileSize,
        userId, now.toISOString(), expiresAt,
        JSON.stringify(targetCountries), JSON.stringify(targetAudiences),
        input.publicationNotes,
        JSON.stringify(metadata),
      ],
    )).lastInsertRowid);
  }

  // published_url is keyed on the id, so it can only be written once the row
  // exists. One extra UPDATE, in exchange for never putting a file path in a URL.
  const publishedUrl = publishedUrlForId(publicationId, conversion.filePath !== null);
  if (publishedUrl) {
    await tdb.run(
      "UPDATE publication_records SET published_url = ? WHERE id = ?",
      [publishedUrl, publicationId],
    );
  }

  const recipients = await deliverToList(db, tdb, tenantId, {
    publicationId, documentId: doc.id, channel, doc, approval,
    distributionListId: input.distributionListId,
    conversion,
    mailer: input.mailer ?? defaultMailer,
  });

  await tdb.run(
    `INSERT INTO distribution_tracking
       (publication_id, channel, action, action_at, metadata)
     VALUES (?, ?, 'published', CAST(? AS timestamptz), ?)`,
    [
      publicationId, channel.channel_code, now.toISOString(),
      JSON.stringify({
        format: conversion.format,
        target_countries: targetCountries,
        recipients: recipients.length,
        published_by: userId,
        scheduled: existingPublicationId !== null,
      }),
    ],
  );

  await writeAudit(db, {
    actorId: input.source === "scheduler" ? null : userId,
    actorType: input.source === "scheduler" ? "system" : "user",
    action: "document_published",
    tenantId,
    module: "publishing",
    entityType: "publication_record",
    entityId: publicationId,
    entityLabel: `${doc.document_number} -> ${channel.channel_name}`,
    targetType: "document",
    targetId: doc.id,
    source: input.source === "scheduler" ? "scheduler" : "ui",
    result: "success",
    after: {
      channel: channel.channel_code,
      approval_code: approval.code,
      format: conversion.format,
      target_countries: targetCountries,
      target_audiences: targetAudiences,
      recipients: recipients.length,
      acknowledged_warnings: input.acknowledgedWarnings,
      from_schedule: existingPublicationId !== null,
    },
  });

  // Detached, like every other notification in this codebase: a mail or webhook
  // outage must never roll back — or in this case, un-publish — the thing that
  // triggered it.
  void sendNotification({
    tenant_id: tenantId,
    event_type: "document_published",
    document_id: doc.id,
    recipient_user_ids: [...new Set(
      [doc.created_by, userId].filter((n): n is number => typeof n === "number"),
    )],
    context: {
      document_number: doc.document_number,
      document_title: doc.title,
      document_url: buildDocumentUrl(doc.id),
      channel_name: channel.channel_name,
      approval_code: approval.code,
      published_format: conversion.format,
      target_countries: targetCountries.length > 0 ? targetCountries.join(", ") : "not specified",
      recipient_count: recipients.length,
      published_at: now.toISOString().slice(0, 16).replace("T", " ") + " UTC",
      expiry_date: expiresAt ? expiresAt.slice(0, 10) : undefined,
    },
  }).catch((e) => logger.error(
    { err: (e as Error).message, publicationId }, "publishing: notification failed",
  ));

  return {
    publication_id: publicationId,
    status: "active",
    published_url: publishedUrl,
    format: conversion.format,
    file_size: conversion.fileSize,
    recipients: recipients.length,
    warnings: input.warnings,
    note: conversion.note,
  };
}

/**
 * The URL a published artifact is served from.
 *
 * Keyed on the PUBLICATION ID, never on the file path. A path in a URL is an
 * invitation to traverse out of uploads/ with `..`, and the id already carries
 * the tenant scoping and the read gate the file needs anyway.
 *
 * NULL when the channel produced no file of its own (the brand portal serves
 * the underlying asset through its own route). Deliberately NOT a guess at an
 * external platform's URL: this system does not post to Instagram, and an
 * invented instagram.com link on a publication record would make the market log
 * claim something that never happened.
 */
export function publishedUrlForId(publicationId: number, hasFile: boolean): string | null {
  return hasFile ? `/api/publications/${publicationId}/file` : null;
}

async function documentSummary(tdb: TenantDb, documentId: number): Promise<string | null> {
  // The document's own free-text description lives in the version payload, not
  // in a column. A missing or unparseable payload is ordinary, not an error.
  const v = await tdb.get<{ data_json: string }>(
    `SELECT dv.data_json FROM document_versions dv
       JOIN documents d ON d.current_version_id = dv.id
      WHERE d.id = ?`,
    [documentId],
  );
  if (!v?.data_json) return null;
  try {
    const parsed = JSON.parse(v.data_json) as Record<string, unknown>;
    for (const key of ["description", "summary", "abstract", "key_message"]) {
      const val = parsed[key];
      if (typeof val === "string" && val.trim().length > 0) return val.trim();
    }
  } catch { /* an unparseable payload simply has no summary */ }
  return null;
}

interface ScheduleInput {
  doc: PublishDocRow;
  channel: PublishingChannelRow;
  approval: { code: string; issued_at: string; expiry_date: string | null };
  userId: number;
  scheduledAt: Date;
  targetCountries: string[];
  targetAudiences: string[];
  distributionListId: number | null;
  publicationNotes: string | null;
  acknowledgedWarnings: string[];
  warnings: ValidationResult[];
}

/**
 * Record the INTENT to publish. Nothing is converted and nobody is told.
 *
 * `distribution_list_id` lives in `metadata` rather than in a column of its
 * own, because it has exactly ONE reader — scheduled-publisher.ts, at execution
 * time — and a column for a single-reader value is the wrong shape. The list is
 * resolved THEN, not now, for the same reason a role member resolves at publish
 * time: the audience a week on Tuesday is the audience a week on Tuesday.
 *
 * The warnings seen at SCHEDULING time are also stored, and are deliberately
 * NOT treated as acknowledgement of whatever the gate says at execution time.
 * The scheduler re-runs the gate and fails the publication on a new blocker.
 */
async function schedulePublication(
  db: Db, tdb: TenantDb, tenantId: number, input: ScheduleInput,
): Promise<PublishResult> {
  const publicationId = Number((await tdb.run(
    `INSERT INTO publication_records
       (document_id, channel_id, version_published, approval_code,
        published_format, published_by, published_at, scheduled_at, expires_at,
        status, target_countries, target_audiences, publication_notes, metadata)
     VALUES (?, ?, ?, ?,
             ?, ?, NULL, CAST(? AS timestamptz), CAST(? AS timestamptz),
             'scheduled', ?, ?, ?, ?)`,
    [
      input.doc.id, input.channel.id, input.doc.version_number, input.approval.code,
      input.channel.output_format ?? "as_approved", input.userId,
      input.scheduledAt.toISOString(), input.approval.expiry_date,
      JSON.stringify(input.targetCountries), JSON.stringify(input.targetAudiences),
      input.publicationNotes,
      JSON.stringify({
        distribution_list_id: input.distributionListId,
        acknowledged_warnings: input.acknowledgedWarnings,
        warnings_at_schedule: input.warnings,
      }),
    ],
  )).lastInsertRowid);

  await tdb.run(
    `INSERT INTO distribution_tracking
       (publication_id, channel, action, metadata)
     VALUES (?, ?, 'scheduled', ?)`,
    [
      publicationId, input.channel.channel_code,
      JSON.stringify({ scheduled_at: input.scheduledAt.toISOString(), scheduled_by: input.userId }),
    ],
  );

  await writeAudit(db, {
    actorId: input.userId,
    actorType: "user",
    action: "publication_scheduled",
    tenantId,
    module: "publishing",
    entityType: "publication_record",
    entityId: publicationId,
    entityLabel: `${input.doc.document_number} -> ${input.channel.channel_name}`,
    targetType: "document",
    targetId: input.doc.id,
    source: "ui",
    result: "success",
    after: {
      channel: input.channel.channel_code,
      scheduled_at: input.scheduledAt.toISOString(),
      target_countries: input.targetCountries,
    },
  });

  return {
    publication_id: publicationId,
    status: "scheduled",
    published_url: null,
    format: input.channel.output_format ?? "as_approved",
    file_size: null,
    recipients: 0,
    warnings: input.warnings,
  };
}

// ---------------------------------------------------------------------------
// Recipients
// ---------------------------------------------------------------------------

interface DeliverInput {
  publicationId: number;
  documentId: number;
  channel: PublishingChannelRow;
  doc: PublishDocRow;
  approval: { code: string; issued_at: string; expiry_date: string | null };
  distributionListId: number | null;
  conversion: ConversionResult;
  mailer: PublishMailer;
}

/**
 * Resolve the audience and record one row per recipient — success or failure.
 *
 * ONE ROW PER RECIPIENT is the same contract email_send_recipients (090),
 * webhook_deliveries (066) and crm_distribution_log (032) all state, and it
 * exists so "was it delivered?" is answerable about ONE NAMED PRESCRIBER rather
 * than as a batch average. A compliance question is never about an aggregate.
 *
 * ONE BAD ADDRESS MUST NOT STOP THE LIST. sendRawEmail returns { sent, error }
 * rather than throwing precisely so this holds; a provider outage produces a
 * row per recipient carrying the same error and a publication that is honestly
 * reported as partially delivered rather than silently half-done.
 */
async function deliverToList(
  db: Db, tdb: TenantDb, tenantId: number, input: DeliverInput,
): Promise<ResolvedRecipient[]> {
  if (input.distributionListId === null) return [];

  const recipients = await resolveListMembers(tdb, input.distributionListId);
  if (recipients.length === 0) return [];

  // Only an EMAIL-shaped channel actually sends. For every other channel the
  // recipient row is the record that this audience was targeted — the delivery
  // itself happens in the CRM, on the tablet, or on the printer, and claiming
  // otherwise would put a fiction in the distribution log.
  const sends = input.channel.channel_type === "email";
  const html = sends && input.conversion.filePath ? readPublishedHtml(input.conversion) : null;

  for (const r of recipients) {
    let status = sends ? "pending" : "recorded";
    let failedReason: string | null = null;
    let deliveredAt: string | null = null;

    if (sends) {
      if (!r.recipient_email) {
        status = "failed";
        failedReason = "no_email_address";
      } else if (!html) {
        status = "failed";
        failedReason = "rendered_email_unavailable";
      } else {
        const result = await input.mailer({
          to: r.recipient_email,
          subject: `${input.doc.document_number} — ${input.doc.title}`,
          html,
          tdb,
        });
        status = result.sent ? "delivered" : "failed";
        failedReason = result.sent ? null : (result.error ?? "send_failed");
        deliveredAt = result.sent ? new Date().toISOString() : null;
      }
    }

    await tdb.run(
      `INSERT INTO publication_recipients
         (publication_id, recipient_type, recipient_id, recipient_name,
          recipient_email, country_code, delivery_status, delivered_at, failed_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, CAST(? AS timestamptz), ?)`,
      [
        input.publicationId, r.recipient_type, r.recipient_id, r.recipient_name,
        r.recipient_email, r.country_code, status, deliveredAt, failedReason,
      ],
    );

    if (status === "delivered") {
      await tdb.run(
        `INSERT INTO distribution_tracking
           (publication_id, channel, recipient_type, recipient_id, recipient_name,
            country_code, action)
         VALUES (?, ?, ?, ?, ?, ?, 'delivered')`,
        [
          input.publicationId, input.channel.channel_code, r.recipient_type,
          r.recipient_id === null ? null : String(r.recipient_id),
          r.recipient_name, r.country_code,
        ],
      );
    }
  }

  return recipients;
}

/**
 * Read back the HTML that was just written, so the email channel sends EXACTLY
 * the artifact recorded on the publication — not a second render of it. Two
 * renders is two chances to disagree about what went to a prescriber.
 */
function readPublishedHtml(conversion: ConversionResult): string | null {
  if (conversion.format !== "html" || !conversion.filePath) return null;
  try {
    return fs.readFileSync(path.join(UPLOADS_ROOT, conversion.filePath), "utf8");
  } catch (e) {
    logger.error({ err: (e as Error).message }, "publishing: rendered email unreadable");
    return null;
  }
}

// ---------------------------------------------------------------------------
// Multi-channel
// ---------------------------------------------------------------------------

export interface MultiChannelOutcome {
  channel_id: number;
  channel_code: string;
  channel_name: string;
  ok: boolean;
  result?: PublishResult;
  error?: { code: string; message: string; blockers?: ValidationResult[] };
}

/**
 * Publish to several channels, each INDEPENDENTLY.
 *
 * One channel failing must not stop the others: an author publishing a brochure
 * to print, the website and the brand portal has three separate real-world
 * acts, and an expired image licence that blocks the social post has nothing to
 * do with the print run. The result carries a per-channel verdict rather than a
 * single pass/fail, and the caller renders all three.
 */
export async function publishToChannels(
  db: Db,
  tdb: TenantDb,
  tenantId: number,
  documentId: number,
  requests: Array<{
    channelId: number;
    targetCountries?: string[];
    targetAudiences?: string[];
    acknowledgedWarnings?: string[];
  }>,
  userId: number,
  shared: Omit<PublishOptions, "targetCountries" | "targetAudiences" | "acknowledgedWarnings"> = {},
): Promise<MultiChannelOutcome[]> {
  const out: MultiChannelOutcome[] = [];
  for (const req of requests) {
    const channel = await getChannel(tdb, req.channelId);
    const base = {
      channel_id: req.channelId,
      channel_code: channel?.channel_code ?? String(req.channelId),
      channel_name: channel?.channel_name ?? `Channel ${req.channelId}`,
    };
    try {
      const result = await publishToChannel(db, tdb, tenantId, documentId, req.channelId, userId, {
        ...shared,
        targetCountries: req.targetCountries,
        targetAudiences: req.targetAudiences,
        acknowledgedWarnings: req.acknowledgedWarnings,
      });
      out.push({ ...base, ok: true, result });
    } catch (e) {
      out.push({ ...base, ok: false, error: describePublishError(e) });
    }
  }
  return out;
}

export function describePublishError(
  e: unknown,
): { code: string; message: string; blockers?: ValidationResult[] } {
  if (e instanceof PublishBlockedError) {
    return { code: "publish_blocked", message: e.message, blockers: e.blockers };
  }
  if (e instanceof UnacknowledgedWarningsError) {
    return { code: "warnings_unacknowledged", message: e.message, blockers: e.warnings };
  }
  if (e instanceof NoPublishableContentError) {
    return { code: "no_publishable_content", message: e.message };
  }
  if (e instanceof UnsupportedFormatError) {
    return { code: "unsupported_format", message: e.message };
  }
  if (e instanceof NoApprovalCodeError) {
    return { code: "no_approval_code", message: e.message };
  }
  if (e instanceof ChannelNotFoundError) {
    return { code: "channel_not_found", message: e.message };
  }
  if (e instanceof DocumentNotFoundError) {
    return { code: "document_not_found", message: e.message };
  }
  logger.error({ err: (e as Error).message }, "publishing: unexpected publish failure");
  return { code: "publish_failed", message: (e as Error).message };
}
