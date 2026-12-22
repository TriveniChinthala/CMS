export interface CmsAcceptanceOptions {
  baseUrl: string;
  cookie: string;
  workflow?: string;
  agentId?: string;
  publishedVersion?: string;
  assetId?: number;
  documentId?: number;
  intentKey?: string;
  jobId?: string;
  preflightReady?: boolean;
  publish: boolean;
  execute: boolean;
  maxWaitMs: number;
}
export interface CmsAcceptanceDeps {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<unknown>;
}
/** Operator tool only: no alternate API server, Worker, extraction or business import. */
export async function runCmsAcceptance(
  o: CmsAcceptanceOptions,
  d: CmsAcceptanceDeps,
) {
  const base = new URL(o.baseUrl);
  if (
    !["localhost", "127.0.0.1", "[::1]"].includes(base.hostname) ||
    !["http:", "https:"].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    base.pathname !== "/"
  )
    throw Error("Local origin required");
  if (!Number.isFinite(o.maxWaitMs) || o.maxWaitMs < 0 || o.maxWaitMs > 1800000)
    throw Error("Invalid wait budget");
  const uuid = (s: string | undefined) =>
    !!s &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(s);
  async function request(path: string, body?: unknown): Promise<any> {
    const response = await d.fetch(new URL(path, base), {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", Cookie: o.cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok)
      throw Error("CMS request failed with status " + response.status);
    return response.json();
  }
  const session = await request("/api/auth/me");
  if (!session.user?.agent_capabilities)
    throw Error("CMS user capabilities required");
  let jobId = o.jobId,
    version = o.publishedVersion;
  if (!jobId) {
    const catalog = await request("/api/agent-studio/tools");
    const tool = catalog.tools?.find(
      (t: any) => t.name === "pdf_extract" && t.version === "2.0.0",
    );
    if (!tool?.metadata_sha256) throw Error("Exact PDF v2 metadata required");
    if (!o.workflow) throw Error("Canonical YAML fixture required");
    const validation = await request("/api/agent-studio/validate", {
      yaml_spec: o.workflow,
      require_tool_version: true,
    });
    if (!validation.valid) throw Error("Workflow invalid");
    // This script is deliberately scoped to the initial non-LLM single-tool milestone.
    if (
      validation.spec_json?.steps?.length !== 1 ||
      validation.spec_json.steps[0].type !== "pdf_extract" ||
      validation.spec_json.steps[0].tool_version !== "2.0.0"
    )
      throw Error("Only approved PDF v2 smoke fixture is allowed");
    if (o.publish) {
      if (!session.user.agent_capabilities.manage || !uuid(o.agentId))
        throw Error("Management capability and existing agent UUID required");
      const draft = await request(
        `/api/agent-studio/agents/${o.agentId}/versions`,
        { yaml_spec: o.workflow },
      );
      const published = await request(
        `/api/agent-studio/agents/${o.agentId}/versions/${draft.version.id}/publish`,
        {},
      );
      version = published.version.id;
    }
    if (!o.execute)
      return {
        state: o.publish ? "published" : "validated",
        published_version: version ?? null,
        tool: "pdf_extract@2.0.0",
        metadata_sha256: tool.metadata_sha256,
      };
    if (!o.preflightReady)
      throw Error(
        "A passing approved preflight receipt is required before submission",
      );
    if (
      !session.user.agent_capabilities.run ||
      !uuid(version) ||
      !Number.isSafeInteger(o.assetId) ||
      o.assetId! < 1 ||
      !Number.isSafeInteger(o.documentId) ||
      o.documentId! < 1 ||
      !o.intentKey?.trim()
    )
      throw Error(
        "Published version,authorized IDs and explicit stable intent key required",
      );
    if (!uuid(o.agentId))
      throw Error(
        "Existing agent UUID required to verify the published definition",
      );
    const versions = await request(
      `/api/agent-studio/agents/${o.agentId}/versions`,
    );
    const selected = versions.versions?.find(
      (v: any) => v.id === version && v.status === "published",
    );
    if (
      selected?.spec_json?.steps?.length !== 1 ||
      selected.spec_json.steps[0].type !== "pdf_extract" ||
      selected.spec_json.steps[0].tool_version !== "2.0.0"
    )
      throw Error(
        "Selected published revision is not the PDF v2 smoke workflow",
      );
    const submitted = await request("/api/agent-jobs", {
      agent_version_id: version,
      idempotency_key: o.intentKey,
      document_id: o.documentId,
      inputs: { file: { asset_id: o.assetId } },
    });
    jobId = submitted.job?.id;
  }
  if (!uuid(jobId)) throw Error("Valid job UUID required");
  const started = Date.now();
  let rounds = 0;
  do {
    const { job } = await request(`/api/agent-jobs/${jobId}`);
    if (["COMPLETED", "DONE"].includes(job.status)) {
      const { result } = await request(`/api/agent-jobs/${jobId}/result`);
      if (!result || result.outcome !== "COMPLETED")
        throw Error("Authoritative completed result unavailable");
      return {
        state: "completed",
        job_id: jobId,
        status: job.status,
        result_sha256: result.result_sha256 ?? null,
        result_keys: Object.keys(result.result_payload ?? {}),
        has_artifact: !!result.result_artifact_key,
        execution_evidence:
          "Verify this output came from the actual aligned Worker; the client does not execute tools or import business data.",
      };
    }
    if (["FAILED", "CANCELLED", "REJECTED", "EXPIRED"].includes(job.status))
      return { state: "terminal_failure", job_id: jobId, status: job.status };
    if (
      Date.now() - started >= o.maxWaitMs ||
      ++rounds > Math.ceil(o.maxWaitMs / 1000) + 1
    )
      break;
    await d.sleep(1000);
  } while (true);
  return {
    state: "timed_out",
    job_id: jobId,
    action:
      "Resume read-only polling with --job-id. No rerun,cancellation or import was issued.",
  };
}
