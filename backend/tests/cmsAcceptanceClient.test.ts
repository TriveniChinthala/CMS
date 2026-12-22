import { it } from "node:test";
import assert from "node:assert/strict";
import {
  runCmsAcceptance,
  type CmsAcceptanceOptions,
} from "../scripts/lib/cmsAcceptanceClient.js";
const id = "11111111-1111-4111-8111-111111111111",
  agent = "22222222-2222-4222-8222-222222222222",
  version = "33333333-3333-4333-8333-333333333333";
function setup() {
  const calls: Array<{ path: string; method: string; body: any }> = [];
  let run = true,
    manage = true,
    status = "COMPLETED",
    jobError = false,
    badVersion = false;
  const steps = [{ type: "pdf_extract", tool_version: "2.0.0" }];
  const deps = {
    fetch: (async (url: any, opts: any) => {
      const path = new URL(String(url)).pathname;
      calls.push({
        path,
        method: opts.method,
        body: opts.body ? JSON.parse(opts.body) : null,
      });
      let body: any = {};
      let code = 200;
      if (path === "/api/auth/me")
        body = { user: { agent_capabilities: { manage, run } } };
      else if (path.endsWith("/tools"))
        body = {
          tools: [
            {
              name: "pdf_extract",
              version: "2.0.0",
              metadata_sha256: "a".repeat(64),
            },
          ],
        };
      else if (path.endsWith("/validate"))
        body = { valid: true, spec_json: { steps } };
      else if (path.endsWith("/publish")) body = { version: { id: version } };
      else if (path.endsWith("/versions"))
        body =
          opts.method === "POST"
            ? { version: { id: version } }
            : {
                versions: [
                  {
                    id: version,
                    status: "published",
                    spec_json: {
                      steps: badVersion
                        ? [{ type: "llm_task", tool_version: "1.0.0" }]
                        : steps,
                    },
                  },
                ],
              };
      else if (path === "/api/agent-jobs") {
        body = { job: { id } };
        if (jobError) code = 503;
      } else if (path.endsWith("/result"))
        body = {
          result: {
            outcome: "COMPLETED",
            result_sha256: "b".repeat(64),
            result_payload: { document: { text: "private fixture output" } },
            result_artifact_key: null,
          },
        };
      else body = { job: { id, status } };
      return new Response(JSON.stringify(body), {
        status: code,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch,
    sleep: async () => {},
  };
  const options: CmsAcceptanceOptions = {
    baseUrl: "http://127.0.0.1:3000",
    cookie: "synthetic-secret-cookie",
    workflow: "fixture validated by controlled API",
    agentId: agent,
    publishedVersion: version,
    assetId: 5,
    documentId: 7,
    intentKey: "stable-intent",
    publish: false,
    execute: false,
    maxWaitMs: 0,
    preflightReady: true,
  };
  return {
    calls,
    deps,
    options,
    set: ({
      canRun,
      canManage,
      jobStatus,
      error,
      wrongVersion,
    }: {
      canRun?: boolean;
      canManage?: boolean;
      jobStatus?: string;
      error?: boolean;
      wrongVersion?: boolean;
    }) => {
      if (canRun !== undefined) run = canRun;
      if (canManage !== undefined) manage = canManage;
      if (jobStatus) status = jobStatus;
      if (error !== undefined) jobError = error;
      if (wrongVersion !== undefined) badVersion = wrongVersion;
    },
  };
}
it("defaults to metadata/schema validation with no job or revision mutation", async () => {
  const t = setup();
  const r = await runCmsAcceptance(t.options, t.deps);
  assert.equal(r.state, "validated");
  assert.equal(
    t.calls.filter(
      (c) => c.path.includes("/versions") || c.path === "/api/agent-jobs",
    ).length,
    0,
  );
});
it("explicit publish/execute uses existing APIs and stable intent, never imports", async () => {
  const t = setup();
  const r = await runCmsAcceptance(
    { ...t.options, publish: true, execute: true },
    t.deps,
  );
  assert.equal(r.state, "completed");
  const post = t.calls.find((c) => c.path === "/api/agent-jobs")!;
  assert.equal(post.body.idempotency_key, "stable-intent");
  assert.deepEqual(post.body.inputs, { file: { asset_id: 5 } });
  assert.equal(post.body.tenant_id, undefined);
  assert.ok(!t.calls.some((c) => /import|approve|cancel/.test(c.path)));
  assert.doesNotMatch(
    JSON.stringify(r),
    /synthetic-secret-cookie|private fixture output/,
  );
});
it("does not retry a failed job POST", async () => {
  const t = setup();
  t.set({ error: true });
  await assert.rejects(() =>
    runCmsAcceptance({ ...t.options, execute: true }, t.deps),
  );
  assert.equal(t.calls.filter((c) => c.path === "/api/agent-jobs").length, 1);
});
it("blocks missing intent, preflight, permission or wrong published tool before submission", async () => {
  for (const variant of [
    "intent",
    "preflight",
    "permission",
    "wrong-version",
  ]) {
    const t = setup();
    const o = { ...t.options, execute: true };
    if (variant === "intent") o.intentKey = "";
    if (variant === "preflight") o.preflightReady = false;
    if (variant === "permission") t.set({ canRun: false });
    if (variant === "wrong-version") t.set({ wrongVersion: true });
    await assert.rejects(() => runCmsAcceptance(o, t.deps));
    assert.equal(t.calls.filter((c) => c.path === "/api/agent-jobs").length, 0);
  }
});
it("resumes existing job polling read-only and never reruns on timeout", async () => {
  const t = setup();
  t.set({ jobStatus: "RUNNING" });
  const r = await runCmsAcceptance({ ...t.options, jobId: id }, t.deps);
  assert.equal(r.state, "timed_out");
  assert.ok(t.calls.every((c) => c.method === "GET"));
});
it("reports terminal failure honestly without fetching a successful result", async () => {
  const t = setup();
  t.set({ jobStatus: "FAILED" });
  const r = await runCmsAcceptance({ ...t.options, jobId: id }, t.deps);
  assert.equal(r.state, "terminal_failure");
  assert.ok(!t.calls.some((c) => c.path.endsWith("/result")));
});
it("rejects a nonlocal origin before sending session credentials", async () => {
  const t = setup();
  await assert.rejects(() =>
    runCmsAcceptance(
      { ...t.options, baseUrl: "https://external.invalid" },
      t.deps,
    ),
  );
  assert.equal(t.calls.length, 0);
});
