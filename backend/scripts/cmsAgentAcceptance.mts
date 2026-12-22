import fs from "node:fs";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { runCmsAcceptance } from "./lib/cmsAcceptanceClient.js";
const { values } = parseArgs({
  options: {
    help: { type: "boolean" },
    "base-url": { type: "string" },
    preflight: { type: "string" },
    workflow: { type: "string" },
    "agent-id": { type: "string" },
    "published-version": { type: "string" },
    "asset-id": { type: "string" },
    "document-id": { type: "string" },
    "intent-key": { type: "string" },
    "job-id": { type: "string" },
    "session-env": {
      type: "string",
      default: "CMS_INTEGRATION_SESSION_COOKIE",
    },
    publish: { type: "boolean", default: false },
    execute: { type: "boolean", default: false },
    "max-wait-seconds": { type: "string", default: "300" },
  },
});
if (values.help) {
  console.log(
    "Read-only validation by default. --base-url <local-origin> --workflow <yaml>; optional --publish --agent-id <uuid>; submission additionally requires --execute --published-version <uuid> --asset-id <id> --document-id <id> --intent-key <stable-key> --preflight <passing-json>. Resume via --job-id <uuid>. Session cookie comes from selected --session-env, not command-line text.",
  );
  process.exit(0);
}
if (!values["base-url"])
  throw new Error(
    "--base-url is required; use the configured local CMS origin",
  );
const cookie = process.env[values["session-env"]!];
if (!cookie)
  throw new Error(
    "An existing authorized CMS session cookie must be injected through the selected private environment variable.",
  );
try {
  const preflight = values.preflight
    ? JSON.parse(
        fs.readFileSync(values.preflight, "utf8").replace(/^\uFEFF/, ""),
      )
    : null;
  const preflightReady =
    preflight?.ready === true &&
    Array.isArray(preflight.checks) &&
    preflight.checks.every((c: any) => c.passed === true);
  const summary = await runCmsAcceptance(
    {
      baseUrl: values["base-url"],
      cookie,
      preflightReady,
      workflow: values.workflow
        ? fs.readFileSync(values.workflow, "utf8")
        : undefined,
      agentId: values["agent-id"],
      publishedVersion: values["published-version"],
      assetId: values["asset-id"] ? Number(values["asset-id"]) : undefined,
      documentId: values["document-id"]
        ? Number(values["document-id"])
        : undefined,
      intentKey: values["intent-key"],
      jobId: values["job-id"],
      publish: values.publish,
      execute: values.execute,
      maxWaitMs: Number(values["max-wait-seconds"]) * 1000,
    },
    { fetch: globalThis.fetch, sleep: delay },
  );
  console.log(JSON.stringify(summary, null, 2));
  if (summary.state === "timed_out" || summary.state === "terminal_failure")
    process.exitCode = 2;
} catch {
  console.error(
    "CMS acceptance stopped. Check authenticated permissions, approved preflight, arguments and sanitized CMS logs. No POST was automatically retried.",
  );
  process.exitCode = 1;
}
