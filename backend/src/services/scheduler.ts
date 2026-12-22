import cron from "node-cron";
import { db, pool } from "../db/pg/index";
import { runDatabaseBackup } from "./backup";
import { snapshotAllTenantsForPreviousMonth } from "./analytics/velocity-engine";
import { predictAllInFlightDocuments } from "./analytics/sla-predictor";
import { computeAllAgencyPerformanceForPreviousMonth } from "./agency/agency-service";
import { processDueReportSchedules } from "./reportSchedule";
import { runPublicationExpiry } from "./publishing/expiry-publisher";
import { processScheduledPublications } from "./publishing/scheduled-publisher";
import { runRetentionSweep } from "./retention";
import { checkPendingScans } from "./malwareScan";
import { sweepAbandonedUploads } from "./abandonedUploads";
import { config } from "../config/env";
import { logger } from "../lib/logger";

/**
 * Nightly PostgreSQL backup at 03:00 server-local, well outside normal
 * business hours across every tenant this app currently serves.
 *
 * Safe while this app runs as ONE PM2 fork-mode instance; N cluster workers
 * would each take their own dump and would need a leader-election guard
 * first.
 *
 * Deliberately does NOT run once at startup, unlike some of the other jobs in
 * this file. A backup is neither cheap nor idempotent: a PM2 restart loop
 * would turn "once a night" into "a full pg_dump every time the process
 * comes up", which is a real way to hurt a production database. Catching up
 * a missed night is a deliberate operator action — run `tsx scripts/backup-db.ts`.
 *
 * Off by default outside production (BACKUP_ENABLED).
 */
export function startDatabaseBackupScheduler(): void {
  if (!config.backup.enabled) {
    logger.info(
      { nodeEnv: config.nodeEnv },
      "backup: nightly job disabled (set BACKUP_ENABLED=true to enable)",
    );
    return;
  }
  if (!config.backup.s3Bucket) {
    logger.warn(
      "backup: BACKUP_S3_BUCKET is not configured — nightly dumps will be kept on local disk only",
    );
  }
  cron.schedule("0 3 * * *", () => {
    logger.info("backup: nightly job starting");
    // runDatabaseBackup never rejects; it reports failure in its result and in
    // the backup_runs table. The catch is belt-and-braces.
    runDatabaseBackup()
      .then((r) => logger.info({ result: r }, "backup: nightly job finished"))
      .catch((err) => logger.error({ err }, "backup: nightly job threw"));
  });
  logger.info("backup: nightly job scheduled for 03:00 server-local");
}

/**
 * Monthly content-velocity snapshot — 1st of each month at 04:00 server-local,
 * for the month just ended. An hour after the backup window so a long pg_dump
 * and a full-history transition scan never overlap.
 *
 * Same single-process caveat as the jobs above: safe while this app runs as ONE
 * PM2 fork-mode instance; N cluster workers would need a leader-election guard.
 *
 * Unlike the adoption snapshot this takes no catch-up run at startup. The
 * snapshot's whole purpose is to freeze a period as it was measured, so
 * recomputing a past month on every process restart would defeat it; a missed
 * month is a deliberate operator action (call saveMonthlyVelocitySnapshot
 * directly). getVelocityTrend already falls back to a live computation for any
 * month with no stored snapshot, so a missed night degrades to "computed from
 * today's data" rather than to a hole in the chart.
 */
export function startVelocitySnapshotScheduler(): void {
  cron.schedule("0 4 1 * *", () => {
    logger.info("velocity: monthly snapshot job starting");
    snapshotAllTenantsForPreviousMonth(db)
      .then(() => logger.info("velocity: monthly snapshot job completed"))
      .catch((err) => logger.error({ err }, "velocity: monthly snapshot job failed"));
  });
  logger.info("velocity: monthly snapshot scheduled for 04:00 on the 1st");
}

/**
 * Nightly SLA forecast — 01:00 server-local, an hour before the adoption
 * snapshot. Recomputes the predicted completion date for every in-flight
 * document so the Insights "at risk" widget and the per-document badge are
 * fresh each morning without every page view paying for a model run.
 *
 * Same single-process caveat as the jobs above. Takes no catch-up run at
 * startup: the per-document endpoint computes on demand when no stored
 * prediction exists, so a missed night degrades to "computed on first view".
 */
export function startSlaPredictionScheduler(): void {
  cron.schedule("0 1 * * *", () => {
    logger.info("sla-forecast: nightly batch starting");
    predictAllInFlightDocuments(db)
      .then((n) => logger.info({ predictions: n }, "sla-forecast: nightly batch completed"))
      .catch((err) => logger.error({ err }, "sla-forecast: nightly batch failed"));
  });
  logger.info("sla-forecast: nightly batch scheduled for 01:00 server-local");
}

/**
 * Monthly agency performance rollup — 1st of each month at 05:00 server-local,
 * for the month just ended. After the velocity snapshot, which it does not
 * depend on but shares a data source with.
 *
 * Same single-process caveat as the jobs above.
 */
export function startAgencyPerformanceScheduler(): void {
  cron.schedule("0 5 1 * *", () => {
    logger.info("agency-performance: monthly rollup starting");
    computeAllAgencyPerformanceForPreviousMonth(db)
      .then(() => logger.info("agency-performance: monthly rollup completed"))
      .catch((err) => logger.error({ err }, "agency-performance: monthly rollup failed"));
  });
  logger.info("agency-performance: monthly rollup scheduled for 05:00 on the 1st");
}

/**
 * Scheduled report delivery — Roadmap #101. Nightly at 06:00 server-local,
 * after the five jobs above, so a tick that has to typeset PDFs and wait on an
 * SMTP server never overlaps the backup window or the analytics rollups.
 *
 * ONE TICK, NOT ONE TIMER PER SCHEDULE. The job asks the database which
 * schedules are due and processes those — the same shape every job in this file
 * uses. Registering a cron entry per schedule would mean the process had to be
 * restarted (or a registry kept in sync) whenever a user created one, and N
 * tenants' schedules would become N timers.
 *
 * DAILY IS ENOUGH because the frequencies on offer are daily, weekly and
 * monthly: the finest-grained schedule this feature can express fires once a
 * day, so a finer tick would only re-ask a question whose answer had not
 * changed. If a sub-daily frequency is ever added, this cron expression is the
 * one thing that has to change with it.
 *
 * Same single-process caveat as every job above: safe while this app runs as
 * ONE PM2 fork-mode instance. It matters slightly more here than for the
 * others, because the others are idempotent recomputations and this one SENDS
 * EMAIL — two workers would deliver every report twice. If this ever runs in
 * cluster mode, this job needs a leader-election guard before the others do.
 *
 * No catch-up run at startup, for the same reason the backup job takes none: a
 * PM2 restart loop would turn "one report a night" into "a report every time
 * the process comes up", into somebody's inbox.
 */
export function startReportDeliveryScheduler(): void {
  cron.schedule("0 6 * * *", () => {
    logger.info("report-schedule: nightly delivery starting");
    // processDueReportSchedules catches per schedule and never rejects for a
    // single failing delivery; this catch is for the query that finds them.
    processDueReportSchedules(db)
      .then((outcomes) => {
        const delivered = outcomes.filter((o) => o.status === "delivered").length;
        const failed = outcomes.filter((o) => o.status === "failed").length;
        const skipped = outcomes.filter((o) => o.status === "skipped").length;
        logger.info(
          { due: outcomes.length, delivered, failed, skipped },
          "report-schedule: nightly delivery completed",
        );
      })
      .catch((err) => logger.error({ err }, "report-schedule: nightly delivery failed"));
  });
  logger.info("report-schedule: nightly delivery scheduled for 06:00 server-local");
}

/**
 * Publication expiry sweep — nightly at 07:00 server-local, after the scheduled
 * report delivery at 06:00 and clear of the whole analytics/backup block.
 *
 * DAILY IS THE RIGHT GRAIN, and deliberately so: the thresholds this job acts
 * on are 90, 30 and 7 CALENDAR DAYS, so the finest question it can answer
 * changes once a day. A finer tick would re-ask a question whose answer had not
 * moved. The scheduled-PUBLISH processor is the one that needs minutes, and it
 * is a separate job below for exactly that reason.
 *
 * 07:00 rather than 02:00 matters more here than for the analytics jobs,
 * because this one SENDS MAIL that people are expected to act on. A notice that
 * "material expires in 7 days" lands better at the start of a working day than
 * at two in the morning, and it arrives ahead of the first person opening their
 * inbox in the deployment's own timezone.
 *
 * Same single-process caveat as every job in this file: safe while this app
 * runs as ONE PM2 fork-mode instance. It matters here as much as it does for
 * the report delivery, because two workers would unpublish the same material
 * twice (harmless — the UPDATE is idempotent on status) and warn the same
 * owners twice (not harmless).
 *
 * NO CATCH-UP RUN AT STARTUP, for the same reason the backup and the report
 * delivery take none: a PM2 restart loop would turn "one warning a night" into
 * "a warning every time the process comes up", into somebody's inbox. Missing a
 * night degrades gracefully — the next sweep expires everything still past due,
 * and the threshold flags mean no warning is sent twice.
 */
export function startPublicationExpiryScheduler(): void {
  cron.schedule("0 7 * * *", () => {
    logger.info("publication-expiry: nightly sweep starting");
    runPublicationExpiry(db)
      .then((r) => logger.info(
        { expired: r.expired, warned: r.warned, documents: r.documentsAffected.length },
        "publication-expiry: nightly sweep completed",
      ))
      .catch((err) => logger.error({ err }, "publication-expiry: nightly sweep failed"));
  });
  logger.info("publication-expiry: nightly sweep scheduled for 07:00 server-local");
}

/**
 * Scheduled-publish processor — every five minutes.
 *
 * THE ONLY SUB-DAILY JOB IN THIS FILE, and it earns that on a different basis
 * from every other one here. The rest recompute aggregates or send digests, so
 * a day's granularity is the finest their inputs change at. This one executes a
 * time the USER PICKED: somebody books a campaign for 09:00 on Tuesday, and a
 * nightly tick would publish it at 07:00 on Wednesday. Five minutes is the
 * coarsest interval where "scheduled for 09:00" is honest.
 *
 * Five minutes rather than one: the tick's first act is a single indexed query
 * asking whether anything is due, which on almost every run answers "no". One
 * minute would be twelve times that query for no improvement anybody can
 * perceive in a publishing calendar.
 *
 * TWO LAYERS AGAINST A DOUBLE-SEND, not one. The correctness guarantee is the
 * atomic `UPDATE ... WHERE id = ? AND status = 'scheduled'` inside
 * materialisePublication (see PublicationAlreadyClaimedError there) — whoever's
 * UPDATE lands first wins the row, and the loser stops before deliverToList
 * ever runs, so no recipient gets two copies. That guarantee holds even across
 * multiple processes, because it lives in the database, not in this process's
 * memory.
 *
 * The `running` flag below is a SECOND, cheaper layer on top of that, scoped to
 * this one process: without it, a conversion slow enough to still be in flight
 * when the next tick fires would start a second, wholly redundant conversion
 * (and re-run all ten validation checks a second time) for every still-due row,
 * only to have its final UPDATE lose the race and throw
 * PublicationAlreadyClaimedError. The flag skips that wasted work entirely
 * rather than relying on the DB guard to discard it after the fact. It is not
 * a substitute for the DB-level guard — a second Node process would not see
 * this process's flag — which is exactly why both layers exist.
 *
 * No catch-up run at startup: the five-minute tick IS the catch-up. A restart
 * at 09:03 publishes the 09:00 schedule at 09:05, which is the behaviour a
 * startup run would produce anyway, without the restart-loop hazard.
 */
export function startScheduledPublishProcessor(): void {
  let running = false;
  cron.schedule("*/5 * * * *", () => {
    if (running) {
      logger.warn(
        "scheduled-publish: previous tick still running, skipping this one",
      );
      return;
    }
    running = true;
    processScheduledPublications(db)
      .then((r) => {
        if (r.processed > 0) {
          logger.info(
            { processed: r.processed, published: r.published, failed: r.failed },
            "scheduled-publish: tick completed",
          );
        }
      })
      .catch((err) => logger.error({ err }, "scheduled-publish: tick failed"))
      .finally(() => { running = false; });
  });
  logger.info("scheduled-publish: processor scheduled every 5 minutes");
}

/**
 * Retention sweep — nightly at 04:30 server-local (F16).
 *
 * WHAT IT DOES AND, MORE IMPORTANTLY, DOES NOT DO: it finds archived documents
 * whose configured retention window has run out and FLAGS them for a human in
 * retention_review_items. It deletes nothing, ever. See services/retention.ts
 * for why an automated job that destroyed approved promotional material would be
 * the compliance incident rather than the control.
 *
 * Legal hold is checked before any retention date, using the fail-closed
 * isUnderLegalHold — so the failure mode is "we did not flag something we could
 * have", never "we flagged something that was preserved".
 *
 * DAILY IS THE RIGHT GRAIN, like the publication-expiry sweep it sits beside:
 * the finest question it can answer is "has this document passed a date measured
 * in years?", which changes once a day.
 *
 * 04:30 rather than 07:00: unlike the expiry sweep this one sends no mail. It
 * writes queue rows somebody reads on the retention dashboard when they choose
 * to, so it belongs in the quiet analytics block rather than at the start of a
 * working day. The half-hour offset keeps it clear of the 04:00 monthly velocity
 * snapshot on the first of the month.
 *
 * Same single-process caveat as every job in this file. No catch-up run at
 * startup: the flag rows are idempotent (ON CONFLICT DO NOTHING on
 * document+policy), so a missed night is caught up by the next sweep with no
 * duplicates — and a restart loop therefore costs nothing but a repeated scan.
 */
export function startRetentionSweepScheduler(): void {
  cron.schedule("30 4 * * *", () => {
    logger.info("retention: nightly sweep starting");
    runRetentionSweep(db)
      .then((r) => logger.info({ result: r }, "retention: nightly sweep completed"))
      .catch((err) => logger.error({ err }, "retention: nightly sweep failed"));
  });
  logger.info("retention: nightly sweep scheduled for 04:30 server-local");
}

/**
 * Malware scan results (CMS-250), every 2 minutes.
 *
 * The cloud provider (GuardDuty Malware Protection for S3) scans each upload
 * within seconds to minutes and tags the object; this reads those tags for
 * every 'pending' asset and records the verdict (services/malwareScan.ts).
 * Frequent because an infected file should be flagged while its uploader is
 * still looking at it. A tick on an idle system is one indexed query.
 */
export function startMalwareScanPoller(): void {
  let running = false;
  cron.schedule("*/2 * * * *", () => {
    if (running) return;
    running = true;
    checkPendingScans(db)
      .then((r) => {
        if (r.resolved > 0) logger.info(r, "malware-scan: results recorded");
        if (r.infected > 0) logger.warn({ infected: r.infected }, "malware-scan: infected files blocked");
      })
      .catch((err) => logger.error({ err }, "malware-scan: tick failed"))
      .finally(() => { running = false; });
  });
  logger.info("malware-scan: result poller scheduled every 2 minutes");
}

/**
 * Abandoned "Upload multiple" documents (tracker M12), hourly at :17.
 *
 * The page discards a document itself when its file's upload is cancelled or
 * fails; this catches the case where the browser never came back (tab closed
 * mid-upload). Only documents Upload multiple marked as waiting for their file
 * (documents.pending_upload), older than ABANDONED_UPLOAD_CLEANUP_AGE_HOURS
 * (default 24) and still unused shells are removed, each audited — see
 * services/abandonedUploads.ts. Off with ABANDONED_UPLOAD_CLEANUP_ENABLED=false.
 * Stopped with every other task by stopSchedulers (M8).
 */
export function startAbandonedUploadCleanupScheduler(): void {
  const { enabled, ageHours } = config.abandonedUploadCleanup;
  if (!enabled) {
    logger.info("abandoned-upload: cleanup disabled (ABANDONED_UPLOAD_CLEANUP_ENABLED)");
    return;
  }
  let running = false;
  cron.schedule("17 * * * *", () => {
    if (running) return;
    running = true;
    sweepAbandonedUploads({ olderThanHours: ageHours })
      .then((r) => { if (r.examined > 0) logger.info(r, "abandoned-upload: cleanup tick"); })
      .catch((err) => logger.error({ err }, "abandoned-upload: cleanup tick failed"))
      .finally(() => { running = false; });
  });
  logger.info({ ageHours }, "abandoned-upload: cleanup scheduled hourly");
}

/**
 * Graceful shutdown (tracker M8): stop every cron task above from firing
 * again. A tick already running is not interrupted; the process exits after
 * the drain regardless.
 */
export async function stopSchedulers(): Promise<number> {
  const tasks = [...cron.getTasks().values()];
  for (const t of tasks) {
    try { await t.stop(); } catch (err) { logger.warn({ err }, "scheduler: could not stop a task"); }
  }
  return tasks.length;
}

/**
 * CRM Email Template expiry sweep — nightly at 08:00 server-local.
 *
 * Marks every crm_email_template_lifecycle row with crm_status = 'approved' or
 * 'published' AND a valid_until in the past as 'expired'. Runs under a Postgres
 * advisory lock (pg_try_advisory_lock) so only ONE instance across any number of
 * workers will execute the sweep tick — the rest skip it immediately.
 *
 * Rate-limit store lazy expiry: after the DB sweep, reclaims memory in the
 * in-memory rate-limit store by removing stale buckets. This is wrapped in the
 * same advisory lock so the log noise comes from one worker only.
 *
 * No catch-up run at startup: missing a night degrades gracefully — the sweep
 * catches everything still past-due on the next nightly run.
 */
export function startCrmExpirySweeperScheduler(): void {
  // Stable, unique advisory lock key for this sweep job (arbitrary integer).
  const ADVISORY_LOCK_KEY = 9_000_000_001;
  const RATE_LIMIT_WINDOW_MS = 60_000; // must match integrations.ts

  // Run hourly at minute 0
  cron.schedule("0 * * * *", () => {
    logger.info("crm-expiry: hourly sweep starting");

    (async () => {
      // Hold one dedicated client for the transaction-scoped advisory lock.
      // pg_try_advisory_xact_lock automatically releases on COMMIT / ROLLBACK,
      // guaranteeing a pooled connection can never leak the lock.
      const client = await pool.connect();
      let expiredRows: Array<{ id: number; tenant_id: number; prev_status: string }> = [];
      try {
        await client.query("BEGIN");
        const lockRes = await client.query<{ acquired: boolean }>(
          "SELECT pg_try_advisory_xact_lock($1) AS acquired",
          [ADVISORY_LOCK_KEY],
        );
        if (!lockRes.rows[0]?.acquired) {
          logger.info("crm-expiry: advisory xact lock held by another worker, skipping tick");
          await client.query("ROLLBACK");
          return;
        }

        const now = new Date().toISOString().replace("T", " ").slice(0, 19);

        // Expire all approved/published rows whose valid_until has passed.
        // prev_status tells us which ones were live in the CRM so we can tell
        // Salesforce afterwards (the iPad keeps offering them otherwise).
        const result = await client.query(
          `WITH prev AS (
             SELECT id, crm_status AS prev_status
               FROM crm_email_template_lifecycle
              WHERE crm_status IN ('approved', 'published')
                AND valid_until IS NOT NULL
                AND valid_until < $1
              FOR UPDATE
           )
           UPDATE crm_email_template_lifecycle l
              SET crm_status = 'expired',
                  updated_at = $1
             FROM prev
            WHERE l.id = prev.id
        RETURNING l.id, l.tenant_id, prev.prev_status`,
          [now],
        );
        expiredRows = result.rows as Array<{ id: number; tenant_id: number; prev_status: string }>;
        const expired = result.rowCount ?? 0;

        await client.query("COMMIT");

        // Tell Salesforce about every template that was live in the CRM, through the outbox (P0-4): delivered now
        // when Salesforce answers, otherwise retried with back-off and an admin alert. Never logged and forgotten.
        const liveRows = expiredRows.filter((r) => r.prev_status === "published");
        if (liveRows.length > 0) {
          const { enqueueCrmStatus, processCrmStatusOutbox } = await import("./crmEmailStatusSync.js");
          const { getTenantDb } = await import("../db/pg/tenantDb.js");
          for (const row of liveRows) {
            try {
              await enqueueCrmStatus(getTenantDb(db, row.tenant_id), row.id, "Expired", "validity ended");
            } catch (err) {
              logger.error({ err, lifecycleId: row.id, tenantId: row.tenant_id }, "crm-expiry: could not queue the Expired status");
            }
          }
          await processCrmStatusOutbox(db).catch((err) => logger.error({ err }, "crm-expiry: outbox delivery failed"));
          // The Publishing dashboards: an expired email is no longer live on the email channel.
          const { syncCrmEmailPublications } = await import("./crmEmailPublication.js");
          for (const tenantId of new Set(liveRows.map((r) => r.tenant_id))) {
            await syncCrmEmailPublications(getTenantDb(db, tenantId))
              .catch((err) => logger.warn({ err, tenantId }, "crm-expiry: could not update email publication records"));
          }
        }

        // Lazy expiry sweep for the in-memory rate-limit store.
        let rlSwept = 0;
        try {
          const { inMemoryRateLimitStore } = await import("../routes/integrations.js");
          rlSwept = inMemoryRateLimitStore.sweep(RATE_LIMIT_WINDOW_MS);
        } catch {
          /* store not yet initialised or import failed — harmless */
        }

        logger.info({ expired, rlBucketsSwept: rlSwept }, "crm-expiry: hourly sweep completed");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        logger.error({ err }, "crm-expiry: hourly sweep failed");
      } finally {
        client.release();
      }
    })().catch((err) => logger.error({ err }, "crm-expiry: hourly sweep worker failed"));
  });

  logger.info("crm-expiry: hourly sweep scheduled (0 * * * *)");

  // P0-3 / P0-4: every 15 minutes, reconcile what the CRM was told, expire templates whose linked documents were
  // recalled, and deliver the outbox (services/crmEmailStatusSync.ts).
  let statusSyncRunning = false;
  cron.schedule("*/15 * * * *", () => {
    if (statusSyncRunning) return;
    statusSyncRunning = true;
    import("./crmEmailStatusSync.js")
      .then(({ runCrmStatusSync }) => runCrmStatusSync(db))
      .then((r) => { if (r.reconciled + r.expired + r.delivered + r.pending + r.failed > 0) logger.info(r, "crm-status-sync: tick"); })
      .catch((err) => logger.error({ err }, "crm-status-sync: tick failed"))
      .finally(() => { statusSyncRunning = false; });
  });
  logger.info("crm-status-sync: scheduled (*/15 * * * *)");

  // P1-12: re-certification reminders 30, 7 and 1 day(s) before an Approved Email expires.
  cron.schedule("30 7 * * *", () => {
    import("./crmEmailExpiryReminders.js")
      .then(({ runCrmEmailExpiryReminders }) => runCrmEmailExpiryReminders(db))
      .catch((err) => logger.error({ err }, "crm-email-expiry: reminders failed"));
  });
  logger.info("crm-email-expiry: reminders scheduled (30 7 * * *)");
}


/**
 * Approved Email unsubscribes (migration 183) that have not reached Salesforce yet: retried every 15 minutes, under
 * an advisory lock so one worker runs it. Tenant admins are alerted once when one is overdue (retryPendingUnsubscribes).
 */
export function startCrmUnsubscribeRetryScheduler(): void {
  const ADVISORY_LOCK_KEY = 9_000_000_183;
  cron.schedule("*/15 * * * *", () => {
    (async () => {
      const client = await pool.connect();
      try {
        const got = await client.query("SELECT pg_try_advisory_lock($1) AS ok", [ADVISORY_LOCK_KEY]);
        if (!got.rows[0]?.ok) return;
        try {
          const { retryPendingUnsubscribes } = await import("./crmEmailUnsubscribe.js");
          const r = await retryPendingUnsubscribes();
          if (r.pushed || r.pending) logger.info(r, "crm-unsubscribe: retry run");
        } finally {
          await client.query("SELECT pg_advisory_unlock($1)", [ADVISORY_LOCK_KEY]);
        }
      } catch (err) {
        logger.error({ err: (err as Error).message }, "crm-unsubscribe: retry run failed");
      } finally {
        client.release();
      }
    })();
  });
}
