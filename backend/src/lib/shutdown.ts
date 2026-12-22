/**
 * Process-wide "we are shutting down" flag (tracker M8).
 *
 * Set once by gracefulShutdown (services/shutdown.ts) when SIGTERM/SIGINT
 * arrives. From then on the bulk-job and export queues start nothing new and
 * refuse new jobs, so the drain only has to wait for work already running.
 * Kept dependency-free so the job modules can import it without a cycle.
 */

let shuttingDown = false;
const hooks: Array<() => void> = [];

export function isShuttingDown(): boolean {
  return shuttingDown;
}

/** Run `fn` the moment shutdown begins — for work that should stop rather than
 *  be drained (e.g. a running web capture: it aborts and its job fails). */
export function onShutdown(fn: () => void): void {
  hooks.push(fn);
}

export function beginShutdown(): void {
  shuttingDown = true;
  for (const fn of hooks) {
    try { fn(); } catch { /* a hook must not stop the shutdown */ }
  }
}

/** Tests only: put the process back into the running state. */
export function resetShutdownForTests(): void {
  shuttingDown = false;
}

export const SHUTTING_DOWN_MESSAGE = "The server is restarting. Try again in a minute.";

/** Thrown when new work is asked for during the drain; the app error handler
 *  answers it with 503 { error: "server_restarting" }. */
export class ServerShuttingDownError extends Error {
  readonly status = 503;
  readonly code = "server_restarting";
  constructor(message = SHUTTING_DOWN_MESSAGE) {
    super(message);
    this.name = "ServerShuttingDownError";
  }
}
