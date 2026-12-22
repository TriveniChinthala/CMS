import type { Db } from "../../db/pg/index.js";
import {
  resolveActiveModelRevision,
  resolveActivePromptRevision,
} from "./modelsAndPrompts.js";

export type ConfigSchema = {
  properties?: Record<string, ConfigSchema>;
  $ref?: string;
  $defs?: Record<string, ConfigSchema>;
  default?: unknown;
};

/**
 * Does this step call a model? A tool registered with `uses_llm` always may. A
 * deterministic tool calls one only when one of its `use_llm*` switches is on
 * (safety_check.use_llm_check, source_verifier.use_llm_semantic_check): the
 * shared Worker resolves the model alias only inside that branch.
 */
export function stepUsesModel(
  usesLlm: boolean,
  schema: ConfigSchema | null,
  config: Record<string, unknown>,
): boolean {
  if (usesLlm) return true;
  const props = schema?.properties ?? {};
  const names = new Set([...Object.keys(props), ...Object.keys(config)]);
  for (const name of names) {
    if (!name.startsWith("use_llm")) continue;
    const value = Object.hasOwn(config, name) ? config[name] : props[name]?.default;
    if (value === true) return true;
  }
  return false;
}

/**
 * Collect the model aliases and prompt keys a step will use, applying schema
 * defaults at every level (Harvest nests its claim finder's model alias).
 * Model aliases are collected only when the step calls a model.
 */
export function collectProviderKeys(
  schema: ConfigSchema,
  config: Record<string, unknown>,
  models: Set<string>,
  prompts: Set<string>,
  usesModel = true,
  defs: Record<string, ConfigSchema> = schema.$defs ?? {},
): void {
  const add = (target: Set<string>, value: unknown) => {
    if (typeof value === "string" && value.trim()) target.add(value.trim());
  };
  const seen = new Set<string>();
  for (const [name, declared] of Object.entries(schema.properties ?? {})) {
    seen.add(name);
    const ref = declared.$ref?.startsWith("#/$defs/") ? defs[declared.$ref.slice(8)] : undefined;
    const prop = ref ?? declared;
    const value = Object.hasOwn(config, name) ? config[name] : (declared.default ?? prop.default);
    if (name === "model_alias") {
      if (usesModel) add(models, value);
    } else if (name === "prompt_ref" || name === "prompt_key") add(prompts, value);
    else if (prop.properties && (value === undefined || (value && typeof value === "object" && !Array.isArray(value))))
      collectProviderKeys(prop, (value ?? {}) as Record<string, unknown>, models, prompts, usesModel, defs);
  }
  // Undeclared top-level keys keep the previous behaviour.
  if (!seen.has("model_alias") && usesModel) add(models, config.model_alias);
  if (!seen.has("prompt_key") && !seen.has("prompt_ref")) add(prompts, config.prompt_key ?? config.prompt_ref);
}

export interface ProviderKeyIssue {
  step_index: number;
  step_id: string;
  field: string;
  code: "model_alias_unavailable" | "prompt_unavailable";
  message: string;
}

/**
 * The model aliases and prompt keys a workflow needs that do not resolve to an
 * active revision for this tenant. Exact rows are still pinned only when a job
 * is submitted (decision 1); this reports problems before that point.
 */
export async function unresolvedProviderKeys(
  tx: Db,
  tenantId: number,
  spec: Record<string, unknown>,
  tools: Array<{ name: string; version: string; uses_llm: boolean; config_schema: Record<string, unknown> | null }>,
): Promise<ProviderKeyIssue[]> {
  const rawSteps = Array.isArray(spec.steps) ? (spec.steps as Array<Record<string, unknown>>) : [];
  const flatSteps: Array<{ index: number; step: Record<string, unknown> }> = [];
  for (const [index, step] of rawSteps.entries()) {
    if (step?.type === "for_each" && Array.isArray(step.steps)) {
      for (const child of step.steps as Array<Record<string, unknown>>) flatSteps.push({ index, step: child });
    } else if (step?.type !== "collect") {
      flatSteps.push({ index, step });
    }
  }
  const issues: ProviderKeyIssue[] = [];
  const modelCache = new Map<string, boolean>();
  const promptCache = new Map<string, boolean>();
  for (const { index, step } of flatSteps) {
    const tool = tools.find((t) => t.name === step?.type && t.version === step?.tool_version);
    if (!tool) continue;
    const config = (step.config && typeof step.config === "object" ? step.config : {}) as Record<string, unknown>;
    const schema = (tool.config_schema ?? {}) as ConfigSchema;
    const models = new Set<string>();
    const prompts = new Set<string>();
    collectProviderKeys(schema, config, models, prompts, stepUsesModel(tool.uses_llm, schema, config));
    const stepId = typeof step.id === "string" ? step.id : "";
    for (const alias of models) {
      if (!modelCache.has(alias))
        modelCache.set(alias, !!(await resolveActiveModelRevision(tx, tenantId, alias)));
      if (!modelCache.get(alias))
        issues.push({
          step_index: index,
          step_id: stepId,
          field: "config.model_alias",
          code: "model_alias_unavailable",
          message: `Model alias '${alias}' is not configured for this tenant. Create it in Models or choose a configured alias.`,
        });
    }
    for (const key of prompts) {
      if (!promptCache.has(key))
        promptCache.set(key, !!(await resolveActivePromptRevision(tx, tenantId, key)));
      if (!promptCache.get(key))
        issues.push({
          step_index: index,
          step_id: stepId,
          field: "config.prompt_ref",
          code: "prompt_unavailable",
          message: `Prompt '${key}' does not exist for this tenant. Create it under Prompts or choose an existing prompt.`,
        });
    }
  }
  return issues;
}
