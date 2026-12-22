/**
 * PostgreSQL restore — the counterpart to scripts/backup-db.ts.
 *
 *   pnpm exec tsx scripts/restore-db.ts \
 *     --target "postgres://user:pw@host:5432/dbname" \
 *     --file   ./backups/sciagencms-2026-09-15T03-00-00-000Z.dump \
 *     --i-understand-this-is-destructive
 *
 *   (or --s3-key backups/2026-09-15/sciagencms-....dump [--bucket my-bucket])
 *
 * THIS SCRIPT DESTROYS DATA. pg_restore runs with --clean, which drops every
 * object it is about to recreate. Read scripts/RUNBOOK-BACKUP-RESTORE.md before
 * pointing it at anything you care about.
 *
 * ---------------------------------------------------------------------------
 * Safety interlock — BOTH of these are required, every time:
 *
 *   1. the literal flag  --i-understand-this-is-destructive
 *      (or `confirmDestructive: true` when calling restoreDatabase directly)
 *   2. the environment variable
 *          DB_RESTORE_ALLOW_DESTRUCTIVE=<exact target database name>
 *
 * Requiring the env var to spell out the TARGET DATABASE NAME — not just
 * "yes" — is the part that actually protects you: a command pasted from a
 * runbook, a shell-history recall, or a stray cron entry restores into the
 * database whose name someone deliberately typed into the environment, and
 * nothing else. Pointing a copied command at prod while the env var still says
 * `cms_staging` fails closed.
 *
 * DB_RESTORE_ALLOW_DESTRUCTIVE is read from process.env at CALL time rather
 * than through config/env.ts on purpose: an interlock that is baked in at
 * module load is an interlock you can't re-evaluate, and config is a frozen
 * snapshot taken once at import.
 * ---------------------------------------------------------------------------
 *
 * Like backup-db.ts, pg_restore is spawned with an argument array (never a
 * shell string — the target URL carries a password), and a missing pg_restore
 * binary is reported clearly instead of thrown.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { config } from "../src/config/env";
import { logger } from "../src/lib/logger";
import { isBinaryAvailable, redactUrl, runCommand } from "../src/services/backup";

export const DESTRUCTIVE_FLAG = "--i-understand-this-is-destructive";

/**
 * Settings a newer pg_restore sends that an older server does not have yet. pg_restore replays the archive's SET
 * commands on the target; PostgreSQL 17's client sends `SET transaction_timeout = 0` to a 16 server, which answers
 * "unrecognized configuration parameter". pg_restore skips that command and carries on with the restore, then exits 1
 * because it ignored an error. The setting only switches a timeout off, so nothing is lost without it.
 */
const SETTINGS_NEWER_THAN_SERVER = ["transaction_timeout"];

/**
 * True when pg_restore's only complaints are SETs the server does not know (see SETTINGS_NEWER_THAN_SERVER), so a
 * non-zero exit means "restored, with a client newer than the server" and not "restore failed". Any other error,
 * or an error count that does not match, is a real failure.
 */
export function onlyUnknownSettingErrors(stderr: string): boolean {
  const errors = [...stderr.matchAll(/^pg_restore: error: .*$/gm)].map((m) => m[0]);
  if (errors.length === 0) return false;
  const harmless = errors.filter((line) => {
    const name = /unrecognized configuration parameter "([^"]+)"/.exec(line)?.[1];
    return !!name && SETTINGS_NEWER_THAN_SERVER.includes(name);
  });
  if (harmless.length !== errors.length) return false;
  // pg_restore counts every error it skipped; if it skipped more than we saw, something else went wrong.
  const ignored = /errors ignored on restore: (\d+)/.exec(stderr)?.[1];
  return ignored !== undefined && Number(ignored) === harmless.length;
}
export const DESTRUCTIVE_ENV_VAR = "DB_RESTORE_ALLOW_DESTRUCTIVE";

export type RestoreSource =
  | { kind: "file"; path: string }
  | { kind: "s3"; key: string; bucket?: string };

export interface RestoreOptions {
  /** Connection string of the database to restore INTO. Required, explicit. */
  targetUrl: string;
  source: RestoreSource;
  /** Must be literally true — see the interlock note above. */
  confirmDestructive: boolean;
  /**
   * Pass --clean --if-exists (drop existing objects first). Default true; the
   * round-trip test restores into a freshly created empty database and turns
   * it off, which keeps pg_restore's output free of harmless DROP noise.
   */
  clean?: boolean;
}

export interface RestoreResult {
  ok: boolean;
  /** Absolute path of the dump that was restored (after download, for S3). */
  dumpPath: string | null;
  durationMs: number;
  error: string | null;
  /** pg_restore's stderr, redacted. Non-fatal warnings land here too. */
  stderr: string;
}

/** Database name from a connection string. Throws on an unusable URL. */
export function targetDatabaseName(url: string): string {
  const name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
  if (!name) throw new Error("target connection string has no database name");
  return name;
}

/**
 * Evaluate the interlock. Returns null when the restore may proceed, or a
 * human-readable reason why it may not.
 *
 * Exported so the test suite can assert the interlock holds without ever
 * needing to actually run a destructive restore to prove it.
 */
export function checkDestructiveInterlock(
  targetUrl: string,
  confirmDestructive: boolean,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (confirmDestructive !== true) {
    return `refusing to restore: the ${DESTRUCTIVE_FLAG} flag was not given`;
  }
  let dbName: string;
  try {
    dbName = targetDatabaseName(targetUrl);
  } catch (e) {
    return `refusing to restore: ${(e as Error).message}`;
  }
  const allowed = env[DESTRUCTIVE_ENV_VAR];
  if (!allowed) {
    return `refusing to restore: ${DESTRUCTIVE_ENV_VAR} is not set. Set it to the exact target database name ("${dbName}") to proceed.`;
  }
  if (allowed !== dbName) {
    return `refusing to restore: ${DESTRUCTIVE_ENV_VAR} is "${allowed}" but the target database is "${dbName}". They must match exactly.`;
  }
  return null;
}

/** Download an S3 object to a temp file. Only reached for --s3-key restores. */
async function downloadFromS3(bucket: string, key: string): Promise<string> {
  const region = config.backup.s3Region;
  if (!region) {
    throw new Error("no region configured (set BACKUP_S3_REGION or AWS_REGION)");
  }
  const client = new S3Client({ region });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sciagen-restore-"));
  const dest = path.join(dir, path.basename(key));
  try {
    const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    if (!out.Body) throw new Error("s3_empty_body");
    const bytes = await out.Body.transformToByteArray();
    fs.writeFileSync(dest, Buffer.from(bytes));
    return dest;
  } finally {
    client.destroy();
  }
}

/**
 * Restore a dump into `targetUrl`. Resolves with a result object in every
 * case — including a refused interlock — and never rejects.
 */
export async function restoreDatabase(options: RestoreOptions): Promise<RestoreResult> {
  const startedAt = Date.now();
  const done = (ok: boolean, error: string | null, dumpPath: string | null, stderr = ""): RestoreResult => ({
    ok, dumpPath, durationMs: Date.now() - startedAt, error, stderr,
  });

  const refusal = checkDestructiveInterlock(options.targetUrl, options.confirmDestructive);
  if (refusal) {
    logger.error({ target: redactUrl(options.targetUrl) }, refusal);
    return done(false, refusal, null);
  }

  if (!(await isBinaryAvailable("pg_restore"))) {
    const msg =
      "pg_restore is not on PATH — cannot restore. Install the postgresql-client package on this host.";
    logger.error(msg);
    return done(false, "pg_restore_unavailable", null);
  }

  // ---- resolve the dump to a local file ---------------------------------
  let dumpPath: string;
  let temporaryDownload = false;
  if (options.source.kind === "file") {
    dumpPath = path.resolve(options.source.path);
    if (!fs.existsSync(dumpPath)) {
      return done(false, `dump file not found: ${dumpPath}`, null);
    }
  } else {
    const bucket = options.source.bucket ?? config.backup.s3Bucket;
    if (!bucket) {
      return done(false, "no S3 bucket given and BACKUP_S3_BUCKET is not configured", null);
    }
    try {
      dumpPath = await downloadFromS3(bucket, options.source.key);
      temporaryDownload = true;
      logger.info({ bucket, key: options.source.key, dumpPath }, "restore: downloaded dump from S3");
    } catch (e) {
      return done(false, `s3_download_failed: ${(e as Error).message}`, null);
    }
  }

  const clean = options.clean !== false;
  logger.warn(
    { target: redactUrl(options.targetUrl), dumpPath, clean },
    "restore: starting pg_restore — this overwrites the target database",
  );

  const args = [
    "--dbname", options.targetUrl,
    "--no-owner",
    "--no-privileges",
    "--no-password",
  ];
  // --clean drops the objects it is about to recreate; --if-exists keeps that
  // from erroring on a target that doesn't have them yet.
  if (clean) args.push("--clean", "--if-exists");
  args.push(dumpPath);

  const r = await runCommand("pg_restore", args);
  const stderr = r.stderr.replaceAll(options.targetUrl, redactUrl(options.targetUrl)).trim();

  if (temporaryDownload) {
    try { fs.rmSync(path.dirname(dumpPath), { recursive: true, force: true }); } catch { /* ignore */ }
  }

  if (!r.ok && !onlyUnknownSettingErrors(stderr)) {
    logger.error({ code: r.code, stderr }, "restore: pg_restore failed");
    return done(false, `pg_restore_failed: ${stderr.slice(0, 1000)}`, dumpPath, stderr);
  }
  if (!r.ok) {
    logger.warn(
      { stderr },
      "restore: pg_restore is newer than this server and sent a setting it does not know; the restore itself completed",
    );
  }

  logger.info({ durationMs: Date.now() - startedAt }, "restore: completed");
  return done(true, null, dumpPath, stderr);
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export interface ParsedArgs {
  target: string | null;
  file: string | null;
  s3Key: string | null;
  bucket: string | null;
  confirmDestructive: boolean;
  noClean: boolean;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const out: ParsedArgs = {
    target: null, file: null, s3Key: null, bucket: null,
    confirmDestructive: false, noClean: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === DESTRUCTIVE_FLAG) out.confirmDestructive = true;
    else if (a === "--no-clean") out.noClean = true;
    else if (a === "--target") out.target = argv[++i] ?? null;
    else if (a === "--file") out.file = argv[++i] ?? null;
    else if (a === "--s3-key") out.s3Key = argv[++i] ?? null;
    else if (a === "--bucket") out.bucket = argv[++i] ?? null;
  }
  return out;
}

const USAGE = `
restore-db.ts — restore a pg_dump custom-format backup into a target database.

  --target <connection-string>            REQUIRED. The database to restore INTO.
  --file <path> | --s3-key <key>          REQUIRED (one of). The dump to restore.
  --bucket <name>                         S3 bucket (defaults to BACKUP_S3_BUCKET).
  ${DESTRUCTIVE_FLAG}    REQUIRED. Acknowledges data loss.
  --no-clean                              Skip --clean/--if-exists (empty target).

Also required, in the environment:
  ${DESTRUCTIVE_ENV_VAR}=<exact target database name>

This is a HUMAN-SUPERVISED operation. Do not automate it against production.
`.trim();

const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]).endsWith(path.join("scripts", "restore-db.ts"));

if (isDirectRun) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.target || (!args.file && !args.s3Key)) {
    console.error(USAGE);
    process.exit(2);
  }
  const source: RestoreSource = args.file
    ? { kind: "file", path: args.file }
    : { kind: "s3", key: args.s3Key as string, bucket: args.bucket ?? undefined };

  const result = await restoreDatabase({
    targetUrl: args.target,
    source,
    confirmDestructive: args.confirmDestructive,
    clean: !args.noClean,
  });
  console.log(JSON.stringify({ ...result, stderr: result.stderr.slice(0, 2000) }, null, 2));
  process.exit(result.ok ? 0 : 1);
}
