import "./helpers/loadTestEnv.js";
import { describe, it, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { TEST_URL, makeDb, ensurePgMigrations, truncateAllTenants } from "./helpers/pgTestDb.js";
import { getTenantDb } from "../src/db/pg/tenantDb.js";
import { pool as appPool } from "../src/db/pg/index.js";
import { UPLOADS_ROOT } from "../src/lib/appPaths.js";
import { ServerShuttingDownError, isShuttingDown, resetShutdownForTests } from "../src/lib/shutdown.js";
import {
  BulkJobRejectedError,
  createBulkJob,
  getBulkJob,
  registerBulkExecutor,
  startBulkJob,
  waitForBulkJobsIdle,
} from "../src/services/bulkJobs.js";
import {
  EXPORT_INTERRUPTED_MESSAGE,
  MAX_CONCURRENT_EXPORTS,
  createExportJob,
  exportQueueStats,
  exportScratchDir,
  getExportJob,
  recoverInterruptedExportJobs,
  setExportRunner,
  startExportJob,
  waitForExportsIdle,
} from "../src/services/dam/export-engine.js";
import { gracefulShutdown } from "../src/services/shutdown.js";

// Tracker M8. Fixtures are committed on the app pool (the notifiers and the
// bulk runner use it), and the tenants table is truncated between tests.
const TENANT_ID = 1;
const pool = new pg.Pool({ connectionString: TEST_URL, max: 2, connectionTimeoutMillis: 3000 });
const appDb = makeDb(appPool);

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

async function seedUser(): Promise<number> {
  await appDb.run(
    "INSERT INTO tenants (id, name, slug, status) OVERRIDING SYSTEM VALUE VALUES (?, 'Hetero', 'hetero', 'active')",
    [TENANT_ID],
  );
  const tdb = getTenantDb(appDb, TENANT_ID);
  return Number((await tdb.run(
    "INSERT INTO users (email, password_hash, name, status) VALUES (?, 'x', ?, 'active')", ["req@h.com", "Requester"],
  )).lastInsertRowid);
}

async function insertExport(userId: number, exportType: string, status: string, outputPath: string | null = null): Promise<number> {
  const res = await appDb.run(
    `INSERT INTO export_jobs (tenant_id, export_type, status, parameters, total_items, requested_by,
                              output_file_path, storage_provider, expires_at)
     VALUES (?, ?, ?, '{}'::jsonb, 3, ?, ?, 'local', NOW() + INTERVAL '24 hours')`,
    [TENANT_ID, exportType, status, userId, outputPath],
  );
  return Number(res.lastInsertRowid);
}

before(async () => {
  await ensurePgMigrations(pool);
  await truncateAllTenants(pool);
});

afterEach(async () => {
  resetShutdownForTests();
  await truncateAllTenants(pool).catch(() => undefined);
});

after(async () => {
  await pool.end().catch(() => undefined);
  await appPool.end().catch(() => undefined);
});

describe("M8 — export recovery at boot", () => {
  it("fails pending and processing exports, deletes their partial output, notifies the requester", async () => {
    const userId = await seedUser();

    // A documents export interrupted mid-build: its scratch ZIP is on disk.
    const docZip = await insertExport(userId, "document_zip", "processing");
    const scratch = exportScratchDir(TENANT_ID, docZip);
    fs.mkdirSync(scratch, { recursive: true });
    fs.writeFileSync(path.join(scratch, "export.zip"), "partial");

    // A DAM export interrupted while writing its output to storage.
    const partialRel = `dam-exports/${TENANT_ID}/m8-test-partial.zip`;
    fs.mkdirSync(path.dirname(path.join(UPLOADS_ROOT, partialRel)), { recursive: true });
    fs.writeFileSync(path.join(UPLOADS_ROOT, partialRel), "partial");
    const damZip = await insertExport(userId, "zip", "processing", partialRel);

    // Queued, never started — the queue that held it is gone.
    const queued = await insertExport(userId, "print_ready", "pending");

    // Finished exports are left alone.
    const doneRel = `dam-exports/${TENANT_ID}/m8-test-done.zip`;
    fs.writeFileSync(path.join(UPLOADS_ROOT, doneRel), "done");
    const done = await insertExport(userId, "zip", "complete", doneRel);

    try {
      assert.equal(await recoverInterruptedExportJobs(appDb), 3);

      for (const id of [docZip, damZip, queued]) {
        const job = await getExportJob(appDb, TENANT_ID, id);
        assert.equal(job!.status, "failed", `export ${id} is failed`);
        assert.equal(job!.error_message, EXPORT_INTERRUPTED_MESSAGE);
        assert.ok(job!.completed_at);
        assert.equal(job!.output_file_path, null, "a failed export points at no file");
      }
      assert.equal(EXPORT_INTERRUPTED_MESSAGE, "Interrupted by a server restart — please run the export again.");
      assert.equal(fs.existsSync(scratch), false, "the documents export's scratch directory is removed");
      assert.equal(fs.existsSync(path.join(UPLOADS_ROOT, partialRel)), false, "the partial storage file is deleted");

      const untouched = await getExportJob(appDb, TENANT_ID, done);
      assert.equal(untouched!.status, "complete");
      assert.equal(fs.existsSync(path.join(UPLOADS_ROOT, doneRel)), true);

      const notes = await getTenantDb(appDb, TENANT_ID).all<{ message: string; link_url: string | null }>(
        "SELECT message, link_url FROM in_app_notifications WHERE user_id = ? ORDER BY id", [userId],
      );
      assert.equal(notes.length, 3, "one notification per interrupted export");
      for (const n of notes) assert.match(n.message, /Interrupted by a server restart/);
      assert.ok(notes.some((n) => n.link_url === `/app/exports/${docZip}`), "the documents export links to its status page");

      assert.equal(await recoverInterruptedExportJobs(appDb), 0, "idempotent");
    } finally {
      fs.rmSync(path.join(UPLOADS_ROOT, doneRel), { force: true });
      fs.rmSync(path.join(UPLOADS_ROOT, partialRel), { force: true });
    }
  });
});

describe("M8 — export concurrency limit", () => {
  it(`runs at most ${MAX_CONCURRENT_EXPORTS} exports at once; the next starts when a slot frees (FIFO)`, async () => {
    assert.equal(MAX_CONCURRENT_EXPORTS, 2, "default limit");
    const started: number[] = [];
    const gates = new Map<number, ReturnType<typeof deferred>>();
    const prev = setExportRunner("zip", async (_db, _t, jobId) => {
      started.push(jobId);
      const g = deferred();
      gates.set(jobId, g);
      await g.promise;
    });
    try {
      startExportJob(appDb, TENANT_ID, 101, "zip");
      startExportJob(appDb, TENANT_ID, 102, "zip");
      startExportJob(appDb, TENANT_ID, 103, "zip");
      await tick();
      assert.deepEqual(started, [101, 102], "the third export waits");
      assert.deepEqual(exportQueueStats(), { running: 2, queued: 1 });

      gates.get(102)!.resolve();
      await tick();
      assert.deepEqual(started, [101, 102, 103], "it starts once one finishes");
      assert.deepEqual(exportQueueStats(), { running: 2, queued: 0 });

      gates.get(101)!.resolve();
      gates.get(103)!.resolve();
      await waitForExportsIdle();
      assert.deepEqual(exportQueueStats(), { running: 0, queued: 0 });
    } finally {
      setExportRunner("zip", prev);
    }
  });

  it("starts nothing new once shutdown begins; queued exports are left for boot recovery", async () => {
    const started: number[] = [];
    const gate = deferred();
    const prev = setExportRunner("zip", async (_db, _t, jobId) => { started.push(jobId); await gate.promise; });
    try {
      startExportJob(appDb, TENANT_ID, 201, "zip");
      startExportJob(appDb, TENANT_ID, 202, "zip");
      startExportJob(appDb, TENANT_ID, 203, "zip");
      await tick();
      const shutdown = gracefulShutdown({ timeoutMs: 2000, waitForJobs: waitForExportsIdle });
      gate.resolve();
      const result = await shutdown;
      assert.equal(result.drained, true);
      assert.deepEqual(started, [201, 202], "the queued export was not started during the drain");
    } finally {
      setExportRunner("zip", prev);
    }
  });
});

describe("M8 — graceful shutdown", () => {
  it("waits for an in-flight bulk job to finish within the timeout, then closes the server and DB", async () => {
    const userId = await seedUser();
    const gate = deferred();
    let stepped = 0;
    registerBulkExecutor("archive", {
      step: async (_ctx, documentId) => { stepped += 1; await gate.promise; return { document_id: documentId, ok: true }; },
    });
    const jobId = await createBulkJob(appDb, TENANT_ID, userId, { action: "archive", documentIds: [999_001] });
    startBulkJob(appDb, TENANT_ID, jobId);
    await tick(100);
    assert.equal(stepped, 1, "the job is running");

    const calls: string[] = [];
    const server = {
      close(cb?: (err?: Error) => void) { calls.push("server.close"); setImmediate(() => cb?.()); return this; },
      closeIdleConnections() { calls.push("closeIdle"); },
    };
    const shutdown = gracefulShutdown({
      server: server as never,
      timeoutMs: 5000,
      stopSchedulers: () => { calls.push("stopSchedulers"); },
      closeDb: async () => { calls.push("closeDb"); },
    });
    await tick(50);
    assert.equal(isShuttingDown(), true);
    assert.ok(!calls.includes("closeDb"), "the DB stays open while the job runs");
    gate.resolve();
    const result = await shutdown;

    assert.equal(result.drained, true);
    assert.equal((await getBulkJob(appDb, TENANT_ID, jobId))!.status, "completed", "the job finished");
    assert.equal(calls[0], "server.close", "new connections are refused first");
    assert.ok(calls.includes("stopSchedulers"));
    assert.equal(calls.at(-1), "closeDb", "the DB pool is closed last");
  });

  it("gives up after the timeout and leaves the running job for boot recovery", async () => {
    const userId = await seedUser();
    const gate = deferred();
    registerBulkExecutor("archive", {
      step: async (_ctx, documentId) => { await gate.promise; return { document_id: documentId, ok: true }; },
    });
    const jobId = await createBulkJob(appDb, TENANT_ID, userId, { action: "archive", documentIds: [999_002] });
    startBulkJob(appDb, TENANT_ID, jobId);
    await tick(100);

    let closed = false;
    const t0 = Date.now();
    const result = await gracefulShutdown({ timeoutMs: 150, closeDb: async () => { closed = true; } });
    assert.equal(result.drained, false);
    assert.ok(Date.now() - t0 < 1500, "bounded by the timeout");
    assert.equal(closed, true, "the DB is still closed after a timed-out drain");
    assert.equal((await getBulkJob(appDb, TENANT_ID, jobId))!.status, "running",
      "still marked running — recoverOrphanedBulkJobs fails it at the next boot");

    gate.resolve();
    await waitForBulkJobsIdle();
  });

  it("refuses new bulk jobs and exports during shutdown", async () => {
    await gracefulShutdown({ timeoutMs: 100 });
    await assert.rejects(
      createBulkJob(appDb, TENANT_ID, 1, { action: "archive", documentIds: [1] }),
      (e: unknown) => e instanceof BulkJobRejectedError && e.code === "server_restarting" && e.status === 503,
    );
    await assert.rejects(
      createExportJob(appDb, TENANT_ID, { exportType: "zip", parameters: {}, totalItems: 1, requestedBy: 1 }),
      (e: unknown) => e instanceof ServerShuttingDownError && e.status === 503,
    );
  });
});
