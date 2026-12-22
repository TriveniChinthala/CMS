/**
 * Runs PDF metadata parsing off the main thread with a hard deadline.
 *
 * Why: pdf-lib's PDFDocument.load is synchronous. A PDF with a valid header and
 * random bytes after it parsed at ~1.3 s/MB on the main thread (195 MB ->
 * 259 s), freezing every request on the API. Here each parse gets its own
 * worker thread; on timeout the worker is terminate()d — which stops even a
 * tight synchronous loop — and the caller gets {status:"timeout"}.
 *
 * One short-lived worker per call (not a long-lived pool): a terminated worker
 * cannot leak a half-parsed document into the next job, and uploads are not
 * frequent enough for the ~30 ms spawn cost to matter. A small semaphore caps
 * how many run at once so a bulk upload cannot spawn one thread per file.
 *
 * Worker resolution works in both layouts:
 *   - bundled:  dist/index.mjs -> dist/pdf-metadata-worker.mjs (build.mjs emits it)
 *   - source:   src/services/dam/pdf-metadata-runner.ts -> ./pdf-metadata-worker.ts
 *     (tests/dev run under `--import tsx/esm`, which workers inherit via execArgv)
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { PdfWorkerMessage, PdfWorkerResult } from "./pdf-metadata-worker.js";

export type { PdfWorkerResult } from "./pdf-metadata-worker.js";

export type PdfParseOutcome =
  | { status: "ok"; result: PdfWorkerResult; elapsedMs: number }
  | { status: "timeout"; elapsedMs: number }
  | { status: "failed"; error: string; elapsedMs: number };

export interface PdfParseOptions {
  timeoutMs: number;
  maxHeapMb: number;
  concurrency: number;
  /** Defaults to "inline". */
  lane?: PdfParseLane;
}

const WORKER_BASENAME = "pdf-metadata-worker";

let cachedWorkerUrl: URL | null = null;

/** Locate the worker next to this module (source) or next to the bundle (dist). */
export function resolvePdfWorkerUrl(): URL {
  if (cachedWorkerUrl) return cachedWorkerUrl;
  for (const ext of [".mjs", ".js", ".ts"]) {
    const candidate = new URL(`./${WORKER_BASENAME}${ext}`, import.meta.url);
    if (fs.existsSync(fileURLToPath(candidate))) {
      cachedWorkerUrl = candidate;
      return candidate;
    }
  }
  throw new Error(
    `pdf metadata worker not found next to ${fileURLToPath(import.meta.url)} ` +
      `(expected ${WORKER_BASENAME}.mjs in dist/ or ${WORKER_BASENAME}.ts in src/)`,
  );
}

// ---------------------------------------------------------------------------
// Concurrency gates. Inline (upload-path) and background (deferred) jobs get
// separate lanes so a slow 2-minute background parse can never make an upload
// queue behind it.
// ---------------------------------------------------------------------------
export type PdfParseLane = "inline" | "background";

interface Gate {
  active: number;
  waiters: Array<() => void>;
}
const gates: Record<PdfParseLane, Gate> = {
  inline: { active: 0, waiters: [] },
  background: { active: 0, waiters: [] },
};

async function acquire(gate: Gate, limit: number): Promise<void> {
  if (gate.active < limit) {
    gate.active++;
    return;
  }
  await new Promise<void>((resolve) => gate.waiters.push(resolve));
  gate.active++;
}

function release(gate: Gate): void {
  gate.active--;
  const next = gate.waiters.shift();
  if (next) next();
}

/**
 * Parse `bytes` as a PDF in a worker thread. Never throws and never blocks
 * the event loop beyond copying the bytes to the worker.
 *
 * The timeout covers the worker's own run (spawn + parse), not time spent
 * queued behind the concurrency gate.
 */
export async function parsePdfInWorker(
  bytes: Uint8Array,
  opts: PdfParseOptions,
): Promise<PdfParseOutcome> {
  const gate = gates[opts.lane ?? "inline"];
  await acquire(gate, Math.max(1, opts.concurrency));
  const started = Date.now();
  try {
    return await runOnce(bytes, opts, started);
  } finally {
    release(gate);
  }
}

function runOnce(bytes: Uint8Array, opts: PdfParseOptions, started: number): Promise<PdfParseOutcome> {
  return new Promise<PdfParseOutcome>((resolve) => {
    let settled = false;
    let worker: Worker;
    let timer: NodeJS.Timeout | null = null;

    const finish = (outcome: PdfParseOutcome) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      // terminate() is idempotent and the only way to stop a worker stuck in
      // synchronous code; fire-and-forget so the caller is not held up.
      void worker?.terminate().catch(() => undefined);
      resolve(outcome);
    };

    try {
      worker = new Worker(resolvePdfWorkerUrl(), {
        resourceLimits: { maxOldGenerationSizeMb: opts.maxHeapMb },
        // No stdio piping: the worker never logs.
        stdout: false,
        stderr: false,
      });
    } catch (err) {
      resolve({ status: "failed", error: (err as Error).message, elapsedMs: Date.now() - started });
      return;
    }

    timer = setTimeout(
      () => finish({ status: "timeout", elapsedMs: Date.now() - started }),
      opts.timeoutMs,
    );
    // The deadline timer must not keep a shutting-down process alive.
    timer.unref?.();

    worker.once("message", (msg: PdfWorkerMessage) => {
      const elapsedMs = Date.now() - started;
      if (msg.ok) finish({ status: "ok", result: msg.result, elapsedMs });
      else finish({ status: "failed", error: msg.error, elapsedMs });
    });
    worker.once("error", (err: Error) =>
      finish({ status: "failed", error: err.message, elapsedMs: Date.now() - started }),
    );
    worker.once("exit", (code) =>
      finish({
        status: "failed",
        error: `pdf metadata worker exited early (code ${code})`,
        elapsedMs: Date.now() - started,
      }),
    );

    // Structured-clone copy (no transfer): the caller's Buffer may be a slice
    // of Node's shared pool, and transferring would detach unrelated buffers.
    worker.postMessage(bytes);
  });
}
