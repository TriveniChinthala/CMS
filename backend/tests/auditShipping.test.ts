import "./helpers/loadTestEnv.js";
// Tracker M14 — CloudWatch copy of the audit log: off when not configured,
// batched when configured. A fake PutLogEvents is injected throughout; no AWS
// credentials, no network.
import { describe, it, before, after, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TEST_URL, ensurePgMigrations, withRollback } from "./helpers/pgTestDb.js";
import { writeAudit } from "../src/services/audit.js";
import { logger } from "../src/lib/logger.js";
import {
  AuditShipper,
  CW_MAX_EVENT_BYTES,
  CW_EVENT_OVERHEAD_BYTES,
  createAuditShipperFromConfig,
  describeError,
  setAuditShipperForTests,
  stopAuditShipping,
  type PutLogEventsInput,
  type ShipperLogger,
} from "../src/services/auditShipping.js";

interface Logged { level: string; obj: Record<string, unknown>; msg: string }

function captureLogger(): { log: ShipperLogger; lines: Logged[] } {
  const lines: Logged[] = [];
  const mk = (level: string) => (obj: Record<string, unknown>, msg: string) => { lines.push({ level, obj, msg }); };
  return { log: { info: mk("info"), warn: mk("warn"), error: mk("error") }, lines };
}

function fakePut(behaviour?: (call: number, input: PutLogEventsInput) => unknown) {
  const calls: PutLogEventsInput[] = [];
  const fn = async (input: PutLogEventsInput) => {
    calls.push({ ...input, logEvents: input.logEvents.map((e) => ({ ...e })) });
    const r = behaviour?.(calls.length, input);
    if (r instanceof Error) throw r;
    return {};
  };
  return { fn, calls };
}

function awsError(name: string, status: number, message = `${name} happened`): Error {
  return Object.assign(new Error(message), { name, $metadata: { httpStatusCode: status, requestId: "req-1" } });
}

const FULL = {
  awsCloudWatchLogGroup: "g",
  awsCloudWatchLogStream: "s",
  sesRegion: "eu-west-1",
  awsCloudWatchKeyId: "AKIAFAKE",
  awsCloudWatchSecretId: "fake",
};

const noSleep = async () => undefined;

describe("M14 — not configured", () => {
  const pool = new pg.Pool({ connectionString: TEST_URL, max: 2, connectionTimeoutMillis: 3000 });
  before(async () => { await ensurePgMigrations(pool); });
  after(async () => { setAuditShipperForTests(undefined); await pool.end(); });
  afterEach(() => mock.restoreAll());

  it("any missing setting → no shipper and the client factory is never called", () => {
    for (const k of Object.keys(FULL) as Array<keyof typeof FULL>) {
      let made = 0;
      const s = createAuditShipperFromConfig({ ...FULL, [k]: null }, () => { made++; return async () => ({}); });
      assert.equal(s, null, `${k} missing`);
      assert.equal(made, 0);
    }
  });

  it("writeAudit ships nothing and logs nothing per write", async () => {
    setAuditShipperForTests(null);
    const error = mock.method(logger, "error");
    const warn = mock.method(logger, "warn");
    await withRollback(pool, async (_c, db) => {
      for (let i = 0; i < 5; i++) {
        const id = await writeAudit(db, { actorType: "system", action: "m14.test", source: "system" });
        assert.ok(id > 0, "the database row is still written");
      }
    });
    assert.equal(error.mock.callCount(), 0);
    assert.equal(warn.mock.callCount(), 0);
  });
});

describe("M14 — configured (fake client)", () => {
  it("N writes → ceil(N/batch) PutLogEvents calls, events sorted by timestamp", async () => {
    const put = fakePut();
    const s = new AuditShipper({ logGroupName: "g", logStreamName: "s", putLogEvents: put.fn, maxBatchEvents: 10, sleep: noSleep });
    const N = 25;
    // Deliberately out of order.
    for (let i = 0; i < N; i++) s.enqueue(`m${i}`, 1_000_000 + ((i * 7) % N));
    await s.stop();
    assert.equal(put.calls.length, Math.ceil(N / 10));
    const all = put.calls.flatMap((c) => c.logEvents);
    assert.equal(all.length, N);
    for (const c of put.calls) {
      assert.equal(c.logGroupName, "g");
      assert.equal(c.logStreamName, "s");
      for (let i = 1; i < c.logEvents.length; i++) assert.ok(c.logEvents[i - 1]!.timestamp <= c.logEvents[i]!.timestamp);
    }
    // (A full batch ships as soon as it fills, so ordering is per batch —
    // which is what PutLogEvents requires.)
    assert.deepEqual(new Set(all.map((e) => e.message)).size, N);
  });

  it("writeAudit enqueues a redacted copy, returns before any send, and a failing send never fails the write", async () => {
    const pool = new pg.Pool({ connectionString: TEST_URL, max: 2, connectionTimeoutMillis: 3000 });
    const put = fakePut(() => awsError("AccessDeniedException", 403));
    const { log } = captureLogger();
    const s = new AuditShipper({ logGroupName: "g", logStreamName: "s", putLogEvents: put.fn, logger: log, intervalMs: 60_000 });
    setAuditShipperForTests(s);
    try {
      await withRollback(pool, async (_c, db) => {
        const id = await writeAudit(db, { actorType: "system", action: "m14.ship", after: { password: "hunter2", title: "x" } });
        assert.ok(id > 0);
        assert.equal(put.calls.length, 0, "nothing sent on the request path");
        assert.equal(s.bufferedCount, 1);
      });
      await stopAuditShipping();
      assert.equal(put.calls.length, 1);
      const msg = put.calls[0]!.logEvents[0]!.message;
      assert.match(msg, /m14\.ship/);
      assert.doesNotMatch(msg, /hunter2/);
    } finally {
      setAuditShipperForTests(undefined);
      await pool.end();
    }
  });

  it("splits batches by byte size (1 MB limit incl. 26 B per event)", async () => {
    const put = fakePut();
    const s = new AuditShipper({ logGroupName: "g", logStreamName: "s", putLogEvents: put.fn, sleep: noSleep });
    const big = "x".repeat(200_000);
    for (let i = 0; i < 12; i++) s.enqueue(big, 1000 + i);
    await s.stop();
    for (const c of put.calls) {
      const bytes = c.logEvents.reduce((n, e) => n + Buffer.byteLength(e.message) + CW_EVENT_OVERHEAD_BYTES, 0);
      assert.ok(bytes <= 1_048_576, `batch ${bytes} bytes`);
    }
    assert.equal(put.calls.flatMap((c) => c.logEvents).length, 12);
    assert.equal(put.calls.length, 3); // 5 + 5 + 2
  });

  it("splits batches that would span 24 h", async () => {
    const put = fakePut();
    const s = new AuditShipper({ logGroupName: "g", logStreamName: "s", putLogEvents: put.fn, sleep: noSleep });
    s.enqueue("a", 0);
    s.enqueue("b", 24 * 3600_000);
    await s.stop();
    assert.equal(put.calls.length, 2);
  });

  it("oversized events are truncated to the 256 KB limit with a marker", async () => {
    const put = fakePut();
    const s = new AuditShipper({ logGroupName: "g", logStreamName: "s", putLogEvents: put.fn, sleep: noSleep });
    s.enqueue("é".repeat(300_000), 1); // 600 KB of 2-byte chars
    await s.stop();
    const m = put.calls[0]!.logEvents[0]!.message;
    assert.ok(Buffer.byteLength(m) + CW_EVENT_OVERHEAD_BYTES <= CW_MAX_EVENT_BYTES);
    assert.match(m, /truncated 600000 bytes/);
    assert.doesNotMatch(m, /�/);
  });

  it("retries throttling with backoff, then succeeds", async () => {
    const put = fakePut((n) => (n <= 2 ? awsError("ThrottlingException", 400, "Rate exceeded") : undefined));
    const sleeps: number[] = [];
    const { log, lines } = captureLogger();
    const s = new AuditShipper({
      logGroupName: "g", logStreamName: "s", putLogEvents: put.fn, logger: log,
      retryBaseMs: 100, sleep: async (ms) => { sleeps.push(ms); },
    });
    s.enqueue("a", 1);
    await s.stop();
    assert.equal(put.calls.length, 3);
    assert.equal(sleeps.length, 2);
    assert.ok(sleeps[0]! >= 100 && sleeps[1]! >= 200, `backoff grows: ${sleeps}`);
    assert.equal(lines.filter((l) => l.level === "error").length, 0);
  });

  it("does not retry non-retryable errors", async () => {
    const put = fakePut(() => awsError("ResourceNotFoundException", 400, "The specified log group does not exist."));
    const { log, lines } = captureLogger();
    const s = new AuditShipper({ logGroupName: "g", logStreamName: "s", putLogEvents: put.fn, logger: log, sleep: noSleep });
    s.enqueue("a", 1);
    await s.stop();
    assert.equal(put.calls.length, 1);
    const err = lines.find((l) => l.level === "error")!;
    assert.equal(err.obj.name, "ResourceNotFoundException");
    assert.equal(err.obj.code, "ResourceNotFoundException");
    assert.equal(err.obj.status, 400);
    assert.equal(err.obj.message, "The specified log group does not exist.");
    assert.notEqual(JSON.stringify(err.obj), "{}");
  });

  it("buffer overflow drops the oldest with a counted warning", async () => {
    const put = fakePut();
    const { log, lines } = captureLogger();
    const s = new AuditShipper({
      logGroupName: "g", logStreamName: "s", putLogEvents: put.fn, logger: log,
      maxBufferedEvents: 5, maxBatchEvents: 100, intervalMs: 60_000, sleep: noSleep,
    });
    for (let i = 0; i < 8; i++) s.enqueue(`m${i}`, 100 + i);
    assert.equal(s.bufferedCount, 5);
    const warns = lines.filter((l) => l.level === "warn");
    assert.equal(warns.length, 1, "rate-limited to one warning");
    await s.stop();
    assert.deepEqual(put.calls[0]!.logEvents.map((e) => e.message), ["m3", "m4", "m5", "m6", "m7"]);
  });

  it("shutdown flush sends the remainder", async () => {
    const put = fakePut();
    const s = new AuditShipper({ logGroupName: "g", logStreamName: "s", putLogEvents: put.fn, intervalMs: 60_000, maxBatchEvents: 10 });
    for (let i = 0; i < 3; i++) s.enqueue(`m${i}`, i);
    assert.equal(put.calls.length, 0);
    await s.stop();
    assert.equal(put.calls.length, 1);
    assert.equal(put.calls[0]!.logEvents.length, 3);
    s.enqueue("late", 9);
    assert.equal(s.bufferedCount, 0, "nothing accepted after stop");
  });

  it("a full batch ships without waiting for the interval", async () => {
    const put = fakePut();
    const s = new AuditShipper({ logGroupName: "g", logStreamName: "s", putLogEvents: put.fn, intervalMs: 60_000, maxBatchEvents: 4 });
    for (let i = 0; i < 4; i++) s.enqueue(`m${i}`, i);
    await s.flush();
    assert.equal(put.calls.length, 1);
    await s.stop();
  });

  it("repeated identical errors are rate-limited, with a count on the next line", async () => {
    let t = 0;
    const put = fakePut(() => awsError("AccessDeniedException", 403, "denied"));
    const { log, lines } = captureLogger();
    const s = new AuditShipper({
      logGroupName: "g", logStreamName: "s", putLogEvents: put.fn, logger: log,
      intervalMs: 60_000, errorRateLimitMs: 60_000, now: () => t, sleep: noSleep,
    });
    for (let i = 0; i < 10; i++) { s.enqueue(`m${i}`, i); await s.flush(); }
    assert.equal(put.calls.length, 10);
    let errors = lines.filter((l) => l.level === "error");
    assert.equal(errors.length, 1);
    t = 61_000;
    s.enqueue("again", t);
    await s.flush();
    errors = lines.filter((l) => l.level === "error");
    assert.equal(errors.length, 2);
    assert.equal(errors[1]!.obj.repeatedSinceLastLog, 9);
    assert.equal(errors[1]!.obj.code, "AccessDeniedException");
    await s.stop();
  });
});

describe("M14 — describeError", () => {
  it("never serialises an Error to {}", () => {
    const d = describeError(new Error("boom"));
    assert.equal(d.message, "boom");
    assert.equal(d.name, "Error");
    assert.notEqual(JSON.stringify(d), "{}");
    const aws = describeError(awsError("ThrottlingException", 400, "Rate exceeded"));
    assert.deepEqual(
      { name: aws.name, code: aws.code, status: aws.status, message: aws.message },
      { name: "ThrottlingException", code: "ThrottlingException", status: 400, message: "Rate exceeded" },
    );
  });
});
