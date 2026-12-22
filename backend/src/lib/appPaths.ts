// Canonical filesystem roots for the api-server package.
//
// The prod build is a FLAT esbuild bundle (dist/index.mjs), so at runtime
// `import.meta.url` for every module resolves to backend/dist/index.mjs and
// __dirname is backend/dist. In dev (tsx) it is the real source path, e.g.
// backend/src/services. Older per-module heuristics (`../../uploads`,
// `../uploads`, or a bare package.json existence check) were each only correct
// in one of those two modes — and the package.json check additionally picked
// the monorepo root because a workspace root package.json also exists.
//
// This resolver walks up from the current module until it finds the api-server
// package.json (matched by name, so the workspace root is skipped), giving the
// same backend/ root in dev and prod. Everything derives from that.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_NAME = "@workspace/api-server";

function resolveBackendRoot(start: string): string {
  let dir = start;
  // Bounded walk up the tree; workspaces are never this deep.
  for (let i = 0; i < 10; i++) {
    const pkgPath = path.join(dir, "package.json");
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { name?: string };
        if (pkg.name === PACKAGE_NAME) return dir;
      } catch {
        // Malformed package.json — keep walking.
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // Fallback: the flat prod bundle lives one level under backend/ (dist/).
  return path.resolve(start, "..");
}

export const BACKEND_ROOT = resolveBackendRoot(HERE);
const labRoot = process.env.CMS_ISOLATED_LAB_DIRECTORY;
function resolveUploadsRoot(): string {
  if (!labRoot) return path.join(BACKEND_ROOT, "uploads");
  const candidate = path.resolve(labRoot);
  const localRoot = path.resolve(BACKEND_ROOT, "..", "..", ".local");
  if (process.env.NODE_ENV !== "test" || process.env.AGENT_ISOLATED_TEST !== "true" ||
      path.dirname(candidate) !== localRoot || !/^manual-[a-f0-9]{32}$/.test(path.basename(candidate)) ||
      fs.realpathSync(candidate) !== candidate) {
    throw new Error("The isolated uploads directory must belong to the loopback development lab");
  }
  const uploads = path.join(candidate, "uploads");
  if (fs.existsSync(uploads) && fs.realpathSync(uploads) !== uploads) throw new Error("The isolated uploads path cannot be redirected");
  return uploads;
}
export const UPLOADS_ROOT = resolveUploadsRoot();
/**
 * Default landing place for pg_dump output (scripts/backup-db.ts). Overridable
 * via BACKUP_LOCAL_DIR — on a real host these belong on a separate volume, not
 * next to the code.
 */
export const BACKUPS_ROOT = path.join(BACKEND_ROOT, "backups");

/**
 * True under tsx (this module is somewhere below backend/src), false for the
 * flat bundle (backend/dist/index.mjs).
 */
const RUNNING_FROM_SOURCE = path.relative(BACKEND_ROOT, HERE).split(path.sep)[0] === "src";
const STAGED_REGULAR_BUILD = /^\.regular-release-\d{10,20}$/.test(path.basename(HERE));

/**
 * The PostgreSQL migrations folder — the one the migration runner
 * (db/pg/index.ts) applies and the boot-time seed backfills re-run files from.
 * Under tsx that is src/db/pg-migrations; the bundle reads backend/pg-migrations,
 * which build.mjs's copyMigrations() refreshes from src at every build. Both
 * are derived from BACKEND_ROOT, so they are found whatever folder the server
 * was started from (tracker L3).
 */
export const PG_MIGRATIONS_DIR = RUNNING_FROM_SOURCE
  ? path.join(BACKEND_ROOT, "src", "db", "pg-migrations")
  : path.join(STAGED_REGULAR_BUILD ? HERE : BACKEND_ROOT, "pg-migrations");

/** Runtime assets folder (copied to backend/assets by build.mjs's copyAssets). */
export const ASSETS_DIR = RUNNING_FROM_SOURCE
  ? path.join(BACKEND_ROOT, "src", "assets")
  : path.join(STAGED_REGULAR_BUILD ? HERE : BACKEND_ROOT, "assets");

/** Canonical Agent Studio schema and seed assets. */
export const AGENT_STUDIO_ASSETS_DIR = path.join(ASSETS_DIR, "agent-studio");

/** Repo-root VERSION file (services/appVersion.ts resolveDeployVersion). */
export const VERSION_FILE = path.join(BACKEND_ROOT, "..", "VERSION");
