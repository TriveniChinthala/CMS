import { db, pool } from "../db/pg/index";
import { logger } from "../lib/logger";

/**
 * CRM Email Template expiry sweep, hourly.
 *
 * Marks every crm_email_template_lifecycle row with crm_status = 'approved' or 'published' AND a valid_until in the
 * past as 'expired'. Runs under a Postgres advisory lock (pg_try_advisory_xact_lock) so only ONE instance across
 * any number of workers executes the tick; the rest skip it. After the sweep it tells Salesforce about every
 * template that was live there (the iPad keeps offering it otherwise) and reclaims stale buckets of the
 * integration API's in-memory rate-limit store.
 *
 * No catch-up run at startup: missing a tick degrades gracefully, the next hourly run catches what is still past due.
 */
const ADVISORY_LOCK_KEY = 9_000_000_001;
const RATE_LIMIT_WINDOW_MS = 60_000; // must match routes/integrations.ts
const ONE_HOUR_MS = 60 * 60 * 1000;

export async function runCrmExpirySweep(): Promise<{ expired: number; skipped: boolean }> {
  // One dedicated client for the transaction-scoped lock: a pooled connection can never leak it.
  const client = await pool.connect();
  let expiredRows: Array<{ id: number; tenant_id: number; prev_status: string }> = [];
  try {
    await client.query("BEGIN");
    const lockRes = await client.query<{ acquired: boolean }>("SELECT pg_try_advisory_xact_lock($1) AS acquired", [ADVISORY_LOCK_KEY]);
    if (!lockRes.rows[0]?.acquired) {
      await client.query("ROLLBACK");
      return { expired: 0, skipped: true };
    }
    const now = new Date().toISOString().replace("T", " ").slice(0, 19);
    // prev_status tells which rows were live in the CRM, so Salesforce can be told afterwards.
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
    expiredRows = result.rows as typeof expiredRows;
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }

  // A failure to tell Salesforce is logged and left for an admin: the CMS already refuses to send it.
  const live = expiredRows.filter((r) => r.prev_status === "published");
  if (live.length > 0) {
    const { pushLifecycleStatusToCrm } = await import("./crmEmailTemplates.js");
    const { getTenantDb } = await import("../db/pg/tenantDb.js");
    for (const row of live) {
      try {
        const tdb = getTenantDb(db, row.tenant_id);
        const lc = await tdb.get<import("./crmEmailTemplates.js").CrmEmailTemplateLifecycle>(
          "SELECT * FROM crm_email_template_lifecycle WHERE id = ? AND tenant_id = ?",
          [row.id, row.tenant_id],
        );
        if (lc) await pushLifecycleStatusToCrm(tdb, lc, "Expired");
      } catch (err) {
        logger.error({ err, lifecycleId: row.id, tenantId: row.tenant_id }, "crm-expiry: could not notify Salesforce of expired template");
      }
    }
    // The Publishing dashboards: an expired email is no longer live on the email channel.
    const { syncCrmEmailPublications } = await import("./crmEmailPublication.js");
    for (const tenantId of new Set(live.map((r) => r.tenant_id))) {
      await syncCrmEmailPublications(getTenantDb(db, tenantId))
        .catch((err) => logger.warn({ err, tenantId }, "crm-expiry: could not update email publication records"));
    }
  }

  let rlSwept = 0;
  try {
    const { inMemoryRateLimitStore } = await import("../routes/integrations.js");
    rlSwept = inMemoryRateLimitStore.sweep(RATE_LIMIT_WINDOW_MS);
  } catch {
    /* store not initialised: harmless */
  }
  logger.info({ expired: expiredRows.length, rlBucketsSwept: rlSwept }, "crm-expiry: hourly sweep completed");
  return { expired: expiredRows.length, skipped: false };
}

export function startCrmExpirySweeperScheduler(): void {
  setInterval(() => {
    runCrmExpirySweep().catch((err) => logger.error({ err }, "crm-expiry: hourly sweep failed"));
  }, ONE_HOUR_MS).unref();
  logger.info("crm-expiry: hourly sweep scheduled");
}
