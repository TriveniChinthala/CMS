import { getAgentJobUsage } from "../services/agentStudio/usage.js";
import { Router, type IRouter, type Request, type Response } from "express";
import { expireDueApprovals } from "../services/agentStudio/approvals.js";
import {
  hasAgentPermission,
  PERM_AGENTS_MANAGE,
} from "../services/agentStudio/permissions.js";
import { z } from "zod";
import { requireUser } from "../middleware/auth.js";
import { agentAccess, studioErrors } from "../services/agentStudio/http.js";
import {
  createAgentJob,
  listAgentJobs,
  getAuthorizedJob,
  getJobSteps,
  getJobLogs,
  getJobResult,
  cancelAgentJob,
} from "../services/agentStudio/jobs.js";
import { signAgentArtifact } from "../services/agentStudio/artifacts.js";
import { importAgentResult } from "../services/agentStudio/importers.js";
import { createHarvestAgentJob } from "../services/agentStudio/harvestJobs.js";
import { assertFeatureRunActive } from "../services/agentStudio/featureBridge.js";
import { assertRuntimeConfigured, isSupportedFeature } from "../services/agentStudio/featureRegistry.js";
import { hasClaimsLibraryWriteRole } from "../services/claimLibrary.js";
import {
  requireMedicalContentAccess,
  MAX_IMPORT_SECTIONS,
  MAX_SECTION_CONTENT,
} from "../services/piDocuments.js";
import { redactValue } from "../services/audit.js";
const router: IRouter = Router();
router.use(requireUser, agentAccess("agents.run", "agents.manage"));
const uuid = z.string().uuid(),
  pos = z.number().int().positive();
const status = z.enum([
  "PENDING",
  "QUEUED",
  "RUNNING",
  "WAITING_APPROVAL",
  "RESUMING",
  "COMPLETING",
  "COMPLETED",
  "DONE",
  "FAILED",
  "REJECTED",
  "EXPIRED",
  "CANCELLED",
]);
const page = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});
const create = z
  .object({
    agent_id: uuid.optional(),
    agent_version_id: uuid.optional(),
    feature_key: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,127}$/)
      .optional(),
    idempotency_key: z.string().trim().min(1).max(200).optional(),
    inputs: z.record(z.unknown()),
    document_id: pos.optional(),
    document_version_id: pos.optional(),
    brand_id: pos.optional(),
    trigger_type: z
      .enum(["manual", "upload", "api", "schedule", "event", "test"])
      .optional(),
  })
  .strict();
/** AI Playground test runs: Agent Studio managers only; never importable. */
async function testRunAllowed(req: Request, res: Response) {
  if (await hasAgentPermission(req.tenantDb!, req.session.userId!, PERM_AGENTS_MANAGE))
    return true;
  res.status(403).json({ error: "forbidden", message: "Test runs require agents.manage." });
  return false;
}
router.post("/", agentAccess("agents.run"), async (req, res) => {
  const p = create.safeParse(req.body);
  if (!p.success) {
    res.status(400).json({ error: "invalid_request" });
    return;
  }
  if (p.data.trigger_type === "test" && !(await testRunAllowed(req, res))) return;
  if (p.data.feature_key && isSupportedFeature(p.data.feature_key)) {
    if (p.data.agent_id || p.data.agent_version_id || p.data.trigger_type === "test") {
      res.status(400).json({ error: "business_mapping_required", message: "Business runs resolve the published version from the active mapping. Use Testing to run a specific version." });
      return;
    }
    if (p.data.feature_key === "harvest_claims") {
      res.status(400).json({ error: "harvest_source_context_required", message: "Start Harvest Claims from the document's Claims page so its approved sources can be prepared." });
      return;
    }
    if (!(await requireMedicalContentAccess(req, res))) return;
  }
  if (p.data.feature_key) await assertFeatureRunActive(req.tenantId!, p.data.feature_key);
  if (p.data.feature_key === "pi_extraction") {
    if (!z.object({ pi_document_id: pos }).strict().safeParse(p.data.inputs.file).success) {
      res.status(400).json({ error: "pi_attachment_required", message: "Select a saved PI document with an attached PDF in PI Documents." });
      return;
    }
    if (p.data.inputs.taxonomy === undefined) {
      p.data.inputs.taxonomy = { taxonomy_id: "document-headings", version: "1.0", entries: [] };
    }
    if (p.data.inputs.required_section_codes === undefined) {
      p.data.inputs.required_section_codes = [];
    }
  }
  // No new job may be accepted when it could never be dispatched.
  assertRuntimeConfigured(req.tenantId!);
  const result = await createAgentJob(
    req.tenantDb!,
    req.tenantId!,
    req.session.userId!,
    p.data,
  );
  res.status(202).json(result);
});
const harvest = z
  .object({
    document_id: pos,
    document_version_id: pos.optional(),
    asset_ids: z.array(pos).min(1).max(8).optional(),
    selected_pi: z
      .object({
        reference_id: pos,
        revision: z.string().trim().min(1).max(100),
        section_ids: z.array(pos).min(1).max(100).optional(),
      })
      .strict()
      .optional(),
    idempotency_key: z.string().trim().min(1).max(200).optional(),
    // AI Playground Testing: run a chosen published version instead of the
    // feature binding. Allowed only as a manager test run, which is never importable.
    agent_version_id: uuid.optional(),
    test_run: z.literal(true).optional(),
  })
  .strict()
  .refine((v) => !v.agent_version_id || v.test_run === true, {
    message: "agent_version_id requires test_run",
  });
// Harvest Claims through the shared Worker. Scope and evidence are bound server-side.
router.post("/harvest", agentAccess("agents.run"), async (req, res) => {
  const p = harvest.safeParse(req.body);
  if (!p.success) {
    res.status(400).json({ error: "invalid_request" });
    return;
  }
  if (p.data.test_run && !(await testRunAllowed(req, res))) return;
  assertRuntimeConfigured(req.tenantId!);
  const result = await createHarvestAgentJob(
    req.tenantDb!,
    req.tenantId!,
    req.session.userId!,
    p.data,
  );
  res.status(202).json(result);
});
router.get("/", async (req, res) => {
  const p = page
    .extend({
      status: status.optional(),
      agent_id: uuid.optional(),
      feature_key: z.string().optional(),
      document_id: z.coerce.number().int().positive().optional(),
      from: z.string().datetime({ offset: true }).optional(),
      to: z.string().datetime({ offset: true }).optional(),
      trigger: z.enum(["all", "business", "test"]).optional(),
    })
    .strict()
    .safeParse(req.query);
  if (!p.success) {
    res.status(400).json({ error: "invalid_query" });
    return;
  }
  res.json(
    await listAgentJobs(
      req.tenantDb!,
      req.tenantId!,
      req.session.userId!,
      p.data,
    ),
  );
});
router.param("jobId", async (req, res, next, value) => {
  if (!uuid.safeParse(value).success) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  try {
    let job = await getAuthorizedJob(
      req.tenantDb!,
      req.tenantId!,
      req.session.userId!,
      value,
    );
    // D06: a waiting job whose approval deadline passed is settled before it is shown.
    if (job.status === "WAITING_APPROVAL") {
      const { expired } = await expireDueApprovals(req.tenantId!, 20);
      if (expired)
        job = await getAuthorizedJob(
          req.tenantDb!,
          req.tenantId!,
          req.session.userId!,
          value,
        );
    }
    res.locals.agentJob = job;
    next();
  } catch (e) {
    next(e);
  }
});
router.get("/:jobId", async (_req, res) => {
  res.json({ job: res.locals.agentJob });
});
router.get("/:jobId/usage", async (req, res) => {
  res.json(await getAgentJobUsage(req.tenantId!, res.locals.agentJob));
});
router.get("/:jobId/steps", async (req, res) => {
  res.json({
    steps: redactValue(
      await getJobSteps(req.tenantId!, String(req.params.jobId)),
    ),
  });
});
router.get("/:jobId/logs", async (req, res) => {
  const p = page
    .extend({ level: z.enum(["DEBUG", "INFO", "WARN", "ERROR"]).optional() })
    .strict()
    .safeParse(req.query);
  if (!p.success) {
    res.status(400).json({ error: "invalid_query" });
    return;
  }
  res.json({
    logs: redactValue(
      await getJobLogs(req.tenantId!, String(req.params.jobId), p.data),
    ),
  });
});
router.get("/:jobId/result", async (req, res) => {
  res.json({
    result: await getJobResult(req.tenantId!, String(req.params.jobId)),
  });
});
router.get("/:jobId/result/download", async (req, res) => {
  const r = await getJobResult(req.tenantId!, String(req.params.jobId));
  if (!r?.result_artifact_key) {
    res.status(404).json({ error: "artifact_not_found" });
    return;
  }
  res.json({
    url: await signAgentArtifact(
      req.tenantId!,
      String(req.params.jobId),
      r.result_artifact_key,
    ),
    expires_in: 300,
  });
});
router.post("/:jobId/cancel", agentAccess("agents.run"), async (req, res) => {
  res.json(
    await cancelAgentJob(
      req.tenantId!,
      req.session.userId!,
      String(req.params.jobId),
    ),
  );
});
const confirmation = z.object({
  result_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  confirm_count: z.number().int().positive().max(200),
  result_path: z.array(z.string().min(1).max(100)).max(10).optional(),
});
const section = z
  .object({
    section_name: z.string().trim().min(1).max(200),
    section_code: z.string().trim().max(40).nullable().default(null),
    content: z.string().max(MAX_SECTION_CONTENT).nullable().default(null),
    content_blocks: z.unknown().optional(),
  })
  .strict();
for (const kind of ["claims", "pi-sections"] as const)
  router.post("/:jobId/import-" + kind, async (req, res) => {
    if (kind === "claims") {
      if (
        !(await hasClaimsLibraryWriteRole(req.tenantDb!, req.session.userId!))
      ) {
        res.status(403).json({ error: "forbidden" });
        return;
      }
    } else if (!(await requireMedicalContentAccess(req, res))) return;
    const schema =
      kind === "claims"
        ? confirmation
            .extend({
              items: z
                .array(
                  z
                    .object({
                      client_id: z.string().min(1).max(200),
                      claim_text: z.string().trim().min(1).max(100000),
                      claim_type: z.string().min(1).max(60),
                      pi_section_links: z
                        .array(
                          z.object({
                            pi_section_id: pos,
                            page_reference: z
                              .string()
                              .max(120)
                              .nullable()
                              .optional(),
                          }),
                        )
                        .max(100),
                      paired_claim_ids: z.array(pos).max(100),
                      paired_with_client_ids: z
                        .array(z.string().max(200))
                        .max(100),
                      source_page: pos.nullable().optional(),
                      submit: z.boolean().optional(),
                    })
                    .strict(),
                )
                .min(1)
                .max(100),
            })
            .strict()
        : confirmation
            .extend({
              sections: z.array(section).min(1).max(MAX_IMPORT_SECTIONS),
              source_indices: z
                .array(z.number().int().nonnegative())
                .min(1)
                .max(MAX_IMPORT_SECTIONS),
              pi_document_id: pos,
              reviewed_edits: z.boolean().optional(),
            })
            .strict();
    const p = schema.safeParse(req.body);
    if (!p.success) {
      res.status(400).json({ error: "invalid_request" });
      return;
    }
    const result = await importAgentResult(
      req.tenantDb!,
      req.tenantId!,
      req.session.userId!,
      String(req.params.jobId),
      kind,
      p.data,
    );
    res.status(201).json(result);
  });
router.use(studioErrors);
export default router;
