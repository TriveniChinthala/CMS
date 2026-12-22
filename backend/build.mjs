import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";
import esbuildPluginPino from "esbuild-plugin-pino";
import { rm, cp, readdir, readFile, writeFile } from "node:fs/promises";
import * as yaml from "js-yaml";

// Plugins (e.g. 'esbuild-plugin-pino') may use `require` to resolve dependencies
globalThis.require = createRequire(import.meta.url);

const artifactDir = path.dirname(fileURLToPath(import.meta.url));
const stagedArgument = process.argv.slice(2).find((arg) => arg.startsWith("--regular-output="));
const stagedName = stagedArgument?.slice("--regular-output=".length);
if (stagedName !== undefined && !/^\.regular-release-\d{10,20}$/.test(stagedName)) {
  throw new Error("Use --regular-output=.regular-release-<timestamp> for a separate local build");
}
const distDir = path.resolve(artifactDir, stagedName ?? "dist");
const deploymentAssets = stagedName ? distDir : artifactDir;

async function bundleAndValidateTemplates() {
  const templatesDir = path.resolve(artifactDir, "src/assets/agent-studio/templates");
  const files = (await readdir(templatesDir)).filter((f) => f.endsWith(".yaml")).sort();
  if (files.length === 0) {
    throw new Error(`No canonical workflow templates found in ${templatesDir}`);
  }
  const bundled = {};
  for (const file of files) {
    const raw = await readFile(path.join(templatesDir, file), "utf8");
    const parsed = yaml.load(raw, { schema: yaml.JSON_SCHEMA });
    if (!parsed || typeof parsed !== "object" || parsed.schema_version !== 1 || !Array.isArray(parsed.steps) || parsed.steps.length === 0) {
      throw new Error(`Invalid canonical workflow template during build: ${file}`);
    }
    bundled[file] = raw;
  }
  return bundled;
}

async function buildAll() {
  if (!stagedName) await rm(distDir, { recursive: true, force: true });
  const bundledTemplates = await bundleAndValidateTemplates();

  await esbuild({
    entryPoints: [
      { in: path.resolve(artifactDir, "src/index.ts"), out: "index" },
      // Worker-thread entry for PDF metadata parsing. Emitted as
      // dist/pdf-metadata-worker.mjs next to index.mjs, which is where
      // services/dam/pdf-metadata-runner.ts resolves it from at runtime.
      {
        in: path.resolve(artifactDir, "src/services/dam/pdf-metadata-worker.ts"),
        out: "pdf-metadata-worker",
      },
      // Worker-thread entry for splitting PDFs into one file per page for CRM
      // distribution. Emitted as dist/crm-pdf-split-worker.mjs next to
      // index.mjs, where services/crmPagePreparation.ts resolves it at runtime.
      { in: path.resolve(artifactDir, "src/services/crm-pdf-split-worker.ts"), out: "crm-pdf-split-worker" },
    ],
    platform: "node",
    bundle: true,
    format: "esm",
    outdir: distDir,
    outExtension: { ".js": ".mjs" },
    logLevel: "info",
    // Some packages may not be bundleable, so we externalize them, we can add more here as needed.
    // Some of the packages below may not be imported or installed, but we're adding them in case they are in the future.
    // Examples of unbundleable packages:
    // - uses native modules and loads them dynamically (e.g. sharp)
    // - use path traversal to read files (e.g. @google-cloud/secret-manager loads sibling .proto files)
    external: [
      "*.node",
      "sharp",
      "better-sqlite3",
      "sqlite3",
      "canvas",
      // @napi-rs/canvas (chart rendering) resolves its per-platform native
      // binary via a dynamic require of a sibling @napi-rs/canvas-<platform>
      // package at runtime -- same bundling hazard as the other native
      // modules in this list.
      "@napi-rs/canvas",
      "bcrypt",
      "argon2",
      "fsevents",
      "re2",
      "farmhash",
      "xxhash-addon",
      "bufferutil",
      "utf-8-validate",
      "ssh2",
      "cpu-features",
      "dtrace-provider",
      "isolated-vm",
      "lightningcss",
      "pg-native",
      "oracledb",
      "mongodb-client-encryption",
      "nodemailer",
      "handlebars",
      "knex",
      "typeorm",
      "protobufjs",
      "onnxruntime-node",
      "@tensorflow/*",
      "@prisma/client",
      "@mikro-orm/*",
      "@grpc/*",
      "@swc/*",
      "@aws-sdk/*",
      "@azure/*",
      "@opentelemetry/*",
      "@google-cloud/*",
      "@google/*",
      "googleapis",
      "firebase-admin",
      "@parcel/watcher",
      // @sentry/node's OpenTelemetry-based auto-instrumentation resolves its
      // hook files (e.g. import-in-the-middle's loader) via runtime paths
      // relative to the installed package -- same sibling-file-resolution
      // hazard as pdfjs-dist/swagger-ui-dist/pdfmake below. Keep the whole
      // Sentry/OTel stack external.
      "@sentry/*",
      "import-in-the-middle",
      "require-in-the-middle",
      "@tree-sitter/*",
      "aws-sdk",
      "classic-level",
      "dd-trace",
      "ffi-napi",
      "grpc",
      "hiredis",
      "kerberos",
      "leveldown",
      "miniflare",
      "mysql2",
      "newrelic",
      "odbc",
      "piscina",
      "realm",
      "ref-napi",
      "rocksdb",
      "sass-embedded",
      "sequelize",
      "serialport",
      "snappy",
      "tinypool",
      "usb",
      "workerd",
      "wrangler",
      "zeromq",
      "zeromq-prebuilt",
      "playwright",
      "puppeteer",
      "puppeteer-core",
      "electron",
      // pdfjs-dist's "fake worker" dynamically imports pdf.worker.mjs relative
      // to the package. Bundling breaks that resolution and claim-scan then
      // fails every PDF with extraction_failed. Keep it external (V1.2).
      "pdfjs-dist",
      // swagger-ui-dist resolves its own static assets (css/js bundle) via
      // require.resolve('swagger-ui-dist/package.json') at runtime -- same
      // sibling-file-traversal problem as pdfjs-dist above.
      "swagger-ui-express",
      "swagger-ui-dist",
      // pdfkit (pdfmake's rendering engine) resolves its built-in AFM font
      // metrics files via `__dirname`-relative fs paths at runtime -- same
      // sibling-file-traversal problem as pdfjs-dist/swagger-ui-dist above.
      "pdfmake",
      "pdfkit",
    ],
    sourcemap: "linked",
    define: {
      __BUNDLED_WORKFLOW_TEMPLATES__: JSON.stringify(bundledTemplates),
    },
    plugins: [
      // pino relies on workers to handle logging, instead of externalizing it we use a plugin to handle it
      esbuildPluginPino({ transports: ["pino-pretty"] })
    ],
    // Make sure packages that are cjs only (e.g. express) but are bundled continue to work in our esm output file
    banner: {
      js: `import { createRequire as __bannerCrReq } from 'node:module';
import __bannerPath from 'node:path';
import __bannerUrl from 'node:url';

globalThis.require = __bannerCrReq(import.meta.url);
globalThis.__filename = __bannerUrl.fileURLToPath(import.meta.url);
globalThis.__dirname = __bannerPath.dirname(globalThis.__filename);
    `,
    },
  });
}

// esbuild-plugin-pino writes the build machine's absolute dist path into the
// bundle (`const outputDir = "/home/runner/work/.../dist"`) and resolves the
// pino worker files from it. Built in CI and run on the server, that path does
// not exist and the logger's worker thread dies with MODULE_NOT_FOUND
// (thread-stream-worker.mjs), taking the backend down. Resolve the folder at
// runtime instead: every one of these files sits in dist/ itself.
async function makePinoPathsPortable() {
  const baked = `const outputDir = ${JSON.stringify(distDir)};`;
  // const runtime = `const outputDir = __require("node:url").fileURLToPath(new URL(".", import.meta.url));`;
  // This replacement lands inside Pino's bundled CommonJS wrapper. `import.meta`
  // is unavailable there (and Pino's fallback evaluates code with `new Function`),
  // so use the ESM bundle directory published by our banner instead.
  const runtime = `const outputDir = globalThis.__dirname;`;
  let replaced = 0;
  for (const name of await readdir(distDir)) {
    if (!name.endsWith(".mjs")) continue;
    const file = path.join(distDir, name);
    const code = await readFile(file, "utf8");
    if (!code.includes(baked)) continue;
    await writeFile(file, code.split(baked).join(runtime));
    replaced += code.split(baked).length - 1;
  }
  // Fail loudly if the plugin changes how it writes this, rather than ship a
  // bundle that only runs from the folder it was built in.
  if (replaced === 0) throw new Error("makePinoPathsPortable: no baked pino outputDir found in dist/*.mjs");
}

async function copyMigrations() {
  const src = path.resolve(artifactDir, "src/db/migrations");
  const dest = path.resolve(distDir, "migrations");
  await cp(src, dest, { recursive: true });

  // The bundled PostgreSQL runner resolves these from backend/ at runtime.
  // Clear it first: cp only adds, so a migration renamed or removed in src
  // would otherwise linger here and still be applied by the built server.
  if (!stagedName) await rm(path.resolve(artifactDir, "pg-migrations"), { recursive: true, force: true });
  await cp(
    path.resolve(artifactDir, "src/db/pg-migrations"),
    path.resolve(deploymentAssets, "pg-migrations"),
    { recursive: true },
  );
}

async function copyAssets() {
  // The bundled server (services/reportBranding.ts) resolves this from
  // backend/ at runtime, same convention as copyMigrations() above.
  await cp(
    path.resolve(artifactDir, "src/assets"),
    path.resolve(deploymentAssets, "assets"),
    { recursive: true },
  );
}

async function copyOpenApiSpec() {
  // The bundled server (routes/docs.ts) reads this alongside dist/index.mjs.
  await cp(
    path.resolve(artifactDir, "..", "lib", "api-spec", "openapi.yaml"),
    path.resolve(distDir, "openapi.yaml"),
  );
}

buildAll()
  .then(makePinoPathsPortable)
  .then(copyMigrations)
  .then(copyAssets)
  .then(copyOpenApiSpec)
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
