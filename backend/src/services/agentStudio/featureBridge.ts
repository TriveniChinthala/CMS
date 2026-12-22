import { getActiveFeatureBinding } from "./bindings.js";
import { featureActivationGate, listFeatureIntegrations, isSupportedFeature } from "./featureRegistry.js";
import { AgentStudioError } from "./agents.js";

export async function piFeatureIntegration(tenantId: number) {
  const [feature] = await listFeatureIntegrations(tenantId, "pi_extraction");
  return feature!;
}

export function assertPiFeatureReady(feature: Awaited<ReturnType<typeof piFeatureIntegration>>) {
  if (!feature.binding)
    throw new AgentStudioError(409, "feature_binding_not_found",
      "The PI mapping was removed. Reopen Create from PDF to use the built-in extraction.");
  if (feature.reason === "mapped_version_unavailable")
    throw new AgentStudioError(409, "mapped_version_unavailable",
      "The mapped PI Agent or published version is unavailable. Select an active Agent and published version in Integration.");
  if (!feature.compatibility.compatible)
    throw new AgentStudioError(409, "incompatible_agent_version",
      "The mapped version is incompatible with PI extraction. Choose a compatible published version in Integration.",
      feature.compatibility);
  if (feature.reason === "joint_acceptance_required")
    throw new AgentStudioError(503, "pi_agent_runtime_inactive",
      "This CMS has a saved PI mapping, but mapped Agent execution is disabled in this environment. Ask the CMS operator to use an approved Agent runtime.");
  if (feature.reason === "runtime_not_configured")
    throw new AgentStudioError(503, "runtime_not_configured",
      "PI Agent execution requires configured request and response queues and a region. Ask the CMS operator to check AI Playground Operations.");
  if (!feature.active)
    throw new AgentStudioError(503, "pi_agent_runtime_inactive", "The CMS operator must enable the approved Agent runtime before this PI mapping can run.");
  if (feature.readiness_issues.length)
    throw new AgentStudioError(409, "pi_agent_dependencies_unavailable", feature.readiness_issues.join(" "));
}
// Read-only rollout preparation. Existing synchronous routes never call this helper.
// Active only in an activated runtime (local activation, refused in production)
// for a supported feature whose mapped published version is compatible.
export async function prepareFeatureAgentBridge(
  tenantId: number,
  featureKey: string,
) {
  const binding = await getActiveFeatureBinding(tenantId, featureKey);
  const gate = featureActivationGate(tenantId);
  if (!gate.open || !isSupportedFeature(featureKey))
    return {
      active: false as const,
      reason: gate.open ? "unsupported_feature" : gate.reason,
      feature_key: featureKey,
      binding,
    };
  const status = (await listFeatureIntegrations(tenantId)).find(
    (f) => f.feature_key === featureKey,
  );
  return {
    active: status?.active === true,
    reason: status?.reason ?? "no_active_binding",
    feature_key: featureKey,
    binding,
  };
}

/** Server-only preparation. It cannot submit a job or activate a business feature. */
export async function prepareAuthorizedFeatureAgentBridge(
  tdb: import("../../db/pg/tenantDb.js").TenantDb,
  tenantId: number,
  userId: number,
  featureKey: string,
  inputs: Record<string, unknown>,
  documentId?: number,
) {
  const { hasAgentPermission } = await import("./permissions.js");
  const { getDesignerContext } = await import("../designer.js");
  const { getUserRoleIds, isViewOnlyRole, canRead } =
    await import("../document.js");
  const { resolveEffectiveRoles } = await import("../delegation.js");
  if (tdb.tenantId !== tenantId)
    throw new AgentStudioError(
      403,
      "tenant_context_mismatch",
      "Trusted tenant contexts must match.",
    );
  if (
    !(await hasAgentPermission(tdb, userId, "agents.run")) ||
    (await getDesignerContext(tdb, userId)).isExternalDesigner ||
    (await isViewOnlyRole(tdb, await getUserRoleIds(tdb, userId)))
  )
    throw new AgentStudioError(
      403,
      "forbidden",
      "Agent execution permission is required.",
    );
  if (documentId !== undefined) {
    const doc = await tdb.get<import("../document.js").DocumentRow>(
      "SELECT * FROM documents WHERE id=?",
      [documentId],
    );
    if (
      !doc ||
      !(await canRead(
        tdb,
        (await resolveEffectiveRoles(tdb, userId)).effectiveRoleIds,
        doc,
        userId,
      ))
    )
      throw new AgentStudioError(
        403,
        "forbidden",
        "Source document access is required.",
      );
  }
  const bridge = await prepareFeatureAgentBridge(tenantId, featureKey);
  return {
    ...bridge,
    submission: bridge.binding
      ? {
          feature_key: featureKey,
          agent_version_id: bridge.binding.agent_version_id,
          inputs,
          ...(documentId === undefined ? {} : { document_id: documentId }),
        }
      : null,
    validation_required:
      "createAgentJob_rechecks_all_inputs_before_submission" as const,
  };
}

/**
 * Business-page submissions of a supported feature run only through an active,
 * compatible mapping in an activated runtime. Enforced server-side so a hidden
 * button is never the only gate.
 */
export async function assertFeatureRunActive(tenantId: number, featureKey: string) {
  if (!isSupportedFeature(featureKey)) return;
  if (featureKey === "pi_extraction") {
    assertPiFeatureReady(await piFeatureIntegration(tenantId));
    return;
  }
  const [status] = await listFeatureIntegrations(tenantId, featureKey);
  if (status?.active) {
    if (status.readiness_issues.length)
      throw new AgentStudioError(409, "feature_dependencies_unavailable", status.readiness_issues.join(" "));
    return;
  }
  throw new AgentStudioError(
    409,
    "feature_not_active",
    `The agent integration for '${featureKey}' is not active (${status?.reason ?? "no_active_binding"}).`,
  );
}
