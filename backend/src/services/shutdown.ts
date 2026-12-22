/**
 * Graceful shutdown (tracker M8).
 *
 * pm2 (deploys, `pm2 restart`) sends SIGINT and the platform sends SIGTERM;
 * index.ts wires both to gracefulShutdown. The sequence:
 *   1. mark the process as shutting down — the bulk-job and export queues
 *      start nothing new, and new jobs are refused with 503 server_restarting;
 *   2. stop accepting HTTP connections (server.close) and stop the schedulers;
 *   3. wait, up to the drain timeout, for running bulk jobs, running exports
 *      and in-flight requests to finish;
 *   4. run the final hooks (audit outbox flush, DB pool close).
 * Anything still running at the timeout keeps its queued/running/processing
 * row, which boot recovery (recoverOrphanedBulkJobs,
 * recoverInterruptedExportJobs) closes out as failed and notifies.
 *
 * The drain timeout must stay below the process manager's kill timeout
 * (pm2 kill_timeout — see scripts/deploy.sh), or the drain is cut short by
 * SIGKILL.
 */
import type { Server } from "node:http";
import { logger } from "../lib/logger.js";
import { beginShutdown } from "../lib/shutdown.js";
import { waitForBulkJobsIdle } from "./bulkJobs.js";
import { waitForExportsIdle } from "./dam/export-engine.js";

function envNonNegativeInt(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = raw === undefined || raw === "" ? NaN : Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/** How long a shutdown waits for running work (SHUTDOWN_DRAIN_MS overrides). */
export const SHUTDOWN_DRAIN_MS = envNonNegativeInt("SHUTDOWN_DRAIN_MS", 60_000);

export interface GracefulShutdownOptions {
  /** The listening HTTP server, if any. */
  server?: Pick<Server, "close"> & Partial<Pick<Server, "closeIdleConnections" | "closeAllConnections">> | null;
  timeoutMs?: number;
  /** Resolves when no job is running. Default: bulk jobs AND exports idle. */
  waitForJobs?: () => Promise<void>;
  /** Stop cron/interval schedulers from picking up new work. */
  stopSchedulers?: () => unknown;
  /** Runs after the drain (or its timeout), before closeDb — e.g. a last audit flush. */
  beforeClose?: () => Promise<unknown>;
  /** Close the DB pool. */
  closeDb?: () => Promise<unknown>;
  reason?: string;
}

export interface GracefulShutdownResult {
  /** True when everything finished inside the timeout. */
  drained: boolean;
  elapsedMs: number;
}

export async function gracefulShutdown(opts: GracefulShutdownOptions = {}): Promise<GracefulShutdownResult> {
  const started = Date.now();
  const timeoutMs = opts.timeoutMs ?? SHUTDOWN_DRAIN_MS;
  const waitForJobs = opts.waitForJobs
    ?? (() => Promise.all([waitForBulkJobsIdle(), waitForExportsIdle()]).then(() => undefined));
  logger.info({ reason: opts.reason, timeoutMs }, "shutdown: draining — no new jobs or connections accepted");

  beginShutdown();

  const server = opts.server ?? null;
  const serverClosed = server
    ? new Promise<void>((resolve) => {
        server.close(() => resolve());
        // Keep-alive sockets with no request in flight would otherwise hold
        // close() open until they time out.
        server.closeIdleConnections?.();
      })
    : Promise.resolve();

  try {
    await opts.stopSchedulers?.();
  } catch (err) {
    logger.warn({ err: (err as Error).message }, "shutdown: stopping schedulers threw");
  }

  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); });
  const work = Promise.all([
    waitForJobs().then(() => server?.closeIdleConnections?.()),
    serverClosed,
  ]).then(() => true as const);
  const drained = await Promise.race([work, timedOut]);
  clearTimeout(timer);

  if (drained) {
    logger.info({ elapsedMs: Date.now() - started }, "shutdown: drained — all running jobs finished");
  } else {
    logger.warn(
      { timeoutMs },
      "shutdown: drain timed out — jobs still running are left for boot recovery (marked failed, owners notified)",
    );
    server?.closeAllConnections?.();
  }

  try {
    await opts.beforeClose?.();
  } catch (err) {
    logger.warn({ err: (err as Error).message }, "shutdown: final hook threw");
  }
  try {
    await opts.closeDb?.();
  } catch (err) {
    logger.warn({ err: (err as Error).message }, "shutdown: closing the DB pool threw");
  }
  return { drained, elapsedMs: Date.now() - started };
}
