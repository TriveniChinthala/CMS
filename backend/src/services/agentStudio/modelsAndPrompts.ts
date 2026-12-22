import crypto from "node:crypto";
import type { Db } from "../../db/pg/index.js";
import { withAgentTx } from "./agentDb.js";

export interface ModelAliasRow {
  id: string;
  tenant_id: number | null;
  alias: string;
  version: number;
  provider: string;
  model_id: string;
  max_tokens_limit: number | null;
  is_active: boolean;
  created_at: string;
}

export interface PromptRow {
  id: string;
  tenant_id: number | null;
  prompt_key: string;
  version: number;
  system_prompt: string;
  variables_schema: Record<string, unknown> | null;
  prompt_sha256: string;
  is_active: boolean;
  created_by: number | null;
  created_at: string;
}

export function resolveActiveModelRevision(tx: Db, tenantId: number, alias: string) {
  return tx.get<
    Pick<ModelAliasRow, "tenant_id" | "alias" | "version" | "provider" | "model_id" | "max_tokens_limit">
    & { row_id: string }
  >(
    `SELECT id AS row_id, tenant_id, alias, version, provider, model_id, max_tokens_limit
       FROM agent.model_aliases
      WHERE alias = ? AND is_active = true AND (tenant_id = ? OR tenant_id IS NULL)
      ORDER BY (tenant_id IS NOT NULL) DESC, version DESC
      LIMIT 1`,
    [alias, tenantId],
  );
}

export function resolveActivePromptRevision(tx: Db, tenantId: number, key: string) {
  return tx.get<Pick<PromptRow, "tenant_id" | "version" | "prompt_sha256"> & {
    row_id: string;
    key: string;
  }>(
    `SELECT id AS row_id, tenant_id, prompt_key AS key, version, prompt_sha256
       FROM agent.prompts
      WHERE prompt_key = ? AND is_active = true AND (tenant_id = ? OR tenant_id IS NULL)
      ORDER BY (tenant_id IS NOT NULL) DESC, version DESC
      LIMIT 1`,
    [key, tenantId],
  );
}

export async function listModelAliases(
  tenantId: number,
): Promise<ModelAliasRow[]> {
  return withAgentTx(tenantId, (tx) =>
    tx.all<ModelAliasRow>(
      `SELECT id, tenant_id, alias, version, provider, model_id, max_tokens_limit, is_active, created_at
         FROM agent.model_aliases
        WHERE (tenant_id IS NULL OR tenant_id = ?) AND is_active = true
        ORDER BY alias ASC, (tenant_id IS NOT NULL) DESC, version DESC`,
      [tenantId],
    ),
  );
}

export async function createModelAlias(
  tenantId: number,
  input: {
    alias: string;
    provider?: string;
    model_id: string;
    max_tokens_limit?: number | null;
  },
): Promise<ModelAliasRow> {
  return withAgentTx(tenantId, async (tx) => {
    await tx.get("SELECT pg_advisory_xact_lock(?,hashtext(?))", [
      tenantId,
      "model-alias:" + input.alias,
    ]);
    const maxRow = await tx.get<{ next_ver: number }>(
      `SELECT COALESCE(MAX(version), 0) + 1 AS next_ver
         FROM agent.model_aliases
        WHERE tenant_id = ? AND alias = ?`,
      [tenantId, input.alias],
    );
    const nextVersion = Number(maxRow?.next_ver ?? 1);
    const row = await tx.get<ModelAliasRow>(
      `INSERT INTO agent.model_aliases (
         tenant_id, alias, version, provider, model_id, max_tokens_limit, is_active
       ) VALUES (?, ?, ?, ?, ?, ?, true)
       RETURNING id, tenant_id, alias, version, provider, model_id, max_tokens_limit, is_active, created_at`,
      [
        tenantId,
        input.alias,
        nextVersion,
        input.provider ?? "anthropic",
        input.model_id,
        input.max_tokens_limit ?? null,
      ],
    );
    return row!;
  });
}

export async function listPrompts(tenantId: number): Promise<PromptRow[]> {
  return withAgentTx(tenantId, (tx) =>
    tx.all<PromptRow>(
      `SELECT id, tenant_id, prompt_key, version, system_prompt, variables_schema,
              prompt_sha256, is_active, created_by, created_at
         FROM agent.prompts
        WHERE (tenant_id IS NULL OR tenant_id = ?) AND is_active = true
        ORDER BY prompt_key ASC, version DESC`,
      [tenantId],
    ),
  );
}

export async function createPrompt(
  tenantId: number,
  userId: number,
  input: {
    prompt_key: string;
    system_prompt: string;
    variables_schema?: Record<string, unknown> | null;
  },
): Promise<PromptRow> {
  const promptSha256 = crypto
    .createHash("sha256")
    .update(input.system_prompt, "utf8")
    .digest("hex");

  return withAgentTx(tenantId, async (tx) => {
    await tx.get("SELECT pg_advisory_xact_lock(?,hashtext(?))", [
      tenantId,
      "agent-prompt:" + input.prompt_key,
    ]);
    const maxRow = await tx.get<{ next_ver: number }>(
      `SELECT COALESCE(MAX(version), 0) + 1 AS next_ver
         FROM agent.prompts
        WHERE tenant_id = ? AND prompt_key = ?`,
      [tenantId, input.prompt_key],
    );
    const nextVersion = Number(maxRow?.next_ver ?? 1);
    const row = await tx.get<PromptRow>(
      `INSERT INTO agent.prompts (
         tenant_id, prompt_key, version, system_prompt, variables_schema, prompt_sha256, is_active, created_by
       ) VALUES (?, ?, ?, ?, ?::jsonb, ?, true, ?)
       RETURNING id, tenant_id, prompt_key, version, system_prompt, variables_schema,
                 prompt_sha256, is_active, created_by, created_at`,
      [
        tenantId,
        input.prompt_key,
        nextVersion,
        input.system_prompt,
        input.variables_schema != null
          ? JSON.stringify(input.variables_schema)
          : null,
        promptSha256,
        userId,
      ],
    );
    return row!;
  });
}
