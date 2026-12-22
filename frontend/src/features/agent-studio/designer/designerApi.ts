import { apiFetch } from "@/lib/api";
import type { DesignerSpec, DesignerTool, DesignerValidation } from "./designerModel";

const path = "/api/agent-studio";

export interface DesignerModelAlias {
  id: string;
  alias: string;
  version: number;
  provider: string;
  model_id: string;
  max_tokens_limit: number | null;
  tenant_id: number | null;
}

export interface DesignerPrompt {
  id: string;
  prompt_key: string;
  version: number;
  prompt_sha256: string;
  tenant_id: number | null;
}

export interface DesignerFeature {
  feature_key: string;
  label: string;
  required_inputs: Record<string, string>;
}

export interface DesignerRole {
  slug: string;
  name: string;
}

export interface WorkflowTemplate {
  id: string;
  label: string;
  description: string;
  feature: string | null;
  tools: string[];
  available: boolean;
  restriction_reasons: string[];
  yaml_spec: string;
  spec_json: DesignerSpec;
}

/** Tenant data the Designer's pickers use. Each part may be missing. */
export interface DesignerContext {
  models: DesignerModelAlias[];
  prompts: DesignerPrompt[];
  features: DesignerFeature[];
  roles: DesignerRole[];
  templates?: WorkflowTemplate[];
  contractError?: string;
  templateError?: boolean;
}

export interface DesignerApi {
  catalog(signal?: AbortSignal): Promise<DesignerTool[]>;
  validate(yaml: string, signal?: AbortSignal): Promise<DesignerValidation>;
  generate(
    prompt: string,
    feature?: string,
    signal?: AbortSignal,
  ): Promise<DesignerValidation & { yaml_spec: string }>;
  context?(signal?: AbortSignal): Promise<DesignerContext>;
}

async function optional<T>(p: Promise<T>, fallback: T): Promise<T> {
  try {
    return await p;
  } catch {
    return fallback;
  }
}

async function featureContracts(signal?: AbortSignal): Promise<DesignerFeature[]> {
  try {
    const result = await apiFetch<{ features: DesignerFeature[] }>(path + "/features/contracts", { signal });
    return result.features;
  } catch (error) {
    if ((error as { status?: number }).status !== 404) throw error;
    const result = await apiFetch<{ features: DesignerFeature[] }>(path + "/features", { signal });
    return result.features;
  }
}

export const designerApi: DesignerApi = {
  catalog: (signal) =>
    apiFetch<{ tools: DesignerTool[] }>(path + "/tools", { signal }).then(
      ({ tools }) => tools,
    ),
  validate: (yaml, signal) =>
    apiFetch(path + "/validate", {
      method: "POST",
      signal,
      body: JSON.stringify({ yaml_spec: yaml, require_tool_version: true }),
    }),
  generate: (prompt, feature, signal) =>
    apiFetch(path + "/generate-draft", {
      method: "POST",
      signal,
      body: JSON.stringify({
        prompt,
        ...(feature ? { feature_key: feature } : {}),
      }),
    }),
  context: async (signal) => {
    const [models, prompts, contracts, roles, templates] = await Promise.all([
      optional(apiFetch<{ models: DesignerModelAlias[] }>(path + "/models", { signal }).then((r) => r.models), []),
      optional(apiFetch<{ prompts: DesignerPrompt[] }>(path + "/prompts", { signal }).then((r) => r.prompts), []),
      featureContracts(signal).then((features) => ({ features, contractError: undefined }), (error: unknown) => ({
        features: [],
        contractError: designerError(error, "Business feature contracts"),
      })),
      optional(
        apiFetch<Array<{ slug: string; name: string }>>("/api/admin/roles", { signal }).then((r) =>
          r.map(({ slug, name }) => ({ slug, name })),
        ),
        [],
      ),
      optional(templatesApi.list(signal), null),
    ]);
    return { models, prompts, ...contracts, roles, templates: templates ?? [], templateError: templates === null };
  },
};

export const templatesApi = {
  list: (signal?: AbortSignal) =>
    apiFetch<{ templates: WorkflowTemplate[] }>(path + "/templates", { signal }).then(
      (r) => r.templates,
    ),
};

export function designerError(error: unknown, action: string): string {
  if (!(error instanceof Error)) return action + " failed. Try again.";
  const { status } = error as Error & { status?: number };
  if (status === 401) return "Sign in to use " + action + ".";
  if (status === 403)
    return "You do not have permission to use " + action + ".";
  if (status === 404) return action + " is unavailable on this CMS deployment.";
  if (status === 503 && action === "AI drafting")
    return "AI drafting is unavailable. You can continue in the editor.";
  if (action === "Business feature contracts") return "Business feature inputs could not be loaded. Retry before configuring a business workflow.";
  return error.message || action + " failed. Try again.";
}
