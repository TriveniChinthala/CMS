/**
 * Opt-in OpenAPI generation for new/updated routes.
 *
 *   pnpm exec tsx scripts/generate-openapi-fragment.ts
 *   pnpm exec tsx scripts/generate-openapi-fragment.ts --check   (CI-friendly)
 *
 * Scans src/routes/ for `@openapi` JSDoc blocks and compiles them into
 *
 *     lib/api-spec/generated.openapi.yaml
 *
 * ---------------------------------------------------------------------------
 * Scope — read this before reaching for it
 *
 * This does NOT regenerate lib/api-spec/openapi.yaml, and must not be made to.
 * That file is ~16,000 hand-written lines feeding a one-directional Orval
 * pipeline (spec -> react-query client + zod schemas); rewriting it from route
 * code would silently lose descriptions, examples and error semantics that no
 * annotation currently carries, and would change generated client code across
 * the frontend.
 *
 * So this produces a SUPPLEMENT: a small, separate document covering only the
 * routes someone has deliberately annotated. The intended workflow is
 *
 *   1. annotate new routes as you write them (see src/routes/admin/teams.ts),
 *   2. generate the fragment,
 *   3. review it and fold the entries into openapi.yaml by hand when they're
 *      ready to become part of the client contract.
 *
 * Step 3 stays manual on purpose: openapi.yaml is a published contract, and a
 * script should not edit a published contract unattended.
 * ---------------------------------------------------------------------------
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dump as dumpYaml, load as loadYaml } from "js-yaml";
import swaggerJsdoc from "swagger-jsdoc";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(BACKEND_ROOT, "..");

// swagger-jsdoc's glob matcher only understands "/" separators; path.join yields
// "\" on Windows, which silently matches no files there.
export const ROUTES_GLOBS = [
  path.join(BACKEND_ROOT, "src/routes/**/*.ts"),
  path.join(BACKEND_ROOT, "src/routes/*.ts"),
].map((g) => g.split(path.sep).join("/"));
export const OUTPUT_PATH = path.join(REPO_ROOT, "lib/api-spec/generated.openapi.yaml");
export const CANONICAL_SPEC_PATH = path.join(REPO_ROOT, "lib/api-spec/openapi.yaml");

const HTTP_METHODS = new Set([
  "get", "put", "post", "delete", "options", "head", "patch", "trace",
]);

export interface GeneratedSpec {
  openapi: string;
  info: Record<string, unknown>;
  servers: Array<Record<string, unknown>>;
  paths: Record<string, Record<string, unknown>>;
  components?: Record<string, unknown>;
  tags?: Array<Record<string, unknown>>;
}

/** Compile every `@openapi` block under src/routes/ into one document. */
export function generateFragment(globs: string[] = ROUTES_GLOBS): GeneratedSpec {
  const spec = swaggerJsdoc({
    failOnErrors: true,
    definition: {
      openapi: "3.1.0",
      info: {
        // Deliberately NOT "Api" — that title is what Orval keys its import
        // paths off in openapi.yaml, and this document must never be mistaken
        // for the one Orval consumes.
        title: "Sciagen CMS API — generated fragment",
        version: "0.1.0",
        description:
          "Auto-generated from @openapi JSDoc blocks in backend/src/routes/. " +
          "A SUPPLEMENT to lib/api-spec/openapi.yaml, never a replacement: " +
          "openapi.yaml is hand-maintained and is what Orval generates the " +
          "frontend client and zod schemas from. Fold entries from here into " +
          "openapi.yaml by hand once they are ready to be part of the contract.",
      },
      servers: [
        { url: "/api", description: "Base API path (original, unversioned)" },
        { url: "/api/v1", description: "Versioned alias — identical router" },
      ],
    },
    apis: globs,
  }) as GeneratedSpec;

  spec.paths ??= {};
  return spec;
}

/** "GET /admin/teams" for every operation in a spec document. */
export function operationKeys(spec: { paths?: Record<string, Record<string, unknown>> }): string[] {
  const out: string[] = [];
  for (const [p, item] of Object.entries(spec.paths ?? {})) {
    for (const method of Object.keys(item ?? {})) {
      if (HTTP_METHODS.has(method.toLowerCase())) out.push(`${method.toUpperCase()} ${p}`);
    }
  }
  return out.sort();
}

const HEADER = `# GENERATED FILE — DO NOT EDIT BY HAND.
#
# Produced by: backend/scripts/generate-openapi-fragment.ts
# Source:      @openapi JSDoc blocks in backend/src/routes/**/*.ts
#
# This is a SUPPLEMENT to openapi.yaml, not a replacement. openapi.yaml is the
# hand-maintained contract that Orval generates the frontend react-query client
# and zod schemas from (see orval.config.ts) — nothing here feeds that pipeline.
# To publish an operation below, copy it into openapi.yaml and review it there.
#
# Regenerate: cd backend && pnpm exec tsx scripts/generate-openapi-fragment.ts
`;

export function renderYaml(spec: GeneratedSpec): string {
  return `${HEADER}\n${dumpYaml(spec, { noRefs: true, lineWidth: 100, sortKeys: false })}`;
}

/** Which annotated operations are already in the canonical hand-written spec. */
export function alreadyInCanonicalSpec(
  spec: GeneratedSpec,
  canonicalPath = CANONICAL_SPEC_PATH,
): { alreadyDocumented: string[]; newlyDescribed: string[] } {
  const generated = operationKeys(spec);
  if (!fs.existsSync(canonicalPath)) {
    return { alreadyDocumented: [], newlyDescribed: generated };
  }
  const canonical = new Set(
    operationKeys(loadYaml(fs.readFileSync(canonicalPath, "utf8")) as GeneratedSpec),
  );
  return {
    alreadyDocumented: generated.filter((k) => canonical.has(k)),
    newlyDescribed: generated.filter((k) => !canonical.has(k)),
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]).endsWith(path.join("scripts", "generate-openapi-fragment.ts"));

if (isDirectRun) {
  const checkOnly = process.argv.includes("--check");
  const spec = generateFragment();
  const yaml = renderYaml(spec);
  const keys = operationKeys(spec);

  if (keys.length === 0) {
    console.log("No @openapi blocks found under src/routes/ — nothing to generate.");
    console.log("See src/routes/admin/teams.ts for the annotation pattern.");
    process.exit(0);
  }

  const { alreadyDocumented, newlyDescribed } = alreadyInCanonicalSpec(spec);

  console.log(`Annotated operations found: ${keys.length}`);
  for (const k of keys) console.log(`  ${k}`);
  console.log("");
  console.log(`  already in openapi.yaml : ${alreadyDocumented.length}`);
  console.log(`  not yet in openapi.yaml : ${newlyDescribed.length}`);
  for (const k of newlyDescribed) console.log(`    + ${k}`);
  console.log("");

  if (checkOnly) {
    const current = fs.existsSync(OUTPUT_PATH) ? fs.readFileSync(OUTPUT_PATH, "utf8") : "";
    if (current !== yaml) {
      console.log(`${OUTPUT_PATH} is out of date — re-run without --check.`);
    } else {
      console.log(`${OUTPUT_PATH} is up to date.`);
    }
    // Informational, like the coverage checker. Never a gate.
    process.exit(0);
  }

  fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
  fs.writeFileSync(OUTPUT_PATH, yaml, "utf8");
  console.log(`Wrote ${OUTPUT_PATH}`);
  process.exit(0);
}
