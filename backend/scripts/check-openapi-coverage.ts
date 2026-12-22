/**
 * OpenAPI coverage checker — "are the docs still honest?"
 *
 *   pnpm exec tsx scripts/check-openapi-coverage.ts
 *   pnpm exec tsx scripts/check-openapi-coverage.ts --json
 *
 * Walks the REAL Express route table of the real app and cross-references every
 * method+path against lib/api-spec/openapi.yaml, then prints:
 *
 *   - routes that exist in code but are not documented in the spec
 *   - spec paths with no matching live route (stale documentation)
 *
 * It PRINTS and always exits 0. It is a visibility tool, not a gate: the spec
 * is 16k hand-maintained lines with real, known gaps, and turning those into
 * build failures overnight would just get the check deleted.
 *
 * ---------------------------------------------------------------------------
 * Why the route recorder exists
 *
 * Express 5 (router@2) does NOT keep the mount path on a Layer. Layer's
 * constructor turns the path straight into a matcher closure and stores only
 * `handle/keys/name/params/path/slash/matchers/route`, where `path` is
 * undefined until a request actually matches. So `app.router.stack` gives you
 * the tree shape and, via `layer.route.path`, the LEAF paths — but the
 * "/api", "/admin", "/documents" prefixes from every `router.use(path, sub)`
 * are simply not recoverable from the built app. (Verified against this app,
 * not assumed: `layer.regexp` is undefined and the matcher's regexp is a
 * closure variable.)
 *
 * So instead of reading the mount path back out, we record it going in:
 * installRouteRecorder() wraps Router.prototype.use to tag each layer it
 * pushes with the path it was mounted at. It must be called BEFORE the app
 * module is imported, which is why the app is imported dynamically below.
 * Nothing in src/ is touched, and the wrapper is inert unless this script (or
 * its test) installs it.
 * ---------------------------------------------------------------------------
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { load as loadYaml } from "js-yaml";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const SPEC_PATH = path.resolve(__dirname, "..", "..", "lib", "api-spec", "openapi.yaml");

/** Where we stash the mount path on a Layer. A symbol can't collide. */
const MOUNT_PATH = Symbol.for("sciagen.openapi-coverage.mountPath");
const RECORDER_INSTALLED = Symbol.for("sciagen.openapi-coverage.recorderInstalled");

const HTTP_METHODS = [
  "get", "put", "post", "delete", "options", "head", "patch", "trace",
] as const;

export interface LiveRoute {
  method: string;
  /** Full path as mounted, e.g. "/api/admin/reference/countries/:id". */
  fullPath: string;
  /** Path relative to the /api (or /api/v1) mount, e.g. "/admin/...". */
  apiPath: string | null;
}

interface LayerLike {
  handle?: unknown;
  route?: { path?: string | string[]; methods?: Record<string, boolean> };
  stack?: LayerLike[];
  [MOUNT_PATH]?: string | string[] | null;
}

/**
 * Wrap Router.prototype.use so every layer it pushes remembers the path it was
 * mounted at. Idempotent, and safe to leave installed — it only adds a symbol
 * property and always delegates to the original implementation.
 */
export function installRouteRecorder(): void {
  const proto = (express.Router as unknown as { prototype: Record<string | symbol, unknown> })
    .prototype;
  if (proto[RECORDER_INSTALLED]) return;

  const originalUse = proto.use as (...args: unknown[]) => unknown;
  proto.use = function recordingUse(this: { stack?: LayerLike[] }, ...args: unknown[]) {
    const before = this.stack?.length ?? 0;
    const result = originalUse.apply(this, args);
    // Router.prototype.use treats a non-function first argument as the path.
    const first = args[0];
    const mount = typeof first === "string" || Array.isArray(first) ? first : null;
    const stack = this.stack ?? [];
    for (let i = before; i < stack.length; i++) {
      stack[i][MOUNT_PATH] = mount;
    }
    return result;
  };
  proto[RECORDER_INSTALLED] = true;
}

function joinPaths(prefix: string, suffix: string): string {
  const a = prefix === "/" ? "" : prefix.replace(/\/+$/, "");
  const b = suffix === "/" ? "" : suffix.startsWith("/") ? suffix : `/${suffix}`;
  return `${a}${b}` || "/";
}

/** A mount path may be a string or an array of alternatives. */
function mountPathsOf(layer: LayerLike): string[] {
  const m = layer[MOUNT_PATH];
  if (m === undefined || m === null) return ["/"];
  return (Array.isArray(m) ? m : [m]).filter((p) => typeof p === "string");
}

/**
 * Recursively walk a router stack, accumulating full paths.
 *
 * Requires installRouteRecorder() to have run before the routers were built;
 * without it every mount looks like "/" and the result is leaf paths only.
 */
export function walkRouterStack(stack: LayerLike[], prefix = ""): LiveRoute[] {
  const out: LiveRoute[] = [];
  for (const layer of stack) {
    if (layer.route) {
      const routePaths = Array.isArray(layer.route.path)
        ? layer.route.path
        : [layer.route.path ?? "/"];
      const methods = Object.keys(layer.route.methods ?? {}).filter(
        (m) => (HTTP_METHODS as readonly string[]).includes(m),
      );
      for (const rp of routePaths) {
        for (const method of methods) {
          out.push({ method: method.toUpperCase(), fullPath: joinPaths(prefix, rp), apiPath: null });
        }
      }
      continue;
    }
    // A mounted sub-router: `handle` is itself a router carrying a stack.
    const handle = layer.handle as { stack?: LayerLike[] } | undefined;
    if (handle && Array.isArray(handle.stack)) {
      for (const mount of mountPathsOf(layer)) {
        out.push(...walkRouterStack(handle.stack, joinPaths(prefix, mount)));
      }
    }
  }
  return out;
}

/** Pull the whole route table out of a built Express app. */
export function collectRoutes(app: unknown): LiveRoute[] {
  const a = app as { router?: { stack?: LayerLike[] }; _router?: { stack?: LayerLike[] } };
  // Express 5 exposes `app.router`; `app._router` was the Express 4 spelling
  // and is gone. Both are checked so this keeps working either way.
  const root = a.router ?? a._router;
  if (!root || !Array.isArray(root.stack)) {
    throw new Error("could not find the app's router stack — Express internals changed?");
  }
  return walkRouterStack(root.stack);
}

/**
 * Comparison key: method + path with every parameter reduced to a bare `{}`.
 *
 * Express writes `:id` and OpenAPI writes `{id}`, and the two often disagree on
 * the NAME as well (`:eventType` vs `{event_type}`). The name is documentation,
 * not identity — the shape is what decides whether a route is documented.
 */
export function matchKey(method: string, p: string): string {
  const normalized = p
    .replace(/:([A-Za-z0-9_]+)\??/g, "{}")
    .replace(/\{[^}]*\}/g, "{}")
    .replace(/\/+$/, "") || "/";
  return `${method.toUpperCase()} ${normalized}`;
}

/** Strip the /api or /api/v1 mount prefix. Returns null for anything else. */
export function toApiPath(fullPath: string, prefixes: readonly string[]): string | null {
  for (const prefix of prefixes) {
    if (fullPath === prefix) return "/";
    if (fullPath.startsWith(`${prefix}/`)) return fullPath.slice(prefix.length);
  }
  return null;
}

export interface SpecOperation { method: string; path: string }

export function loadSpecOperations(specPath = SPEC_PATH): SpecOperation[] {
  const doc = loadYaml(fs.readFileSync(specPath, "utf8")) as {
    paths?: Record<string, Record<string, unknown>>;
  };
  const out: SpecOperation[] = [];
  for (const [p, item] of Object.entries(doc.paths ?? {})) {
    for (const method of Object.keys(item ?? {})) {
      if ((HTTP_METHODS as readonly string[]).includes(method.toLowerCase())) {
        out.push({ method: method.toUpperCase(), path: p });
      }
    }
  }
  return out;
}

export interface CoverageReport {
  /** Distinct live operations under /api, after folding the /api/v1 alias in. */
  liveApiOperations: SpecOperation[];
  /** Live routes mounted outside /api entirely (the DAM public share router). */
  liveNonApiOperations: SpecOperation[];
  specOperations: SpecOperation[];
  /** In code, missing from the spec. */
  undocumented: SpecOperation[];
  /** In the spec, with no live route. */
  stale: SpecOperation[];
  /** Documented and live. */
  documentedCount: number;
  /** True when both mounts were seen — the /api/v1 alias is really wired up. */
  versionedAliasPresent: boolean;
}

export function buildReport(
  live: LiveRoute[],
  spec: SpecOperation[],
  prefixes: readonly string[],
): CoverageReport {
  const seenPrefixes = new Set<string>();
  const apiByKey = new Map<string, SpecOperation>();
  const nonApiByKey = new Map<string, SpecOperation>();

  for (const r of live) {
    const apiPath = toApiPath(r.fullPath, prefixes);
    if (apiPath === null) {
      nonApiByKey.set(matchKey(r.method, r.fullPath), { method: r.method, path: r.fullPath });
      continue;
    }
    for (const prefix of prefixes) {
      if (r.fullPath === prefix || r.fullPath.startsWith(`${prefix}/`)) {
        seenPrefixes.add(prefix);
        break;
      }
    }
    // The two mounts share one router, so both produce the same apiPath key —
    // setting twice is the dedupe.
    apiByKey.set(matchKey(r.method, apiPath), { method: r.method, path: apiPath });
  }

  const specByKey = new Map<string, SpecOperation>();
  for (const s of spec) specByKey.set(matchKey(s.method, s.path), s);

  const undocumented: SpecOperation[] = [];
  for (const [key, op] of apiByKey) if (!specByKey.has(key)) undocumented.push(op);

  const stale: SpecOperation[] = [];
  for (const [key, op] of specByKey) if (!apiByKey.has(key)) stale.push(op);

  const byPath = (a: SpecOperation, b: SpecOperation) =>
    a.path.localeCompare(b.path) || a.method.localeCompare(b.method);

  return {
    liveApiOperations: [...apiByKey.values()].sort(byPath),
    liveNonApiOperations: [...nonApiByKey.values()].sort(byPath),
    specOperations: [...specByKey.values()].sort(byPath),
    undocumented: undocumented.sort(byPath),
    stale: stale.sort(byPath),
    documentedCount: apiByKey.size - undocumented.length,
    versionedAliasPresent: prefixes.every((p) => seenPrefixes.has(p)),
  };
}

function pct(n: number, d: number): string {
  return d === 0 ? "n/a" : `${((n / d) * 100).toFixed(1)}%`;
}

export function formatReport(report: CoverageReport): string {
  const lines: string[] = [];
  const live = report.liveApiOperations.length;

  lines.push("=".repeat(78));
  lines.push("OpenAPI coverage report");
  lines.push("=".repeat(78));
  lines.push(`spec                 : ${SPEC_PATH}`);
  lines.push(`live /api operations : ${live}`);
  lines.push(`spec operations      : ${report.specOperations.length}`);
  lines.push(`documented           : ${report.documentedCount} (${pct(report.documentedCount, live)} of live routes)`);
  lines.push(`undocumented         : ${report.undocumented.length}`);
  lines.push(`stale spec paths     : ${report.stale.length}`);
  lines.push(
    `/api/v1 alias        : ${report.versionedAliasPresent ? "wired up" : "NOT FOUND — check app.ts"}`,
  );
  lines.push("");

  lines.push(`-- In code, NOT in the spec (${report.undocumented.length}) ` + "-".repeat(30));
  if (report.undocumented.length === 0) lines.push("  (none)");
  for (const op of report.undocumented) lines.push(`  ${op.method.padEnd(6)} ${op.path}`);
  lines.push("");

  lines.push(`-- In the spec, NOT in code (${report.stale.length}) ` + "-".repeat(32));
  if (report.stale.length === 0) lines.push("  (none)");
  for (const op of report.stale) lines.push(`  ${op.method.padEnd(6)} ${op.path}`);
  lines.push("");

  if (report.liveNonApiOperations.length > 0) {
    lines.push(
      `-- Outside /api, deliberately undocumented (${report.liveNonApiOperations.length}) ` + "-".repeat(14),
    );
    lines.push("  (public DAM share/CDN routes — the spec's server is /api)");
    for (const op of report.liveNonApiOperations) lines.push(`  ${op.method.padEnd(6)} ${op.path}`);
    lines.push("");
  }

  lines.push(
    "This report is informational and never fails a build. Both /api/... and",
  );
  lines.push(
    "/api/v1/... serve the identical router; paths above are shown relative to",
  );
  lines.push("that mount, matching the spec's `servers: - url: /api`.");
  return lines.join("\n");
}

/** Build the report against the real app. Installs the recorder first. */
export async function runCoverageCheck(): Promise<CoverageReport> {
  installRouteRecorder();
  // Dynamic import: the recorder has to be in place before routes/index.ts and
  // app.ts run their `router.use(...)` calls at module-evaluation time.
  const appModule = await import("../src/app");
  const routes = collectRoutes(appModule.default);
  return buildReport(routes, loadSpecOperations(), appModule.API_PREFIXES);
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]).endsWith(path.join("scripts", "check-openapi-coverage.ts"));

if (isDirectRun) {
  const report = await runCoverageCheck();
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatReport(report));
  }
  // Always 0 — informational only, never a merge/deploy gate.
  process.exit(0);
}
