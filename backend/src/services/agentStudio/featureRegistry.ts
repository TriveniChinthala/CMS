import { config } from "../../config/env.js";
import { withAgentTx } from "./agentDb.js";
import { agentRuntimeReadiness } from "./runtimeConfig.js";
import { featureResultContract, type FeatureResultMode } from "./workflowContracts.js";
import { AgentStudioError } from "./agents.js";
import { listToolCatalog, regularHarvestAllowed, toolAvailability } from "./catalog.js";
import { unresolvedProviderKeys } from "./providerKeys.js";
import { getTenantAnthropicSettings, isTenantAnthropicConfigured } from "../tenantAnthropic.js";

/**
 * The CMS features an agent can be mapped to from the AI Playground. Each entry
 * states the workflow inputs the feature's business page can supply and the step
 * whose output the CMS importer understands. Nothing else is selectable.
 */
export const SUPPORTED_FEATURES = {
  pi_extraction: {
    label: "PI Document Extraction",
    description:
      "Extract sections and tables from a PI document PDF for reviewer-confirmed import into PI Documents.",
    business_path: "/app/admin/reference/pi-documents",
    import_kind: "pi-sections",
    inputs: {
      file: "DocumentRef",
      taxonomy: "SectionTaxonomy",
      required_section_codes: "list[str]",
    } as Record<string, string>,
    output_step: "pi_section_extract",
  },
  harvest_claims: {
    label: "Harvest Claims",
    description:
      "Propose draft claims from a document's attachments with PI grounding, evidence, duplicate and safety checks.",
    business_path: "/app/documents",
    import_kind: "claims",
    inputs: { documents: "array", context: "object" } as Record<string, string>,
    output_step: "harvest_review_drafts",
  },
} as const;
export type SupportedFeatureKey = keyof typeof SUPPORTED_FEATURES;

export function isSupportedFeature(key: string): key is SupportedFeatureKey {
  return Object.hasOwn(SUPPORTED_FEATURES, key);
}

/** Structural compatibility of a published spec with a feature's business page. */
export function checkFeatureCompatibility(
  featureKey: SupportedFeatureKey,
  spec: Record<string, unknown>,
  tenantId?: number,
): { compatible: boolean; reasons: string[]; result_mode: FeatureResultMode | null } {
  const feature = SUPPORTED_FEATURES[featureKey];
  const reasons: string[] = [];
  const inputs =
    spec.inputs && typeof spec.inputs === "object" && !Array.isArray(spec.inputs)
      ? (spec.inputs as Record<string, unknown>)
      : {};
  const expected = Object.entries(feature.inputs);
  if (
    Object.keys(inputs).length !== expected.length ||
    expected.some(([k, t]) => inputs[k] !== t)
  )
    reasons.push(
      "Workflow inputs must be exactly: " +
        expected.map(([k, t]) => `${k}: ${t}`).join(", ") +
        ".",
    );
  const result = featureResultContract(featureKey, spec);
  reasons.push(...result.reasons);
  if (featureKey === "harvest_claims" && tenantId !== undefined && config.agentStudio.regular?.tenantId === tenantId)
    reasons.push(...regularHarvestWorkflowIssues(spec));
  return { compatible: reasons.length === 0, reasons, result_mode: reasons.length ? null : result.mode };
}

function regularHarvestWorkflowIssues(spec: Record<string, unknown>): string[] {
  const steps = Array.isArray(spec.steps) ? spec.steps : [];
  const expression = (field: unknown) => typeof field === "string" ? field.trim() : "";
  const output = (field: unknown) => /^\$\{([a-z][a-z0-9_]*)\.output\}$/.exec(expression(field))?.[1];
  const reference = (step: { id: string }, path: string) => "${" + step.id + ".output" + path + "}";
  const step = (id: string | undefined, name: string, version: string) => id && steps.find((item) =>
    item?.id === id && item.type === name && item.tool_version === version && (item.when === undefined || item.when === true));
  const review = step(output(spec.outputs), "harvest_review_drafts", "0.1.0");
  const ground = step(output(review?.input?.grounding), "harvest_ground_claims", "0.1.0");
  const read = step(output(ground?.input), "harvest_read_documents", "0.1.0");
  const evidence = step(output(review?.input?.evidence), "evidence_evaluator", "1.0.0");
  const duplicates = step(output(review?.input?.duplicates), "duplicate_check", "1.0.0");
  const approval = step(output(review?.input?.approval), "human_approval", "1.0.0");
  if (!ground || !read || !evidence || !duplicates || !approval || expression(read.input?.documents) !== "${inputs.documents}" ||
      expression(read.input?.scope) !== "${inputs.context}" || expression(evidence.input?.claims) !== reference(ground, ".evidence_claims") ||
      expression(evidence.input?.pi_sections) !== reference(ground, ".pi_sections") ||
      expression(evidence.input?.pi_document_id) !== reference(ground, ".scope.selected_pi.reference_id") ||
      expression(evidence.input?.brand_id) !== reference(ground, ".scope.brand_id") ||
      expression(duplicates.input?.claims) !== reference(ground, ".duplicate_claims") ||
      expression(duplicates.input?.brand_id) !== reference(ground, ".scope.brand_id") ||
      expression(duplicates.input?.molecule_id) !== reference(ground, ".scope.molecule_id") ||
      expression(approval.input?.review_items) !== reference(ground, ".evidence_claims"))
    return ["Connect the authorized material to Harvest Read and Ground. Use the grounded claims and their scope for Evidence Evaluation, Duplicate Checking and Human Approval before final review."];
  return [];
}

/**
 * Business entry points run a mapped agent only in an activated runtime: local
 * activation (refused in production) with a configured queue runtime. Outside it
 * the existing synchronous features stay in place, as before.
 */
export function featureActivationGate(tenantId?: number): { open: boolean; reason: string } {
  const c = config.agentStudio;
  if (!c.localActivation && !c.regular) return { open: false, reason: "joint_acceptance_required" };
  const readiness = runtimeConfiguration(tenantId);
  if (!readiness.configured) return { open: false, reason: "runtime_not_configured" };
  return { open: true, reason: "activated" };
}

/** Is the queue runtime configured, so a new job can be dispatched at all? */
export function runtimeConfiguration(tenantId?: number): { configured: boolean; reason: string } {
  const c = config.agentStudio;
  const readiness = agentRuntimeReadiness(c);
  if (readiness.ready && !c.isolatedAwsEndpoint && !c.regular) return { configured: false, reason: "regular_activation_required" };
  if (c.regular && tenantId !== undefined && c.regular.tenantId !== tenantId) return { configured: false, reason: "tenant_runtime_unavailable" };
  if (c.regular && Date.parse(c.regular.newJobsSince) > Date.now()) return { configured: false, reason: "activation_boundary_in_future" };
  return { configured: readiness.ready, reason: readiness.reason };
}

const runtimeReasonText: Record<string, string> = {
  regular_activation_required: "Approve and configure the regular Agent deployment before connecting its queues.",
  tenant_runtime_unavailable: "This deployment does not serve this tenant.",
  activation_boundary_in_future: "The approved Agent activation time has not arrived.",
  queue_urls_and_region_required:
    "The agent queue runtime is not configured on this CMS (request and response queues and region are missing).",
  invalid_queue_url: "The agent queue runtime configuration is invalid.",
  request_response_queues_must_differ: "The agent queue runtime configuration is invalid.",
  isolated_queues_must_match_loopback_endpoint: "The isolated queue configuration is invalid.",
};

/**
 * Runtime readiness for the AI Playground. Configuration and Worker activity are
 * reported separately: configured queues do not prove a Worker is running, so
 * Worker state comes only from evidence the Worker leaves (job heartbeats and
 * leases) and from dispatch backlog.
 */
export async function runtimeStatus(tenantId: number) {
  const conf = runtimeConfiguration(tenantId);
  const base = {
    configured: conf.configured,
    reason: conf.reason,
    message: conf.configured
      ? "The agent queue runtime is configured."
      : (runtimeReasonText[conf.reason] ?? "The agent queue runtime is not configured."),
    local_activation: config.agentStudio.localActivation,
    immutable_sources_configured: config.agentStudio.pinS3Versions,
  };
  if (!conf.configured)
    return { ...base, worker: { state: "not_configured" as const, last_activity_at: null, message: "No Worker can receive jobs until the runtime is configured." } };
  const since = config.agentStudio.regular?.newJobsSince ?? null;
  const evidence = await withAgentTx(tenantId, (tx) =>
    tx.get<{ last_heartbeat: string | null; expired: number; oldest_pending: string | null; oldest_queued: string | null }>(
      `SELECT (SELECT max(heartbeat_at) FROM agent.execution_jobs WHERE tenant_id = ? AND created_at>=COALESCE(?::timestamptz,'-infinity')) AS last_heartbeat,
              (SELECT count(*)::integer FROM agent.execution_jobs
                WHERE tenant_id = ? AND status IN ('RUNNING','RESUMING') AND lease_expires_at < now() AND created_at>=COALESCE(?::timestamptz,'-infinity')) AS expired,
              (SELECT min(e.created_at) FROM agent.outbox_events e JOIN agent.execution_jobs j ON (j.id,j.tenant_id)=(e.job_id,e.tenant_id)
                WHERE e.tenant_id = ? AND e.queue = 'agent-requests' AND e.published_at IS NULL AND j.created_at>=COALESCE(?::timestamptz,'-infinity')) AS oldest_pending,
              (SELECT min(created_at) FROM agent.execution_jobs
                WHERE tenant_id = ? AND status = 'QUEUED' AND started_at IS NULL AND created_at>=COALESCE(?::timestamptz,'-infinity')) AS oldest_queued`,
      [tenantId, since, tenantId, since, tenantId, since, tenantId, since],
    ),
  );
  const now = Date.now();
  const last = evidence?.last_heartbeat ? new Date(evidence.last_heartbeat) : null;
  const age = (stamp?: string | null) => stamp ? now - new Date(stamp).getTime() : 0;
  const pendingAge = Math.max(age(evidence?.oldest_pending), age(evidence?.oldest_queued));
  const worker =
    (evidence?.expired ?? 0) > 0 || pendingAge > 5 * 60_000
      ? { state: "delayed" as const, message: "Jobs are waiting longer than expected. The Worker may be temporarily unavailable; submitted jobs stay queued and resume when it returns." }
      : last && now - last.getTime() < 10 * 60_000
        ? { state: "active" as const, message: "The Worker reported activity in the last 10 minutes." }
        : last
          ? { state: "idle" as const, message: "No Worker activity in the last 10 minutes. A new job confirms availability when it starts." }
          : { state: "unknown" as const, message: "No Worker activity has been recorded for this tenant yet. A new job confirms availability when it starts." };
  return { ...base, worker: { ...worker, last_activity_at: last ? last.toISOString() : null } };
}

/** Refuse a new submission that could never be dispatched (no orphaned jobs). */
export function assertRuntimeConfigured(tenantId?: number): void {
  const conf = runtimeConfiguration(tenantId);
  if (!conf.configured)
    throw new AgentStudioError(
      503,
      "runtime_not_configured",
      (runtimeReasonText[conf.reason] ?? "The agent queue runtime is not configured.") +
        " The job was not submitted.",
      { reason: conf.reason },
    );
}

export async function listFeatureIntegrations(tenantId: number, only?: SupportedFeatureKey) {
  const gate = featureActivationGate(tenantId);
  const regularHarvestReady = regularHarvestAllowed(tenantId);
  const tenantProviderReady = !regularHarvestReady || isTenantAnthropicConfigured(await getTenantAnthropicSettings(tenantId));
  const { rows, blockers } = await withAgentTx(tenantId, async (tx) => {
    const rows = await tx.all<{
      feature_key: string;
      agent_id: string;
      agent_version_id: string;
      agent_name: string;
      agent_slug: string;
      agent_version: number;
      agent_status: string;
      version_status: string;
      spec_json: Record<string, unknown>;
      updated_at: string;
    }>(
      `SELECT b.feature_key, b.agent_id, b.agent_version_id, a.name AS agent_name,
              a.slug AS agent_slug, v.version AS agent_version, v.spec_json, b.updated_at,
              a.status AS agent_status, v.status AS version_status
         FROM agent.feature_agent_bindings b
         JOIN agent.agents a ON a.id = b.agent_id AND a.tenant_id = b.tenant_id
         JOIN agent.agent_versions v ON v.id = b.agent_version_id AND v.tenant_id = b.tenant_id
        WHERE b.tenant_id = ? AND b.is_active = true
          AND (b.feature_key = 'pi_extraction' OR (a.status = 'active' AND v.status = 'published'))
          ${only ? "AND b.feature_key = ?" : ""}`,
      only ? [tenantId, only] : [tenantId],
    );
    const blockers = new Map<string, string[]>();
    if (rows.length) {
      const catalog = await listToolCatalog(tx);
      for (const row of rows) {
        if (row.agent_status !== "active" || row.version_status !== "published") continue;
        const reasons: string[] = [];
        const steps = Array.isArray(row.spec_json.steps) ? row.spec_json.steps : [];
        const flatSteps: Array<Record<string, unknown>> = [];
        for (const step of steps) {
          if (step?.type === "for_each" && Array.isArray(step.steps)) {
            flatSteps.push(...(step.steps as Array<Record<string, unknown>>));
          } else if (step?.type !== "collect") {
            flatSteps.push(step);
          }
        }
        for (const step of flatSteps) {
          const tool = catalog.find((item) => item.name === step.type && item.version === step.tool_version);
          const avail = tool ? toolAvailability(tool, tenantId) : undefined;
          if (!tool || (!avail?.designer_available && !avail?.deprecated))
            reasons.push(`Required tool ${step.type}@${step.tool_version} is unavailable. Publish a version using supported tool pins.`);
          else if (config.agentStudio.regular && config.agentStudio.regular.toolPins[`${tool.name}@${tool.version}`] !== tool.metadata_sha256)
            reasons.push(`The deployed Worker has no verified fingerprint for ${step.type}@${step.tool_version}.`);
        }
        reasons.push(...(await unresolvedProviderKeys(tx, tenantId, row.spec_json, catalog)).map((issue) => issue.message));
        blockers.set(row.feature_key, [...new Set(reasons)]);
      }
    }
    return { rows, blockers };
  });
  return (only ? [only] : Object.keys(SUPPORTED_FEATURES) as SupportedFeatureKey[]).map((key) => {
    const f = SUPPORTED_FEATURES[key];
    const row = rows.find((r) => r.feature_key === key);
    const selectable = row?.agent_status === "active" && row.version_status === "published";
    const compatibility = row && selectable
      ? checkFeatureCompatibility(key, row.spec_json, tenantId)
      : { compatible: false, reasons: [row ? "The saved mapping needs an active Agent and a published version." : "No published agent is mapped."], result_mode: null };
    const rolloutBlocked = key === "harvest_claims" && !!config.agentStudio.regular && !regularHarvestAllowed(tenantId);
    const active = gate.open && !rolloutBlocked && !!row && compatibility.compatible;
    return {
      feature_key: key,
      label: f.label,
      description: f.description,
      business_path: f.business_path,
      import_kind: f.import_kind,
      required_inputs: f.inputs,
      binding: row
        ? {
            agent_id: row.agent_id,
            agent_version_id: row.agent_version_id,
            agent_name: row.agent_name,
            agent_slug: row.agent_slug,
            agent_version: row.agent_version,
            updated_at: row.updated_at,
          }
        : null,
      compatibility,
      readiness_issues: [
        ...(gate.open && row && !config.agentStudio.pinS3Versions
          ? ["Ask the CMS operator to enable immutable source pinning and configure versioned S3 storage."] : []),
        ...(row && key === "harvest_claims" && !tenantProviderReady
          ? ["Enable Anthropic for this tenant in CMS Integrations."] : []),
        ...(blockers.get(key) ?? []),
      ],
      active,
      reason: !row
        ? "no_active_binding"
        : !selectable
          ? "mapped_version_unavailable"
        : !compatibility.compatible
          ? "incompatible_agent"
          : rolloutBlocked ? "harvest_contract_approval_required" : gate.reason,
    };
  });
}

/** Published versions offered by Integration, using the same check as mapping. */
export async function listFeatureCandidates(tenantId: number) {
  const rows = await withAgentTx(tenantId, (tx) => tx.all<{
    agent_id: string;
    agent_version_id: string;
    agent_name: string;
    version: number;
    spec_json: Record<string, unknown>;
  }>(
    `SELECT a.id AS agent_id, v.id AS agent_version_id, a.name AS agent_name, v.version, v.spec_json
       FROM agent.agent_versions v JOIN agent.agents a
         ON a.id = v.agent_id AND a.tenant_id = v.tenant_id
      WHERE v.tenant_id = ? AND v.status = 'published' AND a.status = 'active'
      ORDER BY a.name, a.id, v.version DESC`,
    [tenantId],
  ));
  const keys = Object.keys(SUPPORTED_FEATURES) as SupportedFeatureKey[];
  return Object.fromEntries(keys.map((key) => [key, rows.flatMap(({ spec_json, ...row }) => {
    const result = checkFeatureCompatibility(key, spec_json, tenantId);
    return result.compatible ? [{ ...row, result_mode: result.result_mode }] : [];
  })]));
}

/**
 * LLM providers the shared Worker can actually serve. The Worker ships one
 * provider adapter (Anthropic); the deterministic test double exists only in an
 * activated local runtime. Credentials stay with the Worker operator: there is no
 * approved tenant secret store, so the CMS never stores, shows or tests keys.
 */
export function supportedLlmProviders() {
  const providers: Array<{
    provider: string;
    label: string;
    adapter: string;
    local_only: boolean;
    credentials: "worker_operator" | "cms_managed" | "none_required";
  }> = [
    {
      provider: "anthropic",
      label: "Anthropic",
      adapter: "CMS centralized completion",
      local_only: false,
      credentials: "cms_managed",
    },
  ];
  if (config.agentStudio.localActivation)
    providers.push({
      provider: "fixture",
      label: "Deterministic test double",
      adapter: "operator-injected deterministic double (isolated local runtime only)",
      local_only: true,
      credentials: "none_required",
    });
  return {
    providers,
    secret_store: {
      approved: false,
      reason:
        "No approved tenant secret store exists. Adding, testing, rotating and disabling provider connections stay disabled; the Worker operator holds provider credentials.",
    },
  };
}
