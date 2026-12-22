import { apiDelete, apiFetch, apiPatch, apiPost, apiPut } from "@/lib/api";
import type { Job } from "../types";
type FeatureCompatibility = { compatible: boolean; reasons: string[]; result_mode: "review_only" | "import_capable" | null };

const path = "/api/agent-studio";
export const studioPath = "/app/agent-studio";

export interface Agent {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  status: string;
  latest_version?: number | null;
  published_version?: number | null;
  last_job_at?: string | null;
  last_job_status?: string | null;
  last_job_trigger?: string | null;
  updated_at?: string;
}

export interface AgentVersion {
  id: string;
  version: number;
  status: string;
  yaml_spec: string;
  spec_json: unknown;
  spec_sha256: string;
  created_at?: string;
  published_at?: string | null;
}

export interface ModelAlias {
  id: string;
  tenant_id: number | null;
  alias: string;
  version: number;
  provider: string;
  model_id: string;
  max_tokens_limit: number | null;
}

export interface Prompt {
  id: string;
  tenant_id: number | null;
  prompt_key: string;
  version: number;
  system_prompt: string;
  variables_schema: Record<string, unknown> | null;
  prompt_sha256: string;
}

export interface FeatureBinding {
  id: string;
  feature_key: string;
  agent_name?: string;
  agent_version?: number;
  is_active: boolean;
}

export interface SupportedProvider {
  provider: string;
  label: string;
  adapter: string;
  local_only: boolean;
  credentials: "worker_operator" | "cms_managed" | "none_required";
}

export interface FeatureIntegration {
  feature_key: "pi_extraction" | "harvest_claims";
  label: string;
  description: string;
  business_path: string;
  import_kind: "pi-sections" | "claims";
  required_inputs: Record<string, string>;
  binding: {
    agent_id: string;
    agent_version_id: string;
    agent_name: string;
    agent_slug: string;
    agent_version: number;
    updated_at: string;
  } | null;
  compatibility: FeatureCompatibility;
  readiness_issues?: string[];
  active: boolean;
  reason: string;
}
export interface FeatureCandidate {
  agent_id: string;
  agent_version_id: string;
  agent_name: string;
  version: number;
  result_mode: FeatureCompatibility["result_mode"];
}

export interface UsageRow {
  jobs?: number;
  succeeded?: number;
  failed?: number;
  cancelled?: number;
  stopped_at_approval?: number;
  pending_approvals?: number;
  in_progress?: number;
  test_runs?: number;
  duration_ms_total?: number | null;
  duration_ms_avg?: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  agent_id?: string;
  agent_name?: string;
  agent_slug?: string;
  agent_version_id?: string;
  agent_version?: number;
  model?: string;
  steps?: number;
  surface?: string;
  calls?: number;
  /** Historical rows whose output tokens were estimates; their tokens are excluded. */
  estimated_calls?: number;
}

export interface UsageSummary {
  range: { from: string; to: string; trigger: "all" | "business" | "test" };
  agent_jobs: {
    totals: UsageRow;
    by_agent: UsageRow[];
    by_version: UsageRow[];
    by_model: UsageRow[];
  };
  sync_ai: UsageRow[];
  pricing: null;
  notes: string[];
}

export interface Operations {
  jobs: { status: string; count: number }[];
  outbox: {
    pending: number;
    retrying: number;
    failed: number;
    oldest_pending_at: string | null;
  };
  response_outbox?: Operations["outbox"];
  leases: { expired: number };
  approvals: { expired_pending: number };
  dispatch_events: {
    id: string;
    job_id: string;
    status: string;
    attempts: number;
    next_attempt_at: string | null;
    last_error: string | null;
  }[];
}

export interface RuntimeStatus {
  immutable_sources_configured: boolean;
  configured: boolean;
  reason: string | null;
  message: string;
  local_activation: boolean;
  worker: {
    state: "not_configured" | "delayed" | "active" | "idle" | "unknown";
    message: string;
    last_activity_at: string | null;
  };
}

export const studioApi = {
  featureCandidates: (signal?: AbortSignal) =>
    apiFetch<{ candidates: Record<FeatureIntegration["feature_key"], FeatureCandidate[]> }>(path + "/feature-candidates", { signal })
      .catch((error: unknown) => {
        // An older CMS bundle can serve the per-version check without the bulk route.
        if (!(error instanceof Error) || (error as Error & { status?: number }).status !== 404) throw error;
        return legacyFeatureCandidates(signal);
      }),
  runtime: (signal?: AbortSignal) =>
    apiFetch<RuntimeStatus>(path + "/runtime", { signal }),
  compatibility: (featureKey: string, versionId: string, signal?: AbortSignal) =>
    apiFetch<FeatureCompatibility>(
      `${path}/features/${encodeURIComponent(featureKey)}/compatibility?agent_version_id=${encodeURIComponent(versionId)}`,
      { signal },
    ),
  agents: (offset: number, signal?: AbortSignal, search = "") =>
    apiFetch<{ agents: Agent[] }>(
      `${path}/agents?limit=50&offset=${offset}` +
        (search.trim() ? `&search=${encodeURIComponent(search.trim())}` : ""),
      { signal },
    ),
  /** Every agent, read in pages of 200 (the API maximum), for selection lists that must not drop agents. */
  allAgents: async (signal?: AbortSignal) => {
    const all: Agent[] = [];
    for (let offset = 0; offset < 5000; offset += 200) {
      const page = await apiFetch<{ agents: Agent[] }>(`${path}/agents?limit=200&offset=${offset}`, { signal });
      all.push(...page.agents);
      if (page.agents.length < 200) break;
    }
    return { agents: all };
  },
  createAgent: (body: { slug?: string; name: string; description?: string }) =>
    apiPost<{ agent: Agent }>(path + "/agents", body),
  agent: (id: string, signal?: AbortSignal) =>
    apiFetch<{ agent: Agent }>(`${path}/agents/${encodeURIComponent(id)}`, {
      signal,
    }),
  updateAgent: (id: string, body: { name: string; description: string }) =>
    apiPatch<{ agent: Agent }>(
      `${path}/agents/${encodeURIComponent(id)}`,
      body,
    ),
  versions: (id: string, signal?: AbortSignal) =>
    apiFetch<{ versions: AgentVersion[] }>(
      `${path}/agents/${encodeURIComponent(id)}/versions`,
      { signal },
    ),
  createDraft: (id: string, yaml_spec: string) =>
    apiPost<{ version: AgentVersion }>(
      `${path}/agents/${encodeURIComponent(id)}/versions`,
      { yaml_spec },
    ),
  saveDraft: (id: string, version: string, yaml_spec: string) =>
    apiPut<{ version: AgentVersion }>(
      `${path}/agents/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}`,
      { yaml_spec },
    ),
  publish: (id: string, version: string) =>
    apiPost<{ version: AgentVersion }>(
      `${path}/agents/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}/publish`,
      {},
    ),
  deleteVersion: (id: string, version: string) =>
    apiDelete<{ deleted: true; mode: "deleted" | "deprecated"; version_id: string; version: number }>(
      `${path}/agents/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}`,
    ),
  run: (body: {
    agent_version_id?: string;
    feature_key?: string;
    inputs: Record<string, unknown>;
    idempotency_key: string;
    document_id?: number;
    brand_id?: number;
    trigger_type?: "test";
  }) => apiPost<{ job: Job }>("/api/agent-jobs", body),
  runHarvest: (body: {
    document_id: number;
    document_version_id?: number;
    asset_ids?: number[];
    selected_pi?: { reference_id: number; revision: string; section_ids?: number[] };
    idempotency_key: string;
    agent_version_id?: string;
    test_run?: true;
  }) => apiPost<{ job: Job }>("/api/agent-jobs/harvest", body),
  models: (signal?: AbortSignal) =>
    apiFetch<{ models: ModelAlias[]; cms_default_model?: string | null }>(path + "/models", { signal }),
  createModel: (
    body: Pick<
      ModelAlias,
      "alias" | "provider" | "model_id" | "max_tokens_limit"
    > | Pick<ModelAlias, "alias" | "max_tokens_limit"> & { use_cms_default: true },
  ) => apiPost<{ model: ModelAlias }>(path + "/models", body),
  prompts: (signal?: AbortSignal) =>
    apiFetch<{ prompts: Prompt[] }>(path + "/prompts", { signal }),
  createPrompt: (
    body: Pick<Prompt, "prompt_key" | "system_prompt" | "variables_schema">,
  ) => apiPost<{ prompt: Prompt }>(path + "/prompts", body),
  bindings: (signal?: AbortSignal) =>
    apiFetch<{ bindings: FeatureBinding[] }>(path + "/bindings", { signal }),
  setBinding: (
    featureKey: string,
    body: { agent_id: string; agent_version_id: string },
  ) =>
    apiPut<{ binding: FeatureBinding; replaced_binding_id: string | null }>(
      `${path}/bindings/${encodeURIComponent(featureKey)}`,
      body,
    ),
  deleteBinding: (featureKey: string) =>
    apiDelete<unknown>(`${path}/bindings/${encodeURIComponent(featureKey)}`),
  features: (signal?: AbortSignal) =>
    apiFetch<{ features: FeatureIntegration[] }>(path + "/features", {
      signal,
    }),
  providers: (signal?: AbortSignal) =>
    apiFetch<{
      providers: SupportedProvider[];
      secret_store: { approved: boolean; reason: string };
    }>(path + "/providers", { signal }),
  usage: (
    query: { from: string; to: string; trigger: "all" | "business" | "test" },
    signal?: AbortSignal,
  ) =>
    apiFetch<UsageSummary>(
      `${path}/usage?from=${encodeURIComponent(query.from)}&to=${encodeURIComponent(query.to)}&trigger=${query.trigger}`,
      { signal },
    ),
  operations: (signal?: AbortSignal) =>
    apiFetch<Operations>(path + "/operations", { signal }),
};

async function legacyFeatureCandidates(signal?: AbortSignal) {
  const { agents } = await studioApi.allAgents(signal);
  const active = agents.filter((agent) => agent.status === "active" && agent.published_version !== null);
  const candidates: Record<FeatureIntegration["feature_key"], FeatureCandidate[]> = {
    pi_extraction: [],
    harvest_claims: [],
  };
  const keys = Object.keys(candidates) as FeatureIntegration["feature_key"][];
  for (let offset = 0; offset < active.length; offset += 4) {
    const inspected = await Promise.all(active.slice(offset, offset + 4).map(async (agent) => {
      const { versions } = await studioApi.versions(agent.id, signal);
      const matches: { feature: FeatureIntegration["feature_key"]; candidate: FeatureCandidate }[] = [];
      for (const version of versions) {
        if (version.status !== "published") continue;
        await Promise.all(keys.map(async (feature) => {
          const result = await studioApi.compatibility(feature, version.id, signal);
          if (result.compatible) matches.push({
            feature,
            candidate: {
              agent_id: agent.id,
              agent_version_id: version.id,
              agent_name: agent.name,
              version: version.version,
              result_mode: result.result_mode ?? null,
            },
          });
        }));
      }
      return matches;
    }));
    for (const { feature, candidate } of inspected.flat()) candidates[feature].push(candidate);
  }
  return { candidates };
}
