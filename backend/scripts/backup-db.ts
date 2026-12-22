// Take one PostgreSQL backup on demand (the same code the 03:00 cron job runs).
//
//   pnpm exec tsx scripts/backup-db.ts
//
// Writes a custom-format pg_dump, uploads it to BACKUP_S3_BUCKET when that is
// configured, and records the outcome in the backup_runs table. Exits 0 on
// success, 1 on failure or when pg_dump is not installed. Safe to run on a
// laptop with no AWS credentials — the dump just stays on local disk.
//
// See scripts/RUNBOOK-BACKUP-RESTORE.md for the operator-facing walkthrough.
//
// The reusable function is `runDatabaseBackup()` in src/services/backup.ts —
// the scheduler and the tests import it from there. It lives under src/ rather
// than here because backend/tsconfig.json sets rootDir: "src", so nothing in
// src/ may import from scripts/. This file is only the CLI wrapper, and
// deliberately re-exports nothing: importing it would TAKE A BACKUP.

import { pool } from "../src/db/pg/index";
import { runDatabaseBackup } from "../src/services/backup";

const result = await runDatabaseBackup();
console.log(JSON.stringify(result, null, 2));
process.exitCode = result.status === "success" ? 0 : 1;
// The app pool would otherwise hold the process open.
await pool.end();
