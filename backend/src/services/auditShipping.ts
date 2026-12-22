// ---------------------------------------------------------------------------
// Tracker M14 — CloudWatch copy of the audit log.
//
// system_audit_log (services/audit.ts) is the system of record; CloudWatch
// Logs only receives a copy. Before M14 every writeAudit() made its own
// PutLogEvents call — even when CloudWatch was not configured, in which case
// each one failed and was logged as an empty `{}` ERROR line.
//
// Now:
//   * "configured" is decided once, from config: AWS_CLOUDWATCH_LOG_GROUP,
//     AWS_CLOUDWATCH_LOG_STREAM, AWS_REGION, AWS_CW_ACCESS_KEY_ID and
//     AWS_CW_SECRET_ACCESS_KEY must all be set (the same five values the old
//     per-write client read). Otherwise shipping is off and the per-write
//     path is a no-op. One info line at boot says which (logAuditShippingStatus).
//   * when configured, events are buffered and shipped in PutLogEvents batches
//     (AWS limits: ≤10,000 events, ≤1,048,576 bytes counting 26 bytes of
//     overhead per event, sorted by timestamp, ≤24 h span, ≤256 KB per event)
//     every SHIP_INTERVAL_MS or as soon as a full batch is waiting. Throttling
//     and 5xx are retried with exponential backoff; the buffer is bounded and
//     drops the oldest events (with a counted warning) when it overflows.
//   * enqueue() is synchronous and never throws, so the request path is never
//     blocked and a CloudWatch failure can never fail an audited action.
//   * shutdown (M8's gracefulShutdown, beforeClose hook in index.ts) flushes
//     the remainder via stopAuditShipping().
//   * errors are logged with name/message/code/status, rate-limited per
//     distinct error (once per minute with a suppressed count).
// ---------------------------------------------------------------------------
import { CloudWatchLogsClient, PutLogEventsCommand } from "@aws-sdk/client-cloudwatch-logs";
import { config } from "../config/env.js";
import { logger as defaultLogger } from "../lib/logger.js";

/** AWS PutLogEvents limits. */
export const CW_MAX_BATCH_EVENTS = 10_000;
export const CW_MAX_BATCH_BYTES = 1_048_576;
export const CW_EVENT_OVERHEAD_BYTES = 26;
export const CW_MAX_EVENT_BYTES = 262_144; // includes the 26-byte overhead
export const CW_MAX_BATCH_SPAN_MS = 24 * 60 * 60 * 1000;

export interface ShipEvent {
  timestamp: number;
  message: string;
}

export interface PutLogEventsInput {
  logGroupName: string;
  logStreamName: string;
  logEvents: ShipEvent[];
}

/** The only AWS seam. Tests inject a fake; production wraps CloudWatchLogsClient. */
export type PutLogEventsFn = (input: PutLogEventsInput) => Promise<unknown>;

type LogFn = (obj: Record<string, unknown>, msg: string) => void;
export interface ShipperLogger { info: LogFn; warn: LogFn; error: LogFn }

export interface AuditShipperOptions {
  logGroupName: string;
  logStreamName: string;
  putLogEvents: PutLogEventsFn;
  logger?: ShipperLogger;
  intervalMs?: number;
  maxBatchEvents?: number;
  maxBatchBytes?: number;
  /** Buffer bound (events). Oldest are dropped beyond this. */
  maxBufferedEvents?: number;
  /** Buffer bound (bytes, as CloudWatch counts them). */
  maxBufferedBytes?: number;
  maxRetries?: number;
  retryBaseMs?: number;
  /** Window for collapsing repeated identical errors/warnings. */
  errorRateLimitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * Error → plain fields. pino only applies its Error serializer to the `err`
 * key; the old code logged `{ error }`, and JSON.stringify(new Error()) is
 * `{}` (message/stack are non-enumerable) — hence the empty ERROR lines.
 */
export function describeError(err: unknown): Record<string, unknown> {
  if (err && typeof err === "object") {
    const e = err as Record<string, unknown> & { $metadata?: { httpStatusCode?: number; requestId?: string } };
    const out: Record<string, unknown> = {
      name: typeof e.name === "string" ? e.name : undefined,
      message: typeof e.message === "string" ? e.message : String(err),
      code: e.Code ?? e.code ?? e.__type ?? (typeof e.name === "string" && e.name !== "Error" ? e.name : undefined),
      status: e.$metadata?.httpStatusCode ?? e.statusCode ?? e.status,
      requestId: e.$metadata?.requestId,
    };
    for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
    return out;
  }
  return { message: String(err) };
}

function isRetryable(err: unknown): boolean {
  const d = describeError(err);
  const code = String(d.code ?? d.name ?? "");
  if (/Throttl|TooManyRequests|RequestLimitExceeded|ServiceUnavailable|InternalFailure|Timeout/i.test(code)) return true;
  const status = Number(d.status);
  return status === 429 || (status >= 500 && status < 600);
}

function eventBytes(message: string): number {
  return Buffer.byteLength(message, "utf8") + CW_EVENT_OVERHEAD_BYTES;
}

/**
 * Decision: an event over the 256 KB limit is TRUNCATED, not skipped — the
 * copy keeps the leading part of the JSON (action, actor, ids come first) and
 * a marker saying how many bytes were cut. The full row is in the database.
 */
export function fitEventMessage(message: string): string {
  const limit = CW_MAX_EVENT_BYTES - CW_EVENT_OVERHEAD_BYTES;
  const total = Buffer.byteLength(message, "utf8");
  if (total <= limit) return message;
  const marker = ` …[truncated ${total} bytes to fit CloudWatch's 256 KB event limit]`;
  const keep = limit - Buffer.byteLength(marker, "utf8") - 4;
  // Cutting mid-character leaves a partial UTF-8 sequence → U+FFFD; drop it.
  const head = Buffer.from(message, "utf8").subarray(0, keep).toString("utf8").replace(/�+$/, "");
  return head + marker;
}

/** Logs the first occurrence of each distinct key per window, then a count. */
class RateLimitedLog {
  private seen = new Map<string, { at: number; suppressed: number }>();
  constructor(private windowMs: number, private now: () => number) {}

  /** Returns the suppressed count to report, or null to stay quiet. */
  admit(key: string): number | null {
    const t = this.now();
    const s = this.seen.get(key);
    if (s && t - s.at < this.windowMs) {
      s.suppressed++;
      return null;
    }
    const suppressed = s?.suppressed ?? 0;
    this.seen.set(key, { at: t, suppressed: 0 });
    if (this.seen.size > 100) this.seen.delete(this.seen.keys().next().value as string);
    return suppressed;
  }
}

export class AuditShipper {
  private buffer: Array<ShipEvent & { bytes: number }> = [];
  private bufferedBytes = 0;
  private droppedSinceWarn = 0;
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;
  private stopped = false;
  private readonly o: Required<Omit<AuditShipperOptions, "logger">>;
  private readonly log: ShipperLogger;
  private readonly limiter: RateLimitedLog;

  constructor(opts: AuditShipperOptions) {
    this.o = {
      intervalMs: 2000,
      maxBatchEvents: CW_MAX_BATCH_EVENTS,
      maxBatchBytes: CW_MAX_BATCH_BYTES,
      maxBufferedEvents: 50_000,
      maxBufferedBytes: 20 * 1024 * 1024,
      maxRetries: 5,
      retryBaseMs: 200,
      errorRateLimitMs: 60_000,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      now: Date.now,
      ...opts,
    } as Required<Omit<AuditShipperOptions, "logger">>;
    this.o.maxBatchEvents = Math.min(this.o.maxBatchEvents, CW_MAX_BATCH_EVENTS);
    this.o.maxBatchBytes = Math.min(this.o.maxBatchBytes, CW_MAX_BATCH_BYTES);
    this.log = opts.logger ?? defaultLogger;
    this.limiter = new RateLimitedLog(this.o.errorRateLimitMs, this.o.now);
  }

  get bufferedCount(): number {
    return this.buffer.length;
  }

  /** Synchronous, never throws, never awaits AWS. */
  enqueue(message: string, timestamp = this.o.now()): void {
    try {
      if (this.stopped) return;
      const fitted = fitEventMessage(message);
      const bytes = eventBytes(fitted);
      this.buffer.push({ timestamp, message: fitted, bytes });
      this.bufferedBytes += bytes;
      while (
        this.buffer.length > this.o.maxBufferedEvents
        || (this.bufferedBytes > this.o.maxBufferedBytes && this.buffer.length > 1)
      ) {
        const dropped = this.buffer.shift()!;
        this.bufferedBytes -= dropped.bytes;
        this.droppedSinceWarn++;
      }
      if (this.droppedSinceWarn > 0) this.warnDropped();
      if (this.buffer.length >= this.o.maxBatchEvents) void this.flush();
      else this.ensureTimer();
    } catch {
      /* a CloudWatch copy must never fail an audited action */
    }
  }

  private warnDropped(): void {
    const suppressed = this.limiter.admit("buffer-overflow");
    if (suppressed === null) return;
    const dropped = this.droppedSinceWarn;
    this.droppedSinceWarn = 0;
    this.log.warn(
      { dropped, maxBufferedEvents: this.o.maxBufferedEvents, maxBufferedBytes: this.o.maxBufferedBytes },
      "audit cloudwatch: buffer full — dropped oldest events (database audit log is unaffected)",
    );
  }

  private ensureTimer(): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => { void this.flush(); }, this.o.intervalMs);
    this.timer.unref?.();
  }

  /** Ship everything currently buffered. One flush runs at a time. */
  flush(): Promise<void> {
    if (this.inFlight) {
      // Chain so a caller awaiting flush() sees events enqueued after the
      // in-flight batch was taken.
      return this.inFlight.then(() => (this.buffer.length ? this.flush() : undefined));
    }
    if (this.buffer.length === 0) return Promise.resolve();
    this.inFlight = this.drain().finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  private async drain(): Promise<void> {
    while (this.buffer.length > 0) {
      const batch = this.takeBatch();
      await this.sendWithRetry(batch);
    }
  }

  /** Remove and return the next batch: sorted, within count/byte/24 h limits. */
  private takeBatch(): ShipEvent[] {
    // Stable sort: equal timestamps keep enqueue order.
    this.buffer.sort((a, b) => a.timestamp - b.timestamp);
    let n = 0;
    let bytes = 0;
    const first = this.buffer[0]!.timestamp;
    while (n < this.buffer.length && n < this.o.maxBatchEvents) {
      const ev = this.buffer[n]!;
      if (bytes + ev.bytes > this.o.maxBatchBytes) break;
      if (ev.timestamp - first >= CW_MAX_BATCH_SPAN_MS) break;
      bytes += ev.bytes;
      n++;
    }
    const taken = this.buffer.splice(0, Math.max(n, 1));
    this.bufferedBytes -= taken.reduce((s, e) => s + e.bytes, 0);
    return taken.map(({ timestamp, message }) => ({ timestamp, message }));
  }

  private async sendWithRetry(logEvents: ShipEvent[]): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.o.putLogEvents({
          logGroupName: this.o.logGroupName,
          logStreamName: this.o.logStreamName,
          logEvents,
        });
        return;
      } catch (err) {
        if (attempt < this.o.maxRetries && isRetryable(err)) {
          const backoff = this.o.retryBaseMs * 2 ** attempt;
          await this.o.sleep(backoff + Math.floor(Math.random() * this.o.retryBaseMs));
          continue;
        }
        this.logError(err, logEvents.length);
        return; // the copy is lost; the database row is not
      }
    }
  }

  private logError(err: unknown, events: number): void {
    const d = describeError(err);
    const suppressed = this.limiter.admit(`err:${d.name}:${d.code}:${d.message}`);
    if (suppressed === null) return;
    this.log.error(
      { ...d, droppedEvents: events, ...(suppressed > 0 ? { repeatedSinceLastLog: suppressed } : {}) },
      "audit cloudwatch: PutLogEvents failed — batch not shipped (database audit log is unaffected)",
    );
  }

  /** Stop the timer and ship what is left. Bounded so the M8 drain (60 s) plus
   *  this stays under pm2's 70 s kill_timeout. */
  async stop(timeoutMs = 5_000): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    let t: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((r) => { t = setTimeout(r, timeoutMs); t.unref?.(); });
    await Promise.race([this.flush(), timeout]);
    clearTimeout(t);
    this.stopped = true;
    if (this.buffer.length > 0) {
      this.log.warn({ unsent: this.buffer.length }, "audit cloudwatch: shutdown flush timed out");
    }
  }
}

// ---------------------------------------------------------------------------
// Process-wide instance
// ---------------------------------------------------------------------------

export interface CloudWatchAuditConfig {
  awsCloudWatchLogGroup: string | null;
  awsCloudWatchLogStream: string | null;
  sesRegion: string | null;
  awsCloudWatchKeyId: string | null;
  awsCloudWatchSecretId: string | null;
}

/** Names of the env vars that are missing; empty when shipping is configured. */
export function missingCloudWatchSettings(c: CloudWatchAuditConfig): string[] {
  const missing: string[] = [];
  if (!c.awsCloudWatchLogGroup) missing.push("AWS_CLOUDWATCH_LOG_GROUP");
  if (!c.awsCloudWatchLogStream) missing.push("AWS_CLOUDWATCH_LOG_STREAM");
  if (!c.sesRegion) missing.push("AWS_REGION");
  if (!c.awsCloudWatchKeyId) missing.push("AWS_CW_ACCESS_KEY_ID");
  if (!c.awsCloudWatchSecretId) missing.push("AWS_CW_SECRET_ACCESS_KEY");
  return missing;
}

/**
 * Build the shipper, or null when not configured. `makePut` is only called
 * when configured (tests assert it is never called otherwise).
 */
export function createAuditShipperFromConfig(
  c: CloudWatchAuditConfig,
  makePut: (c: CloudWatchAuditConfig) => PutLogEventsFn = awsPutLogEvents,
  extra: Partial<AuditShipperOptions> = {},
): AuditShipper | null {
  if (missingCloudWatchSettings(c).length > 0) return null;
  return new AuditShipper({
    logGroupName: c.awsCloudWatchLogGroup!,
    logStreamName: c.awsCloudWatchLogStream!,
    putLogEvents: makePut(c),
    ...extra,
  });
}

function awsPutLogEvents(c: CloudWatchAuditConfig): PutLogEventsFn {
  const client = new CloudWatchLogsClient({
    region: c.sesRegion!,
    credentials: { accessKeyId: c.awsCloudWatchKeyId!, secretAccessKey: c.awsCloudWatchSecretId! },
    // AuditShipper owns retry/backoff; the SDK's own retries would multiply it.
    maxAttempts: 1,
  });
  return (input) => client.send(new PutLogEventsCommand(input));
}

let shipper: AuditShipper | null | undefined;

function current(): AuditShipper | null {
  if (shipper === undefined) shipper = createAuditShipperFromConfig(config);
  return shipper;
}

/** One boot-time info line: enabled (with group/stream) or disabled (with what's missing). */
export function logAuditShippingStatus(log: ShipperLogger = defaultLogger): void {
  const missing = missingCloudWatchSettings(config);
  if (current()) {
    log.info(
      { logGroup: config.awsCloudWatchLogGroup, logStream: config.awsCloudWatchLogStream, region: config.sesRegion },
      "audit cloudwatch: shipping ENABLED (batched copy of system_audit_log)",
    );
  } else {
    log.info({ missing }, "audit cloudwatch: shipping DISABLED — not configured");
  }
}

/** Per-write hook from writeAudit. A no-op when shipping is disabled. */
export function shipAuditEvent(payload: Record<string, unknown>): void {
  const s = current();
  if (!s) return;
  try {
    s.enqueue(JSON.stringify(payload));
  } catch {
    /* never fail an audited action */
  }
}

/** Graceful shutdown: ship the remainder. */
export async function stopAuditShipping(timeoutMs?: number): Promise<void> {
  const s = shipper;
  if (s) await s.stop(timeoutMs);
}

/** Tests: replace (or disable with null) the process-wide shipper; undefined → re-read config. */
export function setAuditShipperForTests(s: AuditShipper | null | undefined): void {
  shipper = s;
}
