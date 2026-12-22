import { startAgentRuntime } from './services/agentStudio/runtime.js';
import "./instrument"; // must be the first import — see instrument.ts
import * as Sentry from "@sentry/node";
import app from "./app";
import { config } from "./config/env";
import { logger } from "./lib/logger";
import { assertCmsSchemaCurrent, db, pool, runMigrations } from "./db/pg/index";
import { runSeed } from "./db/seed";
import { backfillFingerprints } from "./services/duplicate-detector";
import { backfillExpiry, runExpiryNotifier, runSlaBreachNotifier } from "./services/expiry";
import { backfillDocumentStates } from "./services/documentStates";
import { backfillAuditChains, flushAuditOutbox } from "./services/audit";
import { writeError } from "./services/errorLog";
import { autoSyncFromEnv } from "./services/appVersion";
import { logSuperAdminEmailConfigStatus } from "./services/emailConfig";
import { startDatabaseBackupScheduler, startVelocitySnapshotScheduler, startSlaPredictionScheduler, startAgencyPerformanceScheduler, startReportDeliveryScheduler,
  startPublicationExpiryScheduler, startScheduledPublishProcessor, startMalwareScanPoller,
  startRetentionSweepScheduler, startAbandonedUploadCleanupScheduler, startCrmExpirySweeperScheduler, startCrmUnsubscribeRetryScheduler, stopSchedulers } from "./services/scheduler";
import { ensureRenditionProfiles } from "./services/dam/renditionProfiles";
import { runDamExpiryChecks } from "./services/dam/rights-manager";
import { runApprovalCodeExpiry } from "./services/approvalCodeRegistry";
import { cleanupExpiredExportJobs, recoverInterruptedExportJobs } from "./services/dam/export-engine";
import { gracefulShutdown } from "./services/shutdown";
import { logAuditShippingStatus, stopAuditShipping } from "./services/auditShipping";
import { recoverOrphanedBulkJobs } from "./services/bulkJobs";
import { removeStaleCaptureDirs } from "./services/webCapture/chromeCapture";
import { ensureRiskScoreConfig } from "./services/analytics/risk-scorer";
import { ensureBaselineRegulatoryRules } from "./services/compliance/regulatory-engine";
import { ensureBaselineTerminologyRules } from "./services/terminologyRules";
import { ensureBriefTypeGuidance } from "./services/briefTypeGuidance";
import { ensurePublishingChannels } from "./services/publishing/channels";
import { purgeOldActivity } from "./services/analytics/activity-logger";
import { ensureAgencyRole } from "./services/agency/agency-service";
import {
  ensureAgentToolRegistry,
  loadLocalCandidateRecords,
  loadSeedCatalogRecords,
} from "./services/agentStudio/toolSeed";
import { validateWorkflowTemplates } from "./services/agentStudio/templates";

const port = config.port;

async function serveExistingDevelopmentDatabase() {
  if (config.nodeEnv !== "development" || config.agentStudio.isolatedAwsEndpoint || config.agentStudio.regular ||
      !["localhost", "127.0.0.1", "[::1]"].includes(new URL(config.databaseUrl).hostname)) {
    throw new Error("Serve-existing is a loopback development maintenance mode with background work disabled");
  }
  await assertCmsSchemaCurrent();
  validateWorkflowTemplates();
  const server = app.listen(port, "127.0.0.1", () => logger.info({ port, mode: "serve-existing" }, "Server listening"));
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => server.close(() => { void pool.end(); }));
  }
}

async function start() {
  await runMigrations();
  await runSeed();
  // Idempotent backfill: ensure all lifecycles have default_sla_days set.
  // This covers rows created by seeds that ran before migration 054.
  await db.run("UPDATE lifecycles SET default_sla_days = 3 WHERE default_sla_days IS NULL");
  // Idempotent grant: ensure configure_lifecycle_sla is set for all
  // super-admin / tenant-admin / compliance-officer roles, including ones
  // created by seed after migration 053 ran.
  await db.run(`
    INSERT INTO role_permissions (tenant_id, role_id, permission_key)
    SELECT r.tenant_id, r.id, 'configure_lifecycle_sla'
    FROM   roles r
    WHERE  r.slug IN ('super-admin','tenant-admin','compliance-officer')
    ON CONFLICT DO NOTHING
  `);
  // Idempotent grant (migration 118): tenant-admin roles hold binders.manage,
  // including tenant-admin roles created after the migration ran. Other roles
  // get it only when a tenant admin grants it (Admin → Roles).
  await db.run(`
    INSERT INTO role_permissions (tenant_id, role_id, permission_key)
    SELECT r.tenant_id, r.id, 'binders.manage'
    FROM   roles r
    WHERE  r.slug = 'tenant-admin'
    ON CONFLICT DO NOTHING
  `);
  // Idempotent grant (migration 143): tenant-admin roles hold crm_email.approve, so the Roles page
  // shows it on. Any other role gets it only when a tenant admin grants it (Admin -> Roles).
  await db.run(`
    INSERT INTO role_permissions (tenant_id, role_id, permission_key)
    SELECT r.tenant_id, r.id, 'crm_email.approve'
    FROM   roles r
    WHERE  r.slug = 'tenant-admin'
    ON CONFLICT DO NOTHING
  `);
  // Idempotent grant (migration 180): tenant-admin roles hold crm_email.import_html (paste HTML into an
  // email design, edit a Custom HTML block's code). Other roles get it only when a tenant admin grants it.
  await db.run(`
    INSERT INTO role_permissions (tenant_id, role_id, permission_key)
    SELECT r.tenant_id, r.id, 'crm_email.import_html'
    FROM   roles r
    WHERE  r.slug = 'tenant-admin'
    ON CONFLICT DO NOTHING
  `);
  // Idempotent grant (migration 167): tenant-admin roles hold dam.approve_asset (asset approval,
  // withdrawal and email publishing). Other roles get it only when a tenant admin grants it.
  await db.run(`
    INSERT INTO role_permissions (tenant_id, role_id, permission_key)
    SELECT r.tenant_id, r.id, 'dam.approve_asset'
    FROM   roles r
    WHERE  r.slug = 'tenant-admin'
    ON CONFLICT DO NOTHING
  `);
  // Idempotent grant (Agent Studio): tenant-admin roles hold agents.manage,
  // agents.run, and agents.approve. Other roles receive them when granted by an admin.
  await db.run(`
    INSERT INTO role_permissions (tenant_id, role_id, permission_key)
    SELECT r.tenant_id, r.id, perm.key
    FROM   roles r
    CROSS JOIN (VALUES ('agents.manage'), ('agents.run'), ('agents.approve')) AS perm(key)
    WHERE  r.slug = 'tenant-admin'
    ON CONFLICT DO NOTHING
  `);
  await ensureAgentToolRegistry(
    db,
    config.agentStudio.localActivation
      ? [...loadSeedCatalogRecords(), ...loadLocalCandidateRecords()]
      : undefined,
  );
  const stopAgentRuntime = startAgentRuntime();
  // Idempotent: ensure every tenant has the shared "Common" division (slug
  // 'common') — the default bucket for division-based content visibility.
  await db.run(`
    INSERT INTO divisions (tenant_id, name, slug, status)
    SELECT t.id, 'Common', 'common', 'active' FROM tenants t
    ON CONFLICT DO NOTHING
  `);
  // Org hierarchy: every tenant has a default "General" Business Unit; any
  // division without a BU (incl. the just-ensured Common) lands in it.
  await db.run(`
    INSERT INTO business_units (tenant_id, name, slug, status)
    SELECT t.id, 'General', 'general', 'active' FROM tenants t
    ON CONFLICT DO NOTHING
  `);
  await db.run(`
    UPDATE divisions
       SET business_unit_id = (
         SELECT MIN(bu.id) FROM business_units bu
          WHERE bu.tenant_id = divisions.tenant_id AND bu.slug = 'general'
       )
     WHERE business_unit_id IS NULL
  `);
  // DAM: migration 044 seeds rendition profiles for tenants that existed when
  // it ran; this covers tenants created afterwards.
  await ensureRenditionProfiles(db);
  // Innovation Feature 1: migration 053 seeds the 8 risk factors for tenants
  // that existed when it ran; this covers tenants created afterwards.
  await ensureRiskScoreConfig(db);
  // Innovation Feature 4: same gap for the baseline country regulatory rules —
  // migration 056 seeds the tenants that existed when it ran, this covers the rest.
  await ensureBaselineRegulatoryRules(db);
  // AI Feature 1: same gap for the baseline terminology rulebook — migration
  // 060 seeds the tenants that existed when it ran, this covers the rest. It
  // also re-runs the one-time compliance_screening_terms carry-forward, which
  // is NOT EXISTS-guarded and therefore a no-op once done.
  await ensureBaselineTerminologyRules(db);
  // Roadmap #59: same gap for the structured per-content-type brief guidance —
  // migration 075 seeds the tenants that existed when it ran, this covers the
  // rest. ON CONFLICT DO NOTHING, so an admin's own edits are never clobbered.
  await ensureBriefTypeGuidance(db);
  // Publishing: same gap for the twelve seeded publishing channels — migration
  // 091 seeds the tenants that existed when it ran, this covers the rest. A
  // tenant with no channels has no publishing module at all, so this one is
  // load-bearing rather than a nicety. ON CONFLICT DO NOTHING.
  await ensurePublishingChannels(db);
  // Innovation Feature 7: the agency_external role, for tenants created after
  // migration 059 ran. It is seeded with NO stage grants and must stay that way.
  await ensureAgencyRole(db);
  await backfillDocumentStates(db);
  // Fix 5: chain any unchained esignature/transition rows (seed-inserted or
  // pre-existing) — the trigger exception permits exactly this one-time write.
  await backfillAuditChains(db);
  await backfillFingerprints(db);
  await backfillExpiry(db);
  await runExpiryNotifier(db);
  await runSlaBreachNotifier(db);
  await runDamExpiryChecks(db);
  // Migration 050: flip approval codes whose expiry_date has passed.
  try {
    await runApprovalCodeExpiry(db);
  } catch (e) {
    logger.error({ err: (e as Error).message }, "approval-code expiry threw at startup");
  }
  // Bulk document jobs (migration 106): anything a previous process left queued
  // or running cannot be resumed safely (its per-document locks are gone), so
  // it is closed out as failed and its owner notified — before the server
  // accepts requests that could start new jobs.
  try {
    await recoverOrphanedBulkJobs(db);
  } catch (e) {
    logger.error({ err: (e as Error).message }, "bulk jobs: orphan recovery threw at startup");
  }
  // Web capture: a capture the previous process was running left its Chrome
  // profile and partial download behind (its job is failed just above).
  await removeStaleCaptureDirs();
  // Exports (tracker M8): same for export_jobs — a previous process's pending
  // or processing export cannot still be running; mark it failed, delete its
  // partial output and tell the requester.
  try {
    await recoverInterruptedExportJobs(db);
  } catch (e) {
    logger.error({ err: (e as Error).message }, "dam: interrupted-export recovery threw at startup");
  }
  // Sweep export files whose expires_at has passed (also runs on the 24h timer).
  try {
    await cleanupExpiredExportJobs(db);
  } catch (e) {
    logger.error({ err: (e as Error).message }, "dam: export cleanup threw at startup");
  }
  // Platform app version: sync from APP_VERSION / VERSION when auto-sync is on.
  try {
    await autoSyncFromEnv();
  } catch (e) {
    logger.error({ err: (e as Error).message }, "app-version: auto-sync threw");
  }

  logSuperAdminEmailConfigStatus();

  // No-op unless BACKUP_ENABLED (defaults to production-only). Does not take
  // a catch-up run at startup — see scheduler.ts.
  startDatabaseBackupScheduler();
  // Innovation Feature 2: monthly content-velocity snapshot (1st, 04:00).
  startVelocitySnapshotScheduler();
  // Innovation Feature 3: nightly SLA forecast for every in-flight document.
  startSlaPredictionScheduler();
  // Innovation Feature 7: monthly agency performance rollup (1st, 05:00).
  startAgencyPerformanceScheduler();
  // Roadmap #101: nightly scheduled-report delivery (06:00).
  startReportDeliveryScheduler();
  // Publishing feature 5: nightly publication expiry sweep + pre-expiry
  // warnings (07:00). Separate from the document expiry notifier above — that
  // one expires DOCUMENTS, this one expires PUBLICATIONS, and the two are
  // independent facts about different rows.
  startPublicationExpiryScheduler();
  // F16 — nightly retention sweep. Flags, never deletes; legal hold always wins.
  startRetentionSweepScheduler();
  // Publishing feature 8: the scheduled-publish processor, every 5 minutes.
  // The only sub-daily job here — it executes a time a user picked, so a
  // nightly tick would publish a 09:00 Tuesday campaign on Wednesday morning.
  startScheduledPublishProcessor();
  // CMS-250: record the storage provider's malware verdict for new uploads.
  startMalwareScanPoller();
  // M12: remove Upload multiple documents whose file never arrived.
  startAbandonedUploadCleanupScheduler();
  // CRM email template expiry sweep (migration 128): marks approved/published
  // rows as expired when valid_until passes. Runs under a Postgres advisory lock
  // (nightly 08:00) so multi-worker deployments do not duplicate the sweep.
  startCrmExpirySweeperScheduler();
  // Migration 183: Approved Email unsubscribes not yet in Salesforce, every 15 minutes.
  startCrmUnsubscribeRetryScheduler();
  validateWorkflowTemplates();

  const onListening = (err?: Error) => {
    if (err) {
      logger.error({ err }, "Error listening on port");
      process.exit(1);
    }
    logger.info({ port }, "Server listening");
  };
  const server = config.agentStudio.isolatedAwsEndpoint
    ? app.listen(port, "127.0.0.1", onListening)
    : app.listen(port, onListening);

  // M14: one line saying whether audit events are copied to CloudWatch.
  logAuditShippingStatus();

  const auditFlushTimer = setInterval(() => {
    void flushAuditOutbox(db).catch((e) => {
      logger.error({ err: (e as Error).message }, "audit outbox flush threw");
    });
  }, 5000).unref();

  process.on("uncaughtException", (err) => {
    logger.error({ err }, "uncaughtException");
    Sentry.captureException(err); // no-op when SENTRY_DSN is unset
    void writeError({
      severity: "fatal",
      errorCode: "uncaught_exception",
      message: err.message,
      stack: err.stack ?? null,
      source: "startup",
    }).finally(() => process.exit(1));
  });
  process.on("unhandledRejection", (reason) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    logger.error({ err }, "unhandledRejection");
    Sentry.captureException(err); // no-op when SENTRY_DSN is unset
    void writeError({
      severity: "error",
      errorCode: "unhandled_rejection",
      message: err.message,
      stack: err.stack ?? null,
      source: "startup",
    });
  });

  // Run the expiry notifier once every 24 hours.
  const ONE_DAY_MS = 24 * 60 * 60 * 1000;
  const dailyTimer = setInterval(() => {
    void (async () => {
      try { await runExpiryNotifier(db); } catch (e) {
        logger.error({ err: (e as Error).message }, "expiry: daily notifier threw");
      }
      try { await runSlaBreachNotifier(db); } catch (e) {
        logger.error({ err: (e as Error).message }, "sla-breach: daily notifier threw");
      }
      try { await runDamExpiryChecks(db); } catch (e) {
        logger.error({ err: (e as Error).message }, "dam: daily expiry sweep threw");
      }
      try { await runApprovalCodeExpiry(db); } catch (e) {
        logger.error({ err: (e as Error).message }, "approval-code: daily expiry sweep threw");
      }
      try { await cleanupExpiredExportJobs(db); } catch (e) {
        logger.error({ err: (e as Error).message }, "dam: daily export cleanup threw");
      }
      // Innovation Feature 6: the activity feed is a 30-day dashboard cache,
      // not an audit trail — purge anything older. (system_audit_log and
      // document_transitions are never purged; see migration 058.)
      try { await purgeOldActivity(db); } catch (e) {
        logger.error({ err: (e as Error).message }, "activity-feed: daily purge threw");
      }
    })();
  }, ONE_DAY_MS).unref();

  // Tracker M8: graceful shutdown on SIGTERM (platform) and SIGINT (pm2's
  // default stop/restart signal). A second signal exits at once.
  let shuttingDown = false;
  const onSignal = (signal: NodeJS.Signals) => {
    if (shuttingDown) {
      logger.warn({ signal }, "shutdown: second signal — exiting immediately");
      process.exit(1);
    }
    shuttingDown = true;
    void gracefulShutdown({
      server,
      reason: signal,
      stopSchedulers: async () => {
        clearInterval(auditFlushTimer);
        clearInterval(dailyTimer);
        await stopAgentRuntime();
        await stopSchedulers();
      },
      // M14: after the outbox, ship the CloudWatch copy's remaining buffer.
      beforeClose: async () => {
        try { await flushAuditOutbox(db); } finally { await stopAuditShipping(); }
      },
      closeDb: () => pool.end(),
    }).then(
      (r) => {
        logger.info(r, "shutdown: complete");
        process.exit(0);
      },
      (err) => {
        logger.error({ err }, "shutdown: failed");
        process.exit(1);
      },
    );
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
}

const startup = process.argv.includes("--serve-existing") ? serveExistingDevelopmentDatabase : start;
startup().catch((err) => {
  logger.error({ err }, "Fatal startup error");
  process.exit(1);
});
