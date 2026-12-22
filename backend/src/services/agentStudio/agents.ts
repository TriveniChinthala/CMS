import * as yaml from "js-yaml";
import { type Db } from "../../db/pg/index.js";
import { withAgentTx } from "./agentDb.js";
import { listToolCatalog } from "./catalog.js";
import { checkWorkflowContracts } from "./workflowContracts.js";
import { unresolvedProviderKeys } from "./providerKeys.js";
import {
  SUPPORTED_FEATURES,
  checkFeatureCompatibility,
  isSupportedFeature,
} from "./featureRegistry.js";
import {
  computeSpecSha256,
  validateYamlSpec,
  YamlSpecParseError,
  type SpecValidationResult,
} from "./specValidator.js";

export interface AgentRow {
  id: string;
  tenant_id: number;
  slug: string;
  name: string;
  description: string | null;
  status: "active" | "archived";
  created_by: number;
  created_at: string;
  updated_at: string;
}

export interface AgentVersionRow {
  id: string;
  tenant_id: number;
  agent_id: string;
  version: number;
  status: "draft" | "published" | "deprecated";
  yaml_spec: string;
  spec_json: Record<string, unknown>;
  spec_sha256: string;
  published_at: string | null;
  published_by: number | null;
  created_by: number;
  created_at: string;
}

export class AgentStudioError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: unknown,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export async function listAgents(
  tenantId: number,
  opts: {
    status?: "active" | "archived";
    limit?: number;
    offset?: number;
    /** Case-insensitive substring of the agent name or slug (AI Playground search). */
    search?: string;
  } = {},
): Promise<
  Array<
    AgentRow & {
      latest_version: number | null;
      published_version: number | null;
      last_job_at: string | null;
      last_job_status: string | null;
      last_job_trigger: string | null;
    }
  >
> {
  const limit = Math.min(Math.max(1, Number(opts.limit ?? 50)), 200);
  const offset = Math.max(0, Number(opts.offset ?? 0));
  return withAgentTx(tenantId, async (tx) => {
    const params: unknown[] = [tenantId];
    let statusClause = "";
    if (opts.status) {
      statusClause = "AND a.status = ?";
      params.push(opts.status);
    }
    const search = opts.search?.trim().slice(0, 120);
    if (search) {
      const pattern = "%" + search.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
      statusClause += " AND (a.name ILIKE ? OR a.slug ILIKE ?)";
      params.push(pattern, pattern);
    }
    params.push(limit, offset);
    return tx.all(
      `SELECT a.id, a.tenant_id, a.slug, a.name, a.description, a.status,
              a.created_by, a.created_at, a.updated_at,
              (SELECT MAX(v.version) FROM agent.agent_versions v
                WHERE v.agent_id = a.id AND v.tenant_id = a.tenant_id AND v.status <> 'deprecated') AS latest_version,
              (SELECT MAX(v.version) FROM agent.agent_versions v
                WHERE v.agent_id = a.id AND v.tenant_id = a.tenant_id AND v.status = 'published') AS published_version,
              lj.created_at AS last_job_at, lj.status AS last_job_status, lj.trigger_type AS last_job_trigger
         FROM agent.agents a
         LEFT JOIN LATERAL (
           SELECT j.created_at, j.status, j.trigger_type FROM agent.execution_jobs j
            WHERE j.agent_id = a.id AND j.tenant_id = a.tenant_id
            ORDER BY j.created_at DESC LIMIT 1
         ) lj ON true
        WHERE a.tenant_id = ? ${statusClause}
        ORDER BY a.updated_at DESC, a.created_at DESC
        LIMIT ? OFFSET ?`,
      params,
    );
  });
}

export async function getAgentWithVersions(
  tenantId: number,
  agentId: string,
): Promise<{ agent: AgentRow; versions: AgentVersionRow[] } | null> {
  return withAgentTx(tenantId, async (tx) => {
    const agent = await tx.get<AgentRow>(
      `SELECT id, tenant_id, slug, name, description, status, created_by, created_at, updated_at
         FROM agent.agents
        WHERE id = ? AND tenant_id = ?`,
      [agentId, tenantId],
    );
    if (!agent) return null;
    const versions = await tx.all<AgentVersionRow>(
      `SELECT id, tenant_id, agent_id, version, status, yaml_spec, spec_json, spec_sha256,
              published_at, published_by, created_by, created_at
         FROM agent.agent_versions
        WHERE agent_id = ? AND tenant_id = ? AND status <> 'deprecated'
        ORDER BY version DESC`,
      [agentId, tenantId],
    );
    return { agent, versions };
  });
}

export async function createAgent(
  tenantId: number,
  userId: number,
  input: { slug?: string; name: string; description?: string | null },
): Promise<AgentRow> {
  return withAgentTx(tenantId, async (tx) => {
    const name = input.name.trim();
    const normalized = name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
      .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    const base = input.slug ?? (/^[a-z]/.test(normalized) ? normalized : normalized ? "agent-" + normalized : "agent");
    for (let sequence = 1; ; sequence++) {
      const suffix = sequence === 1 ? "" : `-${sequence}`;
      const slug = base.slice(0, 128 - suffix.length).replace(/-+$/g, "") + suffix;
      const row = await tx.get<AgentRow>(
      `INSERT INTO agent.agents (tenant_id, slug, name, description, status, created_by)
       VALUES (?, ?, ?, ?, 'active', ?)
       ON CONFLICT (tenant_id, slug) DO NOTHING
       RETURNING id, tenant_id, slug, name, description, status, created_by, created_at, updated_at`,
        [tenantId, input.slug ?? slug, name, input.description ?? null, userId],
      );
      if (row) return row;
      if (input.slug) throw new AgentStudioError(409, "agent_slug_exists", `Agent slug '${input.slug}' already exists.`);
    }
  });
}

export async function updateAgent(
  tenantId: number,
  agentId: string,
  input: {
    name?: string;
    description?: string | null;
    status?: "active" | "archived";
  },
): Promise<{ before: AgentRow; after: AgentRow }> {
  return withAgentTx(tenantId, async (tx) => {
    const before = await tx.get<AgentRow>(
      `SELECT id, tenant_id, slug, name, description, status, created_by, created_at, updated_at
         FROM agent.agents WHERE id = ? AND tenant_id = ?`,
      [agentId, tenantId],
    );
    if (!before) {
      throw new AgentStudioError(404, "not_found", "Agent not found.");
    }
    const name = input.name !== undefined ? input.name.trim() : before.name;
    const description =
      input.description !== undefined ? input.description : before.description;
    const status = input.status ?? before.status;
    const after = await tx.get<AgentRow>(
      `UPDATE agent.agents
          SET name = ?, description = ?, status = ?, updated_at = now()
        WHERE id = ? AND tenant_id = ?
       RETURNING id, tenant_id, slug, name, description, status, created_by, created_at, updated_at`,
      [name, description, status, agentId, tenantId],
    );
    return { before, after: after! };
  });
}

/** `steps[2].config: …` → step 2, field `config`. */
function issueFromMessage(message: string, spec: Record<string, unknown> | null) {
  const m = /^steps\[(\d+)\]\.([a-z_]+)(?:\.([\w.]+))?:\s*(.*)$/s.exec(message);
  const steps = Array.isArray(spec?.steps) ? (spec!.steps as Array<Record<string, unknown>>) : [];
  if (!m)
    return {
      severity: "error" as const,
      code: "invalid_workflow",
      step_index: null,
      step_id: null,
      field: /^outputs\b/.test(message) ? "outputs" : null,
      message,
    };
  const index = Number(m[1]);
  const id = steps[index]?.id;
  return {
    severity: "error" as const,
    code: "invalid_workflow",
    step_index: index,
    step_id: typeof id === "string" ? id : null,
    field: m[3] ? `${m[2]}.${m[3]}` : m[2]!,
    message: m[4]!,
  };
}

export async function validateWorkflowYaml(
  db: Db,
  yamlSpec: string,
  opts: { requireToolVersion?: boolean; tenantId?: number } = {},
): Promise<SpecValidationResult> {
  const tools = await listToolCatalog(db, { includeInactive: true });
  try {
    const result = validateYamlSpec(yamlSpec, tools, opts);
    const issues: NonNullable<SpecValidationResult["issues"]> = [
      ...result.structural_errors.map((m) => issueFromMessage(m, null)),
      ...result.semantic_errors.map((m) => issueFromMessage(m, result.spec_json)),
    ];
    if (result.structural_errors.length === 0 && result.spec_json) {
      const contract = checkWorkflowContracts(result.spec_json, tools, opts.tenantId);
      issues.push(...contract);
      const errors = contract.filter((i) => i.severity === "error");
      if (errors.length) {
        return {
          ...result,
          valid: false,
          spec_sha256: null,
          semantic_errors: [
            ...result.semantic_errors,
            ...errors.map((i) =>
              i.step_index === null
                ? `${i.field ?? "workflow"}: ${i.message}`
                : `steps[${i.step_index}].${i.field ?? "step"}: ${i.message}`,
            ),
          ],
          issues,
        };
      }
    }
    return { ...result, issues };
  } catch (err) {
    if (err instanceof YamlSpecParseError) {
      return {
        valid: false,
        spec_json: null,
        spec_sha256: null,
        structural_errors: [`${err.code}: ${err.message}`],
        semantic_errors: [],
        issues: [issueFromMessage(`${err.code}: ${err.message}`, null)],
      };
    }
    throw err;
  }
}

/**
 * Tenant-specific readiness of a valid workflow: model aliases and prompts that
 * do not resolve (blocking for publish), and compatibility with the business
 * feature named by its trigger (advisory; enforced when mapping).
 */
export async function authoringIssues(
  tx: Db,
  tenantId: number,
  spec: Record<string, unknown>,
): Promise<NonNullable<SpecValidationResult["issues"]>> {
  const tools = await listToolCatalog(tx, { includeInactive: true });
  const issues: NonNullable<SpecValidationResult["issues"]> = (
    await unresolvedProviderKeys(tx, tenantId, spec, tools)
  ).map((i) => ({ ...i, severity: "error" as const }));
  const trigger = (spec.trigger ?? {}) as Record<string, unknown>;
  const feature = typeof trigger.feature === "string" ? trigger.feature : "";
  if (isSupportedFeature(feature)) {
    for (const reason of checkFeatureCompatibility(feature, spec, tenantId).reasons)
      issues.push({
        severity: "warning",
        code: "feature_incompatible",
        step_index: null,
        step_id: null,
        field: "trigger.feature",
        message: `Not mappable to ${SUPPORTED_FEATURES[feature].label}: ${reason}`,
      });
  }
  return issues;
}

function assertValidResultOrThrow(
  result: SpecValidationResult,
  expectedSlug?: string,
): { specJson: Record<string, unknown>; specSha256: string } {
  if (!result.valid || !result.spec_json) {
    throw new AgentStudioError(
      400,
      "invalid_workflow_spec",
      "Workflow specification failed validation.",
      {
        structural_errors: result.structural_errors,
        semantic_errors: result.semantic_errors,
      },
    );
  }
  if (expectedSlug && result.spec_json.agent !== expectedSlug) {
    throw new AgentStudioError(
      400,
      "agent_slug_mismatch",
      `Workflow 'agent' field ('${String(result.spec_json.agent)}') must match agent slug '${expectedSlug}'.`,
    );
  }
  return {
    specJson: result.spec_json,
    specSha256: result.spec_sha256 ?? computeSpecSha256(result.spec_json),
  };
}

export async function listAgentVersions(
  tenantId: number,
  agentId: string,
): Promise<AgentVersionRow[]> {
  return withAgentTx(tenantId, async (tx) => {
    const agent = await tx.get<{ id: string }>(
      "SELECT id FROM agent.agents WHERE id = ? AND tenant_id = ?",
      [agentId, tenantId],
    );
    if (!agent)
      throw new AgentStudioError(404, "not_found", "Agent not found.");
    return tx.all<AgentVersionRow>(
      `SELECT id, tenant_id, agent_id, version, status, yaml_spec, spec_json, spec_sha256,
              published_at, published_by, created_by, created_at
         FROM agent.agent_versions
        WHERE agent_id = ? AND tenant_id = ? AND status <> 'deprecated'
        ORDER BY version DESC`,
      [agentId, tenantId],
    );
  });
}

function alignDraftVersion(
  yamlText: string,
  spec: Record<string, unknown>,
  version: number,
) {
  const specJson = { ...spec, version };
  return {
    yamlSpec:
      spec.version === version
        ? yamlText
        : yaml.dump(specJson, { noRefs: true, lineWidth: -1 }),
    specJson,
    specSha256: computeSpecSha256(specJson),
  };
}

export async function createDraftVersion(
  tenantId: number,
  userId: number,
  agentId: string,
  input: { yaml_spec: string },
): Promise<AgentVersionRow> {
  return withAgentTx(tenantId, async (tx) => {
    const agent = await tx.get<AgentRow>(
      "SELECT id, slug FROM agent.agents WHERE id = ? AND tenant_id = ? FOR UPDATE",
      [agentId, tenantId],
    );
    if (!agent)
      throw new AgentStudioError(404, "not_found", "Agent not found.");

    const validation = await validateWorkflowYaml(tx, input.yaml_spec, {
      tenantId,
      requireToolVersion: true,
    });
    const { specJson, specSha256 } = assertValidResultOrThrow(
      validation,
      agent.slug,
    );

    const maxRow = await tx.get<{ next_ver: number }>(
      "SELECT COALESCE(MAX(version), 0) + 1 AS next_ver FROM agent.agent_versions WHERE agent_id = ? AND tenant_id = ?",
      [agentId, tenantId],
    );
    const nextVersion = Number(maxRow?.next_ver ?? 1);
    const aligned = alignDraftVersion(input.yaml_spec, specJson, nextVersion);
    // Keep spec_json.version synchronized with the DB version row if needed, or preserve validated version
    const row = await tx.get<AgentVersionRow>(
      `INSERT INTO agent.agent_versions (
         tenant_id, agent_id, version, status, yaml_spec, spec_json, spec_sha256, created_by
       ) VALUES (?, ?, ?, 'draft', ?, ?::jsonb, ?, ?)
       RETURNING id, tenant_id, agent_id, version, status, yaml_spec, spec_json, spec_sha256,
                 published_at, published_by, created_by, created_at`,
      [
        tenantId,
        agentId,
        nextVersion,
        aligned.yamlSpec,
        JSON.stringify(aligned.specJson),
        aligned.specSha256,
        userId,
      ],
    );
    await tx.run(
      "UPDATE agent.agents SET updated_at = now() WHERE id = ? AND tenant_id = ?",
      [agentId, tenantId],
    );
    return row!;
  });
}

export async function updateDraftVersion(
  tenantId: number,
  agentId: string,
  versionId: string,
  input: { yaml_spec: string },
): Promise<{ before: AgentVersionRow; after: AgentVersionRow }> {
  return withAgentTx(tenantId, async (tx) => {
    const agent = await tx.get<{ id: string; slug: string }>(
      "SELECT id, slug FROM agent.agents WHERE id = ? AND tenant_id = ? FOR UPDATE",
      [agentId, tenantId],
    );
    if (!agent)
      throw new AgentStudioError(404, "not_found", "Agent not found.");

    const before = await tx.get<AgentVersionRow>(
      `SELECT id, tenant_id, agent_id, version, status, yaml_spec, spec_json, spec_sha256,
              published_at, published_by, created_by, created_at
         FROM agent.agent_versions
        WHERE id = ? AND agent_id = ? AND tenant_id = ? FOR UPDATE`,
      [versionId, agentId, tenantId],
    );
    if (!before)
      throw new AgentStudioError(404, "not_found", "Agent version not found.");
    if (before.status !== "draft") {
      throw new AgentStudioError(
        409,
        "version_immutable",
        `Cannot edit agent version in '${before.status}' status.`,
      );
    }

    const validation = await validateWorkflowYaml(tx, input.yaml_spec, {
      tenantId,
      requireToolVersion: true,
    });
    const { specJson, specSha256 } = assertValidResultOrThrow(
      validation,
      agent.slug,
    );

    const aligned = alignDraftVersion(
      input.yaml_spec,
      specJson,
      before.version,
    );
    const after = await tx.get<AgentVersionRow>(
      `UPDATE agent.agent_versions
          SET yaml_spec = ?, spec_json = ?::jsonb, spec_sha256 = ?
        WHERE id = ? AND agent_id = ? AND tenant_id = ? AND status = 'draft'
       RETURNING id, tenant_id, agent_id, version, status, yaml_spec, spec_json, spec_sha256,
                 published_at, published_by, created_by, created_at`,
      [
        aligned.yamlSpec,
        JSON.stringify(aligned.specJson),
        aligned.specSha256,
        versionId,
        agentId,
        tenantId,
      ],
    );
    await tx.run(
      "UPDATE agent.agents SET updated_at = now() WHERE id = ? AND tenant_id = ?",
      [agentId, tenantId],
    );
    return { before, after: after! };
  });
}

export async function publishAgentVersion(
  tenantId: number,
  userId: number,
  agentId: string,
  versionId: string,
): Promise<AgentVersionRow> {
  return withAgentTx(tenantId, async (tx) => {
    const agent = await tx.get<{ id: string; slug: string; status: string }>(
      "SELECT id, slug, status FROM agent.agents WHERE id = ? AND tenant_id = ? FOR UPDATE",
      [agentId, tenantId],
    );
    if (!agent)
      throw new AgentStudioError(404, "not_found", "Agent not found.");
    if (agent.status !== "active") {
      throw new AgentStudioError(
        409,
        "agent_archived",
        "Cannot publish a version for an archived agent.",
      );
    }

    const row = await tx.get<AgentVersionRow>(
      `SELECT id, tenant_id, agent_id, version, status, yaml_spec, spec_json, spec_sha256,
              published_at, published_by, created_by, created_at
         FROM agent.agent_versions
        WHERE id = ? AND agent_id = ? AND tenant_id = ?`,
      [versionId, agentId, tenantId],
    );
    if (!row)
      throw new AgentStudioError(404, "not_found", "Agent version not found.");
    if (row.status !== "draft") {
      throw new AgentStudioError(
        409,
        "already_published",
        `Version is already '${row.status}'.`,
      );
    }

    // Re-validate strictly at publish time (tool registry availability & config schemas)
    const validation = await validateWorkflowYaml(tx, row.yaml_spec, {
      tenantId,
      requireToolVersion: true,
    });
    const { specJson } = assertValidResultOrThrow(validation, agent.slug);
    const blocking = (await authoringIssues(tx, tenantId, specJson)).filter(
      (i) => i.severity === "error",
    );
    if (blocking.length) {
      throw new AgentStudioError(
        409,
        blocking[0]!.code,
        blocking.map((i) => i.message).join(" "),
        { issues: blocking },
      );
    }
    const aligned = alignDraftVersion(row.yaml_spec, specJson, row.version);

    const published = await tx.get<AgentVersionRow>(
      `UPDATE agent.agent_versions
          SET status = 'published', published_at = now(), published_by = ?, yaml_spec=?,spec_json=?::jsonb,spec_sha256=?
        WHERE id = ? AND agent_id = ? AND tenant_id = ? AND status = 'draft'
       RETURNING id, tenant_id, agent_id, version, status, yaml_spec, spec_json, spec_sha256,
                 published_at, published_by, created_by, created_at`,
      [
        userId,
        aligned.yamlSpec,
        JSON.stringify(aligned.specJson),
        aligned.specSha256,
        versionId,
        agentId,
        tenantId,
      ],
    );
    await tx.run(
      "UPDATE agent.agents SET updated_at = now() WHERE id = ? AND tenant_id = ?",
      [agentId, tenantId],
    );
    return published!;
  });
}

export async function deleteAgentVersion(
  tenantId: number,
  agentId: string,
  versionId: string,
): Promise<{ mode: "deleted" | "deprecated"; version: AgentVersionRow }> {
  return withAgentTx(tenantId, async (tx) => {
    const agent = await tx.get<{ id: string }>(
      "SELECT id FROM agent.agents WHERE id = ? AND tenant_id = ? FOR UPDATE",
      [agentId, tenantId],
    );
    if (!agent)
      throw new AgentStudioError(404, "not_found", "Agent not found.");

    const row = await tx.get<AgentVersionRow>(
      `SELECT id, tenant_id, agent_id, version, status, yaml_spec, spec_json, spec_sha256,
              published_at, published_by, created_by, created_at
         FROM agent.agent_versions
        WHERE id = ? AND agent_id = ? AND tenant_id = ? FOR UPDATE`,
      [versionId, agentId, tenantId],
    );
    if (!row)
      throw new AgentStudioError(404, "not_found", "Agent version not found.");
    if (row.status === "deprecated")
      throw new AgentStudioError(
        409,
        "version_already_deleted",
        "This version has already been removed.",
      );

    const activeBinding = await tx.get<{ feature_key: string }>(
      `SELECT feature_key
         FROM agent.feature_agent_bindings
        WHERE agent_version_id = ? AND agent_id = ? AND tenant_id = ? AND is_active = true
        LIMIT 1`,
      [versionId, agentId, tenantId],
    );
    if (activeBinding) {
      throw new AgentStudioError(
        409,
        "version_is_mapped",
        `Version ${row.version} is currently mapped to '${activeBinding.feature_key}'. Remap or disable the feature binding in Integration before deleting it.`,
      );
    }

    const activeJob = await tx.get<{ id: string; status: string }>(
      `SELECT id, status
         FROM agent.execution_jobs
        WHERE agent_version_id = ? AND agent_id = ? AND tenant_id = ?
          AND status IN ('PENDING', 'QUEUED', 'RUNNING', 'WAITING_APPROVAL', 'RESUMING', 'COMPLETING')
        LIMIT 1`,
      [versionId, agentId, tenantId],
    );
    if (activeJob) {
      throw new AgentStudioError(
        409,
        "version_has_active_jobs",
        `Version ${row.version} has an active job (${activeJob.status}). Wait for it to finish or cancel it before deleting this version.`,
      );
    }

    if (row.status === "draft") {
      await tx.run(
        "DELETE FROM agent.agent_versions WHERE id = ? AND agent_id = ? AND tenant_id = ? AND status = 'draft'",
        [versionId, agentId, tenantId],
      );
      await tx.run(
        "UPDATE agent.agents SET updated_at = now() WHERE id = ? AND tenant_id = ?",
        [agentId, tenantId],
      );
      return { mode: "deleted", version: row };
    }

    const deprecated = await tx.get<AgentVersionRow>(
      `UPDATE agent.agent_versions
          SET status = 'deprecated'
        WHERE id = ? AND agent_id = ? AND tenant_id = ? AND status = 'published'
       RETURNING id, tenant_id, agent_id, version, status, yaml_spec, spec_json, spec_sha256,
                 published_at, published_by, created_by, created_at`,
      [versionId, agentId, tenantId],
    );
    await tx.run(
      "UPDATE agent.agents SET updated_at = now() WHERE id = ? AND tenant_id = ?",
      [agentId, tenantId],
    );
    return { mode: "deprecated", version: deprecated! };
  });
}
