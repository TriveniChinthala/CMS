import { agentOperationalStatus } from "../services/agentStudio/observability.js";
import { generateWorkflowDraft } from "../services/agentStudio/nlGenerator.js";
import { effectiveTenantAnthropicModel } from "../services/aiClient.js";
import { getTenantAnthropicSettings, isTenantAnthropicConfigured } from "../services/tenantAnthropic.js";
import { Router, type IRouter, type Request, type Response } from "express";
import { z } from "zod";
import { db as rawDb } from "../db/pg/index.js";
import { requireUser } from "../middleware/auth.js";
import { writeAudit } from "../services/audit.js";
import { getDesignerContext } from "../services/designer.js";
import { getUserRoleIds, isViewOnlyRole } from "../services/document.js";
import {
  listToolCatalogWithAvailability,
  getObservedToolPins,
  observedToolAvailability,
  getToolCatalogEntry,
} from "../services/agentStudio/catalog.js";
import { listWorkflowTemplates } from "../services/agentStudio/templates.js";
import { withAgentTx } from "../services/agentStudio/agentDb.js";
import {
  AgentStudioError,
  authoringIssues,
  createAgent,
  createDraftVersion,
  deleteAgentVersion,
  getAgentWithVersions,
  listAgents,
  listAgentVersions,
  publishAgentVersion,
  updateAgent,
  updateDraftVersion,
  validateWorkflowYaml,
} from "../services/agentStudio/agents.js";
import {
  deactivateFeatureBinding,
  listFeatureBindings,
  setFeatureBinding,
} from "../services/agentStudio/bindings.js";
import { expireDueApprovals } from "../services/agentStudio/approvals.js";
import {
  checkFeatureCompatibility,
  SUPPORTED_FEATURES,
  listFeatureCandidates,
  isSupportedFeature,
  listFeatureIntegrations,
  runtimeStatus,
  supportedLlmProviders,
} from "../services/agentStudio/featureRegistry.js";
import { getAgentUsageSummary } from "../services/agentStudio/usage.js";
import {
  createModelAlias,
  createPrompt,
  listModelAliases,
  listPrompts,
} from "../services/agentStudio/modelsAndPrompts.js";
import {
  hasAgentPermission,
  PERM_AGENTS_MANAGE,
  PERM_AGENTS_RUN,
} from "../services/agentStudio/permissions.js";

const router: IRouter = Router();
router.use(requireUser);

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG_RE = /^[a-z][a-z0-9-]{0,127}$/;
const FEATURE_KEY_RE = /^[a-z][a-z0-9_]{0,127}$/;

async function requireReadAccess(
  req: Request,
  res: Response,
): Promise<boolean> {
  const userId = req.session.userId!;
  const designerCtx = await getDesignerContext(req.tenantDb!, userId);
  if (designerCtx.isExternalDesigner) {
    res.status(403).json({ error: "forbidden" });
    return false;
  }
  const roleIds = await getUserRoleIds(req.tenantDb!, userId);
  if (await isViewOnlyRole(req.tenantDb!, roleIds)) {
    res.status(403).json({ error: "view_only_role" });
    return false;
  }
  if (
    !(await hasAgentPermission(
      req.tenantDb!,
      userId,
      PERM_AGENTS_MANAGE,
      PERM_AGENTS_RUN,
    ))
  ) {
    res
      .status(403)
      .json({
        error: "forbidden",
        detail: "Missing agents.manage or agents.run permission.",
      });
    return false;
  }
  return true;
}

async function requireManageAccess(
  req: Request,
  res: Response,
): Promise<boolean> {
  const userId = req.session.userId!;
  const designerCtx = await getDesignerContext(req.tenantDb!, userId);
  if (designerCtx.isExternalDesigner) {
    res.status(403).json({ error: "forbidden" });
    return false;
  }
  if (
    await isViewOnlyRole(
      req.tenantDb!,
      await getUserRoleIds(req.tenantDb!, userId),
    )
  ) {
    res.status(403).json({ error: "view_only_role" });
    return false;
  }
  if (!(await hasAgentPermission(req.tenantDb!, userId, PERM_AGENTS_MANAGE))) {
    res
      .status(403)
      .json({
        error: "forbidden",
        detail: "Missing agents.manage permission.",
      });
    return false;
  }
  return true;
}

function handleStudioError(res: Response, err: unknown): boolean {
  if (err instanceof AgentStudioError) {
    res.status(err.status).json({
      error: err.code,
      detail: err.message,
      ...(err.details ? { details: err.details } : {}),
    });
    return true;
  }
  return false;
}

function auditBase(req: Request) {
  return {
    actorId: req.session.userId ?? null,
    actorType: "user" as const,
    tenantId: req.tenantId ?? null,
    module: "agent_studio",
    source: "ui" as const,
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  };
}

// ---------------------------------------------------------------------------
// Tool Catalog
// ---------------------------------------------------------------------------

router.get("/tools", async (req: Request, res: Response) => {
  if (!(await requireReadAccess(req, res))) return;
  // Availability and restriction reasons are decided here, from the registry and
  // this environment's activation state; the frontend keeps no list of its own.
  const tools = await listToolCatalogWithAvailability(rawDb, req.tenantId!);
  res.json({ tools });
});

router.get("/tools/:name/:version", async (req: Request, res: Response) => {
  if (!(await requireReadAccess(req, res))) return;
  const tool = await getToolCatalogEntry(
    rawDb,
    String(req.params.name),
    String(req.params.version),
  );
  if (!tool) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  res.json({ tool: { ...tool, ...observedToolAvailability(tool, await getObservedToolPins(req.tenantId!), req.tenantId!) } });
});

router.get("/templates", async (req: Request, res: Response) => {
  if (!(await requireReadAccess(req, res))) return;
  res.json({ templates: await listWorkflowTemplates(rawDb, req.tenantId!) });
});

// ---------------------------------------------------------------------------
// Workflow Validation
// ---------------------------------------------------------------------------

const validateSchema = z.object({
  yaml_spec: z.string().min(1),
  require_tool_version: z.boolean().optional(),
});

router.post("/validate", async (req: Request, res: Response) => {
  if (!(await requireManageAccess(req, res))) return;
  const parsed = validateSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res
      .status(400)
      .json({ error: "invalid_request", detail: parsed.error.flatten() });
    return;
  }
  const result = await validateWorkflowYaml(rawDb, parsed.data.yaml_spec, {
    tenantId: req.tenantId!,
    requireToolVersion: parsed.data.require_tool_version ?? true,
  });
  // Tenant readiness: unresolved model aliases and prompts block publishing
  // (not saving); feature compatibility is advisory until mapping.
  const tenantIssues =
    result.structural_errors.length === 0 && result.spec_json
      ? await withAgentTx(req.tenantId!, (tx) =>
          authoringIssues(tx, req.tenantId!, result.spec_json!),
        )
      : [];
  const trigger = result.spec_json?.trigger as { feature?: unknown } | undefined;
  const feature = String(trigger?.feature ?? "");
  res.json({
    ...result,
    issues: [...(result.issues ?? []), ...tenantIssues],
    publish_blocking: tenantIssues.some((i) => i.severity === "error"),
    feature_compatibility: result.valid && result.spec_json && isSupportedFeature(feature)
      ? checkFeatureCompatibility(feature, result.spec_json, req.tenantId!)
      : null,
  });
});

// ---------------------------------------------------------------------------
// Agents CRUD & Versions
// ---------------------------------------------------------------------------

router.get("/agents", async (req: Request, res: Response) => {
  if (!(await requireReadAccess(req, res))) return;
  const statusRaw =
    typeof req.query.status === "string" ? req.query.status : undefined;
  const status =
    statusRaw === "active" || statusRaw === "archived" ? statusRaw : undefined;
  const limit = req.query.limit ? Number(req.query.limit) : undefined;
  const offset = req.query.offset ? Number(req.query.offset) : undefined;
  const search =
    typeof req.query.search === "string" ? req.query.search : undefined;
  const agents = await listAgents(req.tenantId!, {
    status,
    limit,
    offset,
    search,
  });
  res.json({ agents });
});

const createAgentSchema = z.object({
  slug: z
    .string()
    .regex(SLUG_RE, "slug must be kebab-case starting with a letter").optional(),
  name: z.string().trim().min(1).max(200),
  description: z.string().max(2000).nullable().optional(),
});

router.post("/agents", async (req: Request, res: Response) => {
  if (!(await requireManageAccess(req, res))) return;
  const parsed = createAgentSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res
      .status(400)
      .json({ error: "invalid_request", detail: parsed.error.flatten() });
    return;
  }
  try {
    const agent = await createAgent(
      req.tenantId!,
      req.session.userId!,
      parsed.data,
    );
    void writeAudit(rawDb, {
      ...auditBase(req),
      action: "agent.created",
      entityType: "agent",
      entityId: agent.id,
      entityLabel: agent.slug,
      after: agent,
    }).catch(() => undefined);
    res.status(201).json({ agent });
  } catch (err) {
    if (handleStudioError(res, err)) return;
    throw err;
  }
});

router.get("/agents/:id", async (req: Request, res: Response) => {
  if (!(await requireReadAccess(req, res))) return;
  const id = String(req.params.id);
  if (!UUID_RE.test(id)) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  const found = await getAgentWithVersions(req.tenantId!, id);
  if (!found) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  res.json(found);
});

const updateAgentSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(2000).nullable().optional(),
  status: z.enum(["active", "archived"]).optional(),
});

router.patch("/agents/:id", async (req: Request, res: Response) => {
  if (!(await requireManageAccess(req, res))) return;
  const id = String(req.params.id);
  if (!UUID_RE.test(id)) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  const parsed = updateAgentSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res
      .status(400)
      .json({ error: "invalid_request", detail: parsed.error.flatten() });
    return;
  }
  try {
    const { before, after } = await updateAgent(req.tenantId!, id, parsed.data);
    void writeAudit(rawDb, {
      ...auditBase(req),
      action: "agent.updated",
      entityType: "agent",
      entityId: after.id,
      entityLabel: after.slug,
      before,
      after,
    }).catch(() => undefined);
    res.json({ agent: after });
  } catch (err) {
    if (handleStudioError(res, err)) return;
    throw err;
  }
});

router.get("/agents/:id/versions", async (req: Request, res: Response) => {
  if (!(await requireReadAccess(req, res))) return;
  const id = String(req.params.id);
  if (!UUID_RE.test(id)) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  try {
    const versions = await listAgentVersions(req.tenantId!, id);
    res.json({ versions });
  } catch (err) {
    if (handleStudioError(res, err)) return;
    throw err;
  }
});

const versionBodySchema = z.object({
  yaml_spec: z.string().min(1),
});

router.post("/agents/:id/versions", async (req: Request, res: Response) => {
  if (!(await requireManageAccess(req, res))) return;
  const id = String(req.params.id);
  if (!UUID_RE.test(id)) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  const parsed = versionBodySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res
      .status(400)
      .json({ error: "invalid_request", detail: parsed.error.flatten() });
    return;
  }
  try {
    const version = await createDraftVersion(
      req.tenantId!,
      req.session.userId!,
      id,
      parsed.data,
    );
    void writeAudit(rawDb, {
      ...auditBase(req),
      action: "agent_version.created",
      entityType: "agent_version",
      entityId: version.id,
      entityLabel: `v${version.version}`,
      after: {
        agent_id: id,
        version: version.version,
        spec_sha256: version.spec_sha256,
      },
    }).catch(() => undefined);
    res.status(201).json({ version });
  } catch (err) {
    if (handleStudioError(res, err)) return;
    throw err;
  }
});

router.put(
  "/agents/:id/versions/:versionId",
  async (req: Request, res: Response) => {
    if (!(await requireManageAccess(req, res))) return;
    const id = String(req.params.id);
    const versionId = String(req.params.versionId);
    if (!UUID_RE.test(id) || !UUID_RE.test(versionId)) {
      res.status(400).json({ error: "invalid_id" });
      return;
    }
    const parsed = versionBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res
        .status(400)
        .json({ error: "invalid_request", detail: parsed.error.flatten() });
      return;
    }
    try {
      const { before, after } = await updateDraftVersion(
        req.tenantId!,
        id,
        versionId,
        parsed.data,
      );
      void writeAudit(rawDb, {
        ...auditBase(req),
        action: "agent_version.updated",
        entityType: "agent_version",
        entityId: after.id,
        entityLabel: `v${after.version}`,
        before: { spec_sha256: before.spec_sha256 },
        after: { spec_sha256: after.spec_sha256 },
      }).catch(() => undefined);
      res.json({ version: after });
    } catch (err) {
      if (handleStudioError(res, err)) return;
      throw err;
    }
  },
);

router.post(
  "/agents/:id/versions/:versionId/publish",
  async (req: Request, res: Response) => {
    if (!(await requireManageAccess(req, res))) return;
    const id = String(req.params.id);
    const versionId = String(req.params.versionId);
    if (!UUID_RE.test(id) || !UUID_RE.test(versionId)) {
      res.status(400).json({ error: "invalid_id" });
      return;
    }
    try {
      const version = await publishAgentVersion(
        req.tenantId!,
        req.session.userId!,
        id,
        versionId,
      );
      void writeAudit(rawDb, {
        ...auditBase(req),
        action: "agent_version.published",
        entityType: "agent_version",
        entityId: version.id,
        entityLabel: `v${version.version}`,
        after: {
          agent_id: id,
          version: version.version,
          spec_sha256: version.spec_sha256,
          published_at: version.published_at,
        },
      }).catch(() => undefined);
      res.json({ version });
    } catch (err) {
      if (handleStudioError(res, err)) return;
      throw err;
    }
  },
);

router.delete(
  "/agents/:id/versions/:versionId",
  async (req: Request, res: Response) => {
    if (!(await requireManageAccess(req, res))) return;
    const id = String(req.params.id);
    const versionId = String(req.params.versionId);
    if (!UUID_RE.test(id) || !UUID_RE.test(versionId)) {
      res.status(400).json({ error: "invalid_id" });
      return;
    }
    try {
      const { mode, version } = await deleteAgentVersion(
        req.tenantId!,
        id,
        versionId,
      );
      void writeAudit(rawDb, {
        ...auditBase(req),
        action:
          mode === "deleted"
            ? "agent_version.deleted"
            : "agent_version.deprecated",
        entityType: "agent_version",
        entityId: version.id,
        entityLabel: `v${version.version}`,
        before: {
          agent_id: id,
          version: version.version,
          status: mode === "deleted" ? "draft" : "published",
          spec_sha256: version.spec_sha256,
        },
        after: mode === "deleted" ? null : { status: "deprecated" },
      }).catch(() => undefined);
      res.json({ deleted: true, mode, version_id: version.id, version: version.version });
    } catch (err) {
      if (handleStudioError(res, err)) return;
      throw err;
    }
  },
);

// ---------------------------------------------------------------------------
// Feature Bindings
// ---------------------------------------------------------------------------

router.get("/bindings", async (req: Request, res: Response) => {
  if (!(await requireReadAccess(req, res))) return;
  const activeOnly =
    req.query.active_only === "true" || req.query.active_only === "1";
  const bindings = await listFeatureBindings(req.tenantId!, { activeOnly });
  res.json({ bindings });
});

const bindingSchema = z.object({
  agent_id: z.string().regex(UUID_RE, "agent_id must be a UUID"),
  agent_version_id: z
    .string()
    .regex(UUID_RE, "agent_version_id must be a UUID"),
});

router.put("/bindings/:featureKey", async (req: Request, res: Response) => {
  if (!(await requireManageAccess(req, res))) return;
  const featureKey = String(req.params.featureKey);
  if (!FEATURE_KEY_RE.test(featureKey)) {
    res.status(400).json({ error: "invalid_feature_key" });
    return;
  }
  const parsed = bindingSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res
      .status(400)
      .json({ error: "invalid_request", detail: parsed.error.flatten() });
    return;
  }
  try {
    const result = await setFeatureBinding(
      req.tenantId!,
      req.session.userId!,
      featureKey,
      parsed.data,
    );
    void writeAudit(rawDb, {
      ...auditBase(req),
      action: "agent_binding.updated",
      entityType: "feature_agent_binding",
      entityId: result.binding.id,
      entityLabel: featureKey,
      after: {
        feature_key: featureKey,
        agent_id: result.binding.agent_id,
        agent_version_id: result.binding.agent_version_id,
        replaced_binding_id: result.replaced_binding_id,
      },
    }).catch(() => undefined);
    res.json(result);
  } catch (err) {
    if (handleStudioError(res, err)) return;
    throw err;
  }
});

router.delete("/bindings/:featureKey", async (req: Request, res: Response) => {
  if (!(await requireManageAccess(req, res))) return;
  const featureKey = String(req.params.featureKey);
  if (!FEATURE_KEY_RE.test(featureKey)) {
    res.status(400).json({ error: "invalid_feature_key" });
    return;
  }
  const removed = await deactivateFeatureBinding(req.tenantId!, featureKey);
  if (!removed) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  void writeAudit(rawDb, {
    ...auditBase(req),
    action: "agent_binding.deactivated",
    entityType: "feature_agent_binding",
    entityId: removed.id,
    entityLabel: featureKey,
    before: removed,
  }).catch(() => undefined);
  res.json({ ok: true, binding: removed });
});

// ---------------------------------------------------------------------------
// Model Aliases & Prompts
// ---------------------------------------------------------------------------

router.get("/models", async (req: Request, res: Response) => {
  if (!(await requireReadAccess(req, res))) return;
  const [models, cms_default_model] = await Promise.all([
    listModelAliases(req.tenantId!),
    configuredCmsDefaultModel(req.tenantId!),
  ]);
  res.json({ models, cms_default_model });
});

async function configuredCmsDefaultModel(tenantId: number) {
  const row = await getTenantAnthropicSettings(tenantId);
  return row && isTenantAnthropicConfigured(row) ? effectiveTenantAnthropicModel(row.model) : null;
}

const aliasFields = {
  alias: z.string().trim().min(1).max(120),
  max_tokens_limit: z.number().int().positive().nullable().optional(),
};
const createModelSchema = z.union([
  z.object({ ...aliasFields, use_cms_default: z.literal(true) }).strict(),
  z.object({
    ...aliasFields,
    use_cms_default: z.literal(false).optional(),
    provider: z.string().trim().min(1).max(60).optional(),
    model_id: z.string().trim().min(1).max(160),
  }),
]);

router.post("/models", async (req: Request, res: Response) => {
  if (!(await requireManageAccess(req, res))) return;
  const parsed = createModelSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res
      .status(400)
      .json({ error: "invalid_request", detail: parsed.error.flatten() });
    return;
  }
  const data = parsed.data;
  const useCmsDefault = data.use_cms_default === true;
  const modelId = useCmsDefault ? await configuredCmsDefaultModel(req.tenantId!) : data.model_id;
  if (!modelId) {
    res.status(409).json({ error: "cms_default_unavailable", detail: "Ask a platform administrator to configure and enable Anthropic for this tenant." });
    return;
  }
  const provider = (useCmsDefault ? null : data.provider) ?? "anthropic";
  if (!supportedLlmProviders().providers.some((p) => p.provider === provider)) {
    res.status(400).json({
      error: "unsupported_provider",
      message: "This provider is not supported by the shared Worker.",
    });
    return;
  }
  const model = await createModelAlias(req.tenantId!, {
    alias: data.alias,
    max_tokens_limit: data.max_tokens_limit,
    provider,
    model_id: modelId,
  });
  void writeAudit(rawDb, {
    ...auditBase(req),
    action: "agent_model_alias.created",
    entityType: "model_alias",
    entityId: model.id,
    entityLabel: `${model.alias}@v${model.version}`,
    after: model,
  }).catch(() => undefined);
  res.status(201).json({ model });
});

// AI Playground LLM Providers: what the backend can serve, without credentials.
router.get("/providers", async (req: Request, res: Response) => {
  if (!(await requireManageAccess(req, res))) return;
  res.json(supportedLlmProviders());
});

router.get("/prompts", async (req: Request, res: Response) => {
  if (!(await requireReadAccess(req, res))) return;
  const prompts = await listPrompts(req.tenantId!);
  res.json({ prompts });
});

const createPromptSchema = z.object({
  prompt_key: z.string().trim().min(1).max(120),
  system_prompt: z.string().min(1).max(100_000),
  variables_schema: z.record(z.unknown()).nullable().optional(),
});

router.post("/prompts", async (req: Request, res: Response) => {
  if (!(await requireManageAccess(req, res))) return;
  const parsed = createPromptSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res
      .status(400)
      .json({ error: "invalid_request", detail: parsed.error.flatten() });
    return;
  }
  const prompt = await createPrompt(
    req.tenantId!,
    req.session.userId!,
    parsed.data,
  );
  void writeAudit(rawDb, {
    ...auditBase(req),
    action: "agent_prompt.created",
    entityType: "agent_prompt",
    entityId: prompt.id,
    entityLabel: `${prompt.prompt_key}@v${prompt.version}`,
    after: {
      prompt_key: prompt.prompt_key,
      version: prompt.version,
      prompt_sha256: prompt.prompt_sha256,
    },
  }).catch(() => undefined);
  res.status(201).json({ prompt });
});

router.get("/operations", async (req, res) => {
  if (!(await requireManageAccess(req, res))) return;
  // D06 expiry sweep: settle overdue approvals before reporting.
  await expireDueApprovals(req.tenantId!, 200);
  res.json(await agentOperationalStatus(req.tenantId!));
});
// AI Playground Integration: the two supported features, their mapping,
// compatibility and activation state. Business pages read it to decide whether
// the mapped agent path is offered.
router.get("/features/contracts", async (req, res) => {
  if (!(await requireReadAccess(req, res))) return;
  res.json({ features: Object.entries(SUPPORTED_FEATURES).map(([feature_key, feature]) => ({
    feature_key,
    label: feature.label,
    required_inputs: feature.inputs,
  })) });
});
router.get("/features", async (req, res) => {
  if (!(await requireReadAccess(req, res))) return;
  res.json({
    features: await listFeatureIntegrations(req.tenantId!),
    runtime: await runtimeStatus(req.tenantId!),
  });
});
// Runtime readiness for the Testing tab: configuration and Worker evidence, separately.
router.get("/runtime", async (req, res) => {
  if (!(await requireReadAccess(req, res))) return;
  res.json(await runtimeStatus(req.tenantId!));
});
router.get("/feature-candidates", async (req, res) => {
  if (!(await requireManageAccess(req, res))) return;
  res.json({ candidates: await listFeatureCandidates(req.tenantId!) });
});
// Compatibility of a published version with a feature, before it is mapped.
router.get("/features/:featureKey/compatibility", async (req, res) => {
  if (!(await requireReadAccess(req, res))) return;
  const featureKey = String(req.params.featureKey);
  const versionId = String(req.query.agent_version_id ?? "");
  if (!isSupportedFeature(featureKey) || !UUID_RE.test(versionId)) {
    res.status(400).json({ error: "invalid_request" });
    return;
  }
  const row = await withAgentTx(req.tenantId!, (tx) =>
    tx.get<{ spec_json: Record<string, unknown>; status: string }>(
      "SELECT spec_json, status FROM agent.agent_versions WHERE id = ? AND tenant_id = ?",
      [versionId, req.tenantId!],
    ),
  );
  if (!row) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  const compatibility = checkFeatureCompatibility(featureKey, row.spec_json, req.tenantId!);
  if (row.status !== "published")
    compatibility.reasons.unshift("Only published versions can be mapped.");
  res.json({
    compatible: compatibility.reasons.length === 0,
    reasons: compatibility.reasons,
    result_mode: compatibility.reasons.length === 0 ? compatibility.result_mode : null,
  });
});
const usageQuery = z
  .object({
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    trigger: z.enum(["all", "business", "test"]).default("all"),
  })
  .strict();
router.get("/usage", async (req, res) => {
  if (!(await requireManageAccess(req, res))) return;
  const p = usageQuery.safeParse(req.query);
  if (!p.success) {
    res.status(400).json({ error: "invalid_query" });
    return;
  }
  const to = p.data.to ? new Date(p.data.to) : new Date();
  const from = p.data.from
    ? new Date(p.data.from)
    : new Date(to.getTime() - 30 * 86_400_000);
  if (!(from < to) || to.getTime() - from.getTime() > 366 * 86_400_000) {
    res.status(400).json({ error: "invalid_range" });
    return;
  }
  res.json(
    await getAgentUsageSummary(req.tenantId!, req.tenantDb!, {
      from,
      to,
      trigger: p.data.trigger,
    }),
  );
});
router.post("/generate-draft", async (req, res) => {
  if (!(await requireManageAccess(req, res))) return;
  const p = z
    .object({
      prompt: z.string().trim().min(1).max(12000),
      feature_key: z.string().regex(FEATURE_KEY_RE).optional(),
      input_hints: z.record(z.unknown()).optional(),
    })
    .strict()
    .safeParse(req.body);
  if (!p.success) {
    res.status(400).json({ error: "invalid_request" });
    return;
  }
  try {
    res.json(
      await generateWorkflowDraft(p.data, undefined, {
        tenantId: req.tenantId!,
        userId: req.session.userId ?? null,
      }),
    );
  } catch (e) {
    if (handleStudioError(res, e)) return;
    throw e;
  }
});
export default router;
