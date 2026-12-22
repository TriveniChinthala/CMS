import "../helpers/loadTestEnv.js";
import { describe, it, after, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { PDFDocument } from "pdf-lib";
import { makeTestPool, withRollback, seedDamFixture, seedAsset } from "./fixture.js";
import { ensurePgMigrations } from "../helpers/pgTestDb.js";
import { extractAssetMetadata } from "../../src/services/dam/metadata-extractor.js";
import { runInlineAssetAnalysis } from "../../src/services/dam/pipeline.js";
import { parsePdfInWorker, resolvePdfWorkerUrl } from "../../src/services/dam/pdf-metadata-runner.js";

const pool = makeTestPool();
before(async () => { await ensurePgMigrations(pool); });
after(async () => { await pool.end().catch(() => undefined); });

/** `%PDF-` header followed by random bytes: pdf-lib's tokenizer crawls through
 *  this at ~1 s/MB, which used to freeze the API on the main thread. */
/**
 * A PDF header followed by `mb` MB of pseudo-random bytes from a FIXED seed.
 * Truly random bytes occasionally contained something that made pdf-lib give
 * up quickly (parse_failed) instead of grinding until the timeout, which made
 * the timeout test flaky; a fixed stream behaves the same on every run.
 */
function corruptPdf(mb: number): Buffer {
  const body = Buffer.allocUnsafe(mb * 1024 * 1024);
  let x = 0x9e3779b9; // xorshift32
  for (let i = 0; i < body.length; i += 4) {
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    body.writeUInt32LE(x, i);
  }
  return Buffer.concat([Buffer.from("%PDF-1.7\n"), body]);
}

/** Samples event-loop lag with a 20 ms interval; returns the worst gap seen. */
function startLagProbe(): () => number {
  const intervalMs = 20;
  let worst = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    worst = Math.max(worst, now - last - intervalMs);
    last = now;
  }, intervalMs);
  return () => {
    clearInterval(timer);
    // Count a block that is still in progress when we stop.
    worst = Math.max(worst, performance.now() - last - intervalMs);
    return worst;
  };
}

const TIMEOUT_MS = 3_000;
const MARGIN_MS = 2_000;

describe("DAM PDF metadata runs off the main thread", () => {
  it("resolves the worker entry from source", () => {
    assert.match(resolvePdfWorkerUrl().pathname, /pdf-metadata-worker\.(ts|mjs|js)$/);
  });

  it("still extracts real PDF metadata through the worker", async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage([842, 595]);
    pdf.setTitle("Worker PI");
    pdf.setProducer("Fixture Producer");
    const bytes = Buffer.from(await pdf.save());
    const meta = await extractAssetMetadata(bytes, "w.pdf", "application/pdf");
    assert.equal(meta.extracted.page_count, 1);
    assert.equal(meta.extracted.title, "Worker PI");
    assert.equal(meta.extracted.producer, "Fixture Producer", "file's own producer, not pdf-lib's");
    assert.equal(meta.orientation, "landscape");
    assert.equal(meta.width_px, 842);
    assert.equal(meta.extracted.metadata_status, undefined);
  });

  it("times out a 30 MB corrupt PDF without blocking the event loop", async () => {
    const buf = corruptPdf(30);

    // A concurrent HTTP request (stand-in for /api/health) must answer fast.
    const server = http.createServer((_req, res) => res.end("ok"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;

    const stopProbe = startLagProbe();
    const started = performance.now();
    const pending = extractAssetMetadata(buf, "corrupt.pdf", "application/pdf", undefined, {
      timeoutMs: TIMEOUT_MS,
      inlineMaxBytes: 100 * 1024 * 1024,
    });

    await new Promise((r) => setTimeout(r, 500)); // let the worker get busy
    const healthLatencies: number[] = [];
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      assert.equal(await res.text(), "ok");
      healthLatencies.push(performance.now() - t0);
      await new Promise((r) => setTimeout(r, 300));
    }

    const meta = await pending;
    const elapsed = performance.now() - started;
    const worstLag = stopProbe();
    await new Promise<void>((r) => server.close(() => r()));

    assert.ok(elapsed < TIMEOUT_MS + MARGIN_MS, `returned in ${Math.round(elapsed)} ms`);
    assert.ok(worstLag < 200, `event-loop lag ${Math.round(worstLag)} ms`);
    for (const l of healthLatencies) assert.ok(l < 200, `health answered in ${Math.round(l)} ms`);
    assert.equal(meta.extracted.metadata_status, "unavailable");
    assert.equal(meta.extracted.metadata_status_reason, "timeout");
    assert.match(meta.content_hash, /^[0-9a-f]{64}$/, "base metadata survives");
    assert.equal(meta.asset_type, "document");
  });

  it("defers PDFs above the inline size cap without parsing them", async () => {
    const t0 = performance.now();
    const meta = await extractAssetMetadata(corruptPdf(2), "big.pdf", "application/pdf", undefined, {
      inlineMaxBytes: 1024 * 1024,
    });
    assert.ok(performance.now() - t0 < 1_000);
    assert.equal(meta.extracted.metadata_status, "deferred");
    assert.equal(meta.extracted.metadata_status_reason, "size_limit");
  });

  it("marks a structurally broken PDF unavailable instead of throwing", async () => {
    const meta = await extractAssetMetadata(Buffer.from("%PDF-1.7\n%%EOF"), "tiny.pdf", "application/pdf");
    assert.equal(meta.extracted.metadata_status, "unavailable");
    assert.equal(meta.extracted.metadata_status_reason, "parse_failed");
  });

  it("caps concurrent workers per lane", async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage();
    const bytes = Buffer.from(await pdf.save());
    const results = await Promise.all(
      Array.from({ length: 4 }, () => parsePdfInWorker(bytes, { timeoutMs: 10_000, maxHeapMb: 256, concurrency: 1 })),
    );
    for (const r of results) assert.equal(r.status, "ok");
  });

  it("upload pipeline persists the timeout flag and returns promptly", async () => {
    await withRollback(pool, async (client, db) => {
      const fx = await seedDamFixture(client);
      const assetId = await seedAsset(client, fx, {
        fileName: "corrupt.pdf", mimeType: "application/pdf", assetType: "document",
      });
      const buffer = corruptPdf(20);
      const stopProbe = startLagProbe();
      const t0 = performance.now();
      const warnings = await runInlineAssetAnalysis({
        db, tenantId: fx.tenantId, assetId, buffer,
        fileName: "corrupt.pdf", mimeType: "application/pdf",
        metadataOptions: { timeoutMs: TIMEOUT_MS, inlineMaxBytes: 100 * 1024 * 1024 },
      });
      const elapsed = performance.now() - t0;
      const worstLag = stopProbe();
      assert.deepEqual(warnings, []);
      assert.ok(elapsed < TIMEOUT_MS + MARGIN_MS, `pipeline returned in ${Math.round(elapsed)} ms`);
      assert.ok(worstLag < 200, `event-loop lag ${Math.round(worstLag)} ms`);
      const row = (await client.query<{ extracted_metadata: unknown }>(
        "SELECT extracted_metadata FROM assets WHERE id = $1", [assetId],
      )).rows[0];
      const extracted = typeof row.extracted_metadata === "string"
        ? JSON.parse(row.extracted_metadata) : row.extracted_metadata;
      assert.equal((extracted as Record<string, unknown>).metadata_status, "unavailable");
    });
  });
});
