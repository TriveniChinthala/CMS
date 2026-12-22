import { withAgentTx } from "./agentDb.js";
import { AgentStudioError } from "./agents.js";
import {
  checkFeatureCompatibility,
  isSupportedFeature,
} from "./featureRegistry.js";

export interface FeatureBindingRow {
  id: string;
  tenant_id: number;
  feature_key: string;
  agent_id: string;
  agent_version_id: string;
  is_active: boolean;
  created_by: number;
  created_at: string;
  updated_at: string;
  agent_slug?: string;
  agent_name?: string;
  agent_version?: number;
}

export async function listFeatureBindings(
  tenantId: number,
  opts: { activeOnly?: boolean } = {},
): Promise<FeatureBindingRow[]> {
  return withAgentTx(tenantId, async (tx) => {
    const activeClause = opts.activeOnly ? "AND b.is_active = true" : "";
    return tx.all<FeatureBindingRow>(
      `SELECT b.id, b.tenant_id, b.feature_key, b.agent_id, b.agent_version_id,
              b.is_active, b.created_by, b.created_at, b.updated_at,
              a.slug AS agent_slug, a.name AS agent_name, v.version AS agent_version
         FROM agent.feature_agent_bindings b
         JOIN agent.agents a ON a.id = b.agent_id AND a.tenant_id = b.tenant_id
         JOIN agent.agent_versions v ON v.id = b.agent_version_id AND v.tenant_id = b.tenant_id
        WHERE b.tenant_id = ? ${activeClause}
        ORDER BY b.feature_key ASC, b.is_active DESC, b.created_at DESC`,
      [tenantId],
    );
  });
}

export async function getActiveFeatureBinding(
  tenantId: number,
  featureKey: string,
): Promise<FeatureBindingRow | undefined> {
  return withAgentTx(tenantId, async (tx) =>
    tx.get<FeatureBindingRow>(
      `SELECT b.id, b.tenant_id, b.feature_key, b.agent_id, b.agent_version_id,
              b.is_active, b.created_by, b.created_at, b.updated_at,
              a.slug AS agent_slug, a.name AS agent_name, v.version AS agent_version
         FROM agent.feature_agent_bindings b
         JOIN agent.agents a ON a.id = b.agent_id AND a.tenant_id = b.tenant_id
         JOIN agent.agent_versions v ON v.id = b.agent_version_id AND v.tenant_id = b.tenant_id
        WHERE b.tenant_id = ? AND b.feature_key = ? AND b.is_active = true
          AND a.status = 'active' AND v.status = 'published'`,
      [tenantId, featureKey],
    ),
  );
}

export async function setFeatureBinding(
  tenantId: number,
  userId: number,
  featureKey: string,
  input: { agent_id: string; agent_version_id: string },
): Promise<{ replaced_binding_id: string | null; binding: FeatureBindingRow }> {
  return withAgentTx(tenantId, async (tx) => {
    await tx.get("SELECT pg_advisory_xact_lock(?,hashtext(?))", [
      tenantId,
      "agent-binding:" + featureKey,
    ]);
    const version = await tx.get<{
      id: string;
      agent_id: string;
      status: string;
      spec_json: Record<string, unknown>;
    }>(
      `SELECT v.id, v.agent_id, v.status, v.spec_json
         FROM agent.agent_versions v
         JOIN agent.agents a ON a.id = v.agent_id AND a.tenant_id = v.tenant_id
        WHERE v.id = ? AND v.agent_id = ? AND v.tenant_id = ? AND a.status = 'active'`,
      [input.agent_version_id, input.agent_id, tenantId],
    );
    if (!version) {
      throw new AgentStudioError(
        404,
        "not_found",
        "Active agent or agent version not found.",
      );
    }
    if (version.status !== "published") {
      throw new AgentStudioError(
        409,
        "version_not_published",
        "Only a published agent version can be bound to a CMS feature.",
      );
    }
    // AI Playground Integration: a supported business feature accepts only a
    // version whose inputs and output step its business page understands.
    if (isSupportedFeature(featureKey)) {
      const compat = checkFeatureCompatibility(featureKey, version.spec_json, tenantId);
      if (!compat.compatible)
        throw new AgentStudioError(
          409,
          "incompatible_agent_version",
          "This agent version is not compatible with the feature: " +
            compat.reasons.join(" "),
        );
    }

    const prev = await tx.get<{ id: string }>(
      `UPDATE agent.feature_agent_bindings
          SET is_active = false, updated_at = now()
        WHERE tenant_id = ? AND feature_key = ? AND is_active = true
       RETURNING id`,
      [tenantId, featureKey],
    );

    const inserted = await tx.get<FeatureBindingRow>(
      `INSERT INTO agent.feature_agent_bindings (
         tenant_id, feature_key, agent_id, agent_version_id, is_active, created_by
       ) VALUES (?, ?, ?, ?, true, ?)
       RETURNING id, tenant_id, feature_key, agent_id, agent_version_id, is_active, created_by, created_at, updated_at`,
      [tenantId, featureKey, input.agent_id, input.agent_version_id, userId],
    );

    return {
      replaced_binding_id: prev?.id ?? null,
      binding: inserted!,
    };
  });
}

export async function deactivateFeatureBinding(
  tenantId: number,
  featureKey: string,
): Promise<FeatureBindingRow | null> {
  return withAgentTx(tenantId, async (tx) => {
    const row = await tx.get<FeatureBindingRow>(
      `UPDATE agent.feature_agent_bindings
          SET is_active = false, updated_at = now()
        WHERE tenant_id = ? AND feature_key = ? AND is_active = true
       RETURNING id, tenant_id, feature_key, agent_id, agent_version_id, is_active, created_by, created_at, updated_at`,
      [tenantId, featureKey],
    );
    return row ?? null;
  });
}
