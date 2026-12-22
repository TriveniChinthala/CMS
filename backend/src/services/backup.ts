/**
 * Nightly PostgreSQL backup.
 *
 *   Standalone:  pnpm exec tsx scripts/backup-db.ts   (thin CLI over this file)
 *   Scheduled:   services/scheduler.ts calls runDatabaseBackup() at 03:00.
 *
 * The implementation lives under src/ rather than in scripts/ because
 * services/scheduler.ts imports it and backend/tsconfig.json sets
 * rootDir: "src" — src must not reach outside itself. scripts/backup-db.ts is
 * the operator-facing entry point and re-exports everything here.
 *
 * Design notes (see also scripts/RUNBOOK-BACKUP-RESTORE.md):
 *
 * - pg_dump is an OPTIONAL external binary, handled exactly like ffmpeg in
 *   services/dam/video-transcoder.ts: probe for it, log clearly, record a
 *   'skipped' run and return — never throw, never take the process down. A
 *   missing binary is an ops problem to fix, not a reason to crash the API.
 *
 * - pg_dump is spawned with an ARGUMENT ARRAY, never a shell string. The
 *   connection string carries a password and arbitrary punctuation; putting it
 *   through a shell would be a command-injection foot-gun for no benefit. Same
 *   reasoning as the fluent-ffmpeg argument arrays in the DAM video pipeline.
 *   The URL is additionally passed via the PGPASSWORD-free `-d` form only, so
 *   it never lands in a shell history; it is redacted from every log line.
 *
 * - The S3 destination is OPTIONAL. With BACKUP_S3_BUCKET unset the dump stays
 *   on local disk and the run still counts as a success — this script has to be
 *   safe to run on a laptop with no AWS credentials at all.
 *
 * - Every run writes a row to backup_runs (migration 052), inserted as
 *   'running' BEFORE pg_dump starts, so a killed backup is visible as a stuck
 *   'running' row rather than as silence.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { config } from "../config/env";
import { db as defaultDb, type Db } from "../db/pg/index";
import { BACKUPS_ROOT } from "../lib/appPaths";
import { logger } from "../lib/logger";

export interface BackupResult {
  status: "success" | "failed" | "skipped";
  /** backup_runs.id, or null when the audit row itself could not be written. */
  runId: number | null;
  /** 's3://bucket/key' or the absolute local path. Null on skip/failure. */
  location: string | null;
  destination: "s3" | "local" | null;
  fileSizeBytes: number | null;
  durationMs: number;
  error: string | null;
}

export interface BackupOptions {
  /** Defaults to config.databaseUrl. The tests pass a throwaway database. */
  databaseUrl?: string;
  /** Defaults to config.backup.localDir ?? BACKUPS_ROOT. */
  localDir?: string;
  /**
   * Force a local-only backup even when BACKUP_S3_BUCKET is configured. The
   * round-trip test sets this so it can never touch a real bucket.
   */
  localOnly?: boolean;
  /** Defaults to the app pool's Db. Tests pass a pool over their scratch DB. */
  db?: Db | null;
}

/** Strip the password from a connection string before it reaches a log. */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = "***";
    return u.toString();
  } catch {
    return "(unparseable connection string)";
  }
}

/** Database name from a connection string, for the audit row. */
function databaseNameOf(url: string): string | null {
  try {
    return decodeURIComponent(new URL(url).pathname.replace(/^\//, "")) || null;
  } catch {
    return null;
  }
}

/**
 * Run a binary with an argument array and collect its output.
 *
 * Resolves (never rejects) with a discriminated result: a missing binary
 * surfaces as ENOENT on the 'error' event rather than a thrown exception, and
 * both callers here want to handle that as data.
 */
export function runCommand(
  bin: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<{ ok: boolean; code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, {
        // shell: false is the default and is load-bearing here — see header.
        env: { ...process.env, ...(opts.env ?? {}) },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      resolve({ ok: false, code: null, stdout: "", stderr: (e as Error).message });
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (r: { ok: boolean; code: number | null; stdout: string; stderr: string }) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };

    const timer = opts.timeoutMs
      ? setTimeout(() => {
          child.kill("SIGKILL");
          finish({ ok: false, code: null, stdout, stderr: `${stderr}\ntimed out after ${opts.timeoutMs}ms` });
        }, opts.timeoutMs)
      : null;

    child.stdout?.on("data", (d) => { stdout += String(d); });
    child.stderr?.on("data", (d) => { stderr += String(d); });
    child.on("error", (e) => {
      if (timer) clearTimeout(timer);
      finish({ ok: false, code: null, stdout, stderr: e.message });
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      finish({ ok: code === 0, code, stdout, stderr });
    });
  });
}

/**
 * True when `bin --version` is callable. Mirrors isFFmpegAvailable() in
 * services/dam/video-transcoder.ts: a boolean, never a throw.
 */
export async function isBinaryAvailable(bin: string): Promise<boolean> {
  const r = await runCommand(bin, ["--version"], { timeoutMs: 10_000 });
  return r.ok;
}

/** `pg_dump --version` output, for the audit row. Null when unavailable. */
export async function pgDumpVersion(): Promise<string | null> {
  const r = await runCommand("pg_dump", ["--version"], { timeoutMs: 10_000 });
  return r.ok ? r.stdout.trim() || null : null;
}

/**
 * Delete local dumps older than the retention window. Best-effort: a failure
 * to prune must never fail the backup that just succeeded.
 */
export function pruneLocalBackups(dir: string, retentionDays: number): number {
  if (retentionDays <= 0 || !fs.existsSync(dir)) return 0;
  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  let removed = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".dump")) continue;
      const abs = path.join(dir, name);
      try {
        if (fs.statSync(abs).mtimeMs < cutoff) {
          fs.unlinkSync(abs);
          removed++;
        }
      } catch {
        /* a single unreadable file must not abort the sweep */
      }
    }
  } catch (e) {
    logger.warn({ err: (e as Error).message, dir }, "backup: local prune failed");
  }
  return removed;
}

/** `backups/<YYYY-MM-DD>/sciagencms-<isoTimestamp>.dump` */
export function backupS3Key(prefix: string, now: Date): string {
  const day = now.toISOString().slice(0, 10);
  // ':' is legal in an S3 key but miserable to handle in shells and URLs.
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  return `${prefix}${day}/sciagencms-${stamp}.dump`;
}

/** Local filename for the same run (flat directory; the date is in the name). */
export function backupFileName(now: Date): string {
  return `sciagencms-${now.toISOString().replace(/[:.]/g, "-")}.dump`;
}

async function recordStart(db: Db | null, databaseName: string | null): Promise<number | null> {
  if (!db) return null;
  try {
    const row = await db.get<{ id: number }>(
      `INSERT INTO backup_runs (status, database_name) VALUES ('running', ?) RETURNING id`,
      [databaseName],
    );
    return row?.id ?? null;
  } catch (e) {
    // An unreachable/unmigrated audit table must not stop the actual backup.
    logger.warn({ err: (e as Error).message }, "backup: could not write backup_runs start row");
    return null;
  }
}

async function recordFinish(
  db: Db | null,
  runId: number | null,
  fields: {
    status: BackupResult["status"];
    destination: BackupResult["destination"];
    location: string | null;
    fileSizeBytes: number | null;
    durationMs: number;
    pgDumpVersion: string | null;
    error: string | null;
  },
): Promise<void> {
  if (!db || runId == null) return;
  try {
    await db.run(
      `UPDATE backup_runs
          SET status = ?, destination = ?, location = ?, file_size_bytes = ?,
              duration_ms = ?, pg_dump_version = ?, error = ?, finished_at = now()
        WHERE id = ?`,
      [
        fields.status,
        fields.destination,
        fields.location,
        fields.fileSizeBytes,
        fields.durationMs,
        fields.pgDumpVersion,
        fields.error,
        runId,
      ],
    );
  } catch (e) {
    logger.warn({ err: (e as Error).message }, "backup: could not update backup_runs row");
  }
}

/**
 * Take one backup. Resolves with a result object in every case — including
 * failure — and never rejects, so the scheduler can call it without a catch
 * that silently swallows detail.
 */
export async function runDatabaseBackup(options: BackupOptions = {}): Promise<BackupResult> {
  const startedAt = Date.now();
  const databaseUrl = options.databaseUrl ?? config.databaseUrl;
  const databaseName = databaseNameOf(databaseUrl);
  const localDir = options.localDir ?? config.backup.localDir ?? BACKUPS_ROOT;
  // `db: null` is an explicit "don't write an audit row"; `undefined` means
  // "use the app pool".
  const db = options.db === undefined ? defaultDb : options.db;

  const runId = await recordStart(db, databaseName);
  const fail = async (error: string, status: BackupResult["status"] = "failed"): Promise<BackupResult> => {
    const durationMs = Date.now() - startedAt;
    await recordFinish(db, runId, {
      status, destination: null, location: null, fileSizeBytes: null,
      durationMs, pgDumpVersion: null, error,
    });
    return { status, runId, location: null, destination: null, fileSizeBytes: null, durationMs, error };
  };

  if (!(await isBinaryAvailable("pg_dump"))) {
    logger.error(
      "backup: pg_dump is not on PATH — no backup was taken. Install the postgresql-client package on this host.",
    );
    return fail("pg_dump_unavailable", "skipped");
  }
  const version = await pgDumpVersion();

  const now = new Date();
  const fileName = backupFileName(now);
  let outPath: string;
  try {
    fs.mkdirSync(localDir, { recursive: true });
    outPath = path.join(localDir, fileName);
  } catch (e) {
    logger.error({ err: (e as Error).message, localDir }, "backup: cannot create backup directory");
    return fail(`backup_dir_unwritable: ${(e as Error).message}`);
  }

  logger.info(
    { target: redactUrl(databaseUrl), outPath },
    "backup: starting pg_dump",
  );

  const dump = await runCommand("pg_dump", [
    "--dbname", databaseUrl,
    "--format=custom",
    "--compress=9",
    "--no-password", // never block forever on an interactive password prompt
    "-f", outPath,
  ]);

  if (!dump.ok) {
    // pg_dump echoes the dbname in some errors; redact defensively.
    const stderr = dump.stderr.replaceAll(databaseUrl, redactUrl(databaseUrl)).trim();
    logger.error({ code: dump.code, stderr }, "backup: pg_dump failed");
    try { fs.rmSync(outPath, { force: true }); } catch { /* ignore */ }
    return fail(`pg_dump_failed: ${stderr.slice(0, 500)}`);
  }

  let fileSizeBytes: number | null = null;
  try {
    fileSizeBytes = fs.statSync(outPath).size;
  } catch {
    return fail("dump_file_missing_after_pg_dump");
  }

  // ---- destination -------------------------------------------------------
  const bucket = options.localOnly ? null : config.backup.s3Bucket;
  let destination: "s3" | "local" = "local";
  let location = outPath;

  if (bucket) {
    const region = config.backup.s3Region;
    if (!region) {
      logger.error(
        "backup: BACKUP_S3_BUCKET is set but no region (BACKUP_S3_REGION / AWS_REGION) — leaving the dump on local disk.",
      );
    } else {
      const key = backupS3Key(config.backup.s3Prefix, now);
      // Same construction as services/storageConfig.ts's S3Driver. No explicit
      // credentials: on EC2 the instance role supplies them, which is exactly
      // what terraform/backups.tf grants.
      const client = new S3Client({ region });
      try {
        await client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            Body: fs.createReadStream(outPath),
            ContentType: "application/octet-stream",
          }),
        );
        destination = "s3";
        location = `s3://${bucket}/${key}`;
        logger.info({ location, fileSizeBytes }, "backup: uploaded to S3");
      } catch (e) {
        // A failed upload still leaves a usable dump on disk — that is a
        // degraded success, not a lost backup, and the audit row says so.
        logger.error(
          { err: (e as Error).message, bucket, key },
          "backup: S3 upload failed — the dump is still on local disk",
        );
        const durationMs = Date.now() - startedAt;
        await recordFinish(db, runId, {
          status: "failed", destination: "local", location: outPath, fileSizeBytes,
          durationMs, pgDumpVersion: version,
          error: `s3_upload_failed: ${(e as Error).message}`,
        });
        return {
          status: "failed", runId, location: outPath, destination: "local",
          fileSizeBytes, durationMs, error: `s3_upload_failed: ${(e as Error).message}`,
        };
      } finally {
        client.destroy();
      }
    }
  } else if (!options.localOnly) {
    logger.warn(
      { outPath },
      "backup: BACKUP_S3_BUCKET is not configured — the dump was left on local disk only. This is fine for dev; configure a bucket for any real deployment.",
    );
  }

  const removed = pruneLocalBackups(localDir, config.backup.localRetentionDays);
  if (removed > 0) logger.info({ removed, localDir }, "backup: pruned expired local dumps");

  const durationMs = Date.now() - startedAt;
  await recordFinish(db, runId, {
    status: "success", destination, location, fileSizeBytes,
    durationMs, pgDumpVersion: version, error: null,
  });
  logger.info({ destination, location, fileSizeBytes, durationMs }, "backup: completed");

  return { status: "success", runId, location, destination, fileSizeBytes, durationMs, error: null };
}
