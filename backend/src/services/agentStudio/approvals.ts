import crypto from "node:crypto";
import type { TenantDb } from "../../db/pg/tenantDb.js";
import {
  withAgentTx,
  writeRequiredAgentAudit as writeAudit,
} from "./agentDb.js";
import { getAuthorizedJob, getJobSteps } from "./jobs.js";
import { getDriverForAsset } from "../storageConfig.js";
import { verifyPinnedSourceRead } from "./sourceIdentity.js";
import { AgentStudioError } from "./agents.js";
import { resolveEffectiveRoles } from "../delegation.js";
import { getTenantDb } from "../../db/pg/tenantDb.js";
import { createNotification } from "../notifications.js";
import { config } from "../../config/env.js";
import { regularHarvestAllowed, regularHarvestJobAllowed } from "./catalog.js";
export interface ApprovalTask {
  id: string;
  tenant_id: number;
  job_id: string;
  step_id: string;
  status: string;
  eligible_roles: string[];
  eligible_user_ids: number[];
  request_payload: Record<string, unknown>;
  expires_at: string | null;
}
async function eligible(
  tdb: TenantDb,
  userId: number,
  task: ApprovalTask,
): Promise<boolean> {
  const { effectiveRoleIds } = await resolveEffectiveRoles(tdb, userId);
  const roles = await tdb.all<{ id: number; slug: string }>(
    "SELECT id,slug FROM roles",
  );
  const slugs = roles
    .filter((r) => effectiveRoleIds.includes(r.id))
    .map((r) => r.slug);
  // Both restrictions apply when present, matching the shared human_approval tool.
  return (
    (task.eligible_user_ids.length === 0 ||
      task.eligible_user_ids.includes(userId)) &&
    (task.eligible_roles.length === 0 ||
      task.eligible_roles.some((r) => slugs.includes(r))) &&
    (task.eligible_roles.length > 0 || task.eligible_user_ids.length > 0)
  );
}
export async function listApprovals(
  tdb: TenantDb,
  tenantId: number,
  userId: number,
) {
  await expireDueApprovals(tenantId, 100);
  const tasks = await withAgentTx(tenantId, (tx) =>
    tx.all<ApprovalTask & { created_at: string; agent_name: string | null }>(
      `SELECT t.*, a.name AS agent_name
         FROM agent.approval_tasks t
         JOIN agent.execution_jobs j ON j.id = t.job_id AND j.tenant_id = t.tenant_id
         LEFT JOIN agent.agents a ON a.id = j.agent_id AND a.tenant_id = j.tenant_id
        WHERE t.tenant_id=? AND t.status='PENDING'
        ORDER BY t.created_at LIMIT 200`,
      [tenantId],
    ),
  );
  const out: Array<
    Pick<ApprovalTask, "id" | "job_id" | "step_id" | "status" | "expires_at"> & {
      created_at: string;
      agent_name: string | null;
      document_title: string | null;
      requester_name: string | null;
    }
  > = [];
  for (const task of tasks) {
    if (!(await eligible(tdb, userId, task))) continue;
    try {
      const job = await getAuthorizedJob(tdb, tenantId, userId, task.job_id);
      if (config.agentStudio.regular && !regularHarvestJobAllowed(tenantId, job)) continue;
      const [document, requester] = await Promise.all([
        job.document_id && tdb.get<{ title: string }>("SELECT title FROM documents WHERE id = ?", [job.document_id]),
        job.triggered_by && tdb.get<{ name: string }>(
          "SELECT COALESCE(NULLIF(TRIM(display_name), ''), name) AS name FROM users WHERE id = ?", [job.triggered_by],
        ),
      ]);
      out.push({
        id: task.id,
        job_id: task.job_id,
        step_id: task.step_id,
        status: task.status,
        expires_at: task.expires_at,
        created_at: task.created_at,
        agent_name: task.agent_name,
        document_title: document ? document.title : null,
        requester_name: requester ? requester.name : null,
      });
    } catch (e) {
      if (!(e instanceof AgentStudioError)) throw e;
    }
  }
  return out;
}
/** Tenant-scoped transaction handle, as withAgentTx provides it. */
type AgentTx = Parameters<Parameters<typeof withAgentTx>[1]>[0];

/**
 * Settle one pending task and its waiting job as REJECTED or EXPIRED (policy D06,
 * recommendation C4: rejection and expiry stop the job). The caller holds the job
 * row lock, so cancellation, a late decision and the expiry sweep serialize and the
 * first committed terminal outcome wins. No resume event is written; unpublished
 * outbox rows for the job are failed so nothing can reopen it.
 */
async function haltWaitingJob(
  tx: AgentTx,
  tenantId: number,
  task: ApprovalTask,
  outcome: "REJECTED" | "EXPIRED",
  actor: { userId: number | null; comment: string | null },
) {
  const decision = {
    decision: outcome === "REJECTED" ? "rejected" : "expired",
    decided_by: actor.userId,
    comment: actor.comment,
    decided_at: new Date().toISOString(),
  };
  await tx.run(
    `UPDATE agent.approval_tasks SET status=?,decision_payload=?::jsonb,decision_comment=?,decided_by=?,decided_at=now() WHERE id=? AND tenant_id=?`,
    [outcome, JSON.stringify(decision), actor.comment, actor.userId, task.id, tenantId],
  );
  const job = await tx.get<{ triggered_by: number | null; document_id: number | null }>(
    `UPDATE agent.execution_jobs
        SET status=?, import_status='skipped', error_code=?, error_message=?,
            completed_at=now(), finalized_at=now(), updated_at=now()
      WHERE id=? AND tenant_id=? RETURNING triggered_by, document_id`,
    [
      outcome,
      outcome === "REJECTED" ? "approval_rejected" : "approval_expired",
      outcome === "REJECTED"
        ? "A reviewer rejected the Human Approval step."
        : "The Human Approval step expired before a decision.",
      task.job_id,
      tenantId,
    ],
  );
  await tx.run(
    `UPDATE agent.outbox_events
        SET status='FAILED', last_error=?, published_at=COALESCE(published_at, now())
      WHERE job_id=? AND tenant_id=? AND published_at IS NULL`,
    ["approval_" + outcome.toLowerCase(), task.job_id, tenantId],
  );
  await tx.run(
    `INSERT INTO agent.execution_logs(tenant_id,job_id,step_id,level,event_code,message,metadata) VALUES(?,?,?,'INFO',?,?,?::jsonb)`,
    [
      tenantId,
      task.job_id,
      task.step_id,
      outcome === "REJECTED" ? "APPROVAL_REJECTED" : "APPROVAL_EXPIRED",
      outcome === "REJECTED" ? "Approval rejected; job stopped" : "Approval expired; job stopped",
      JSON.stringify({ task_id: task.id, decided_by: actor.userId }),
    ],
  );
  await writeAudit(tx, {
    tenantId,
    actorId: actor.userId,
    actorType: actor.userId ? "user" : "system",
    action: outcome === "REJECTED" ? "agent.approval_rejected" : "agent.approval_expired",
    module: "agent_studio",
    entityType: "agent_approval",
    entityId: task.id,
    after: { job_id: task.job_id, decision: decision.decision },
    reason: actor.comment ?? undefined,
    source: actor.userId ? "ui" : "system",
  });
  if (job?.triggered_by)
    await createNotification(
      getTenantDb(tx, tenantId),
      job.triggered_by,
      "bulk_jobs",
      outcome === "REJECTED" ? "Agent job rejected at approval" : "Agent job approval expired",
      job.document_id,
      "/app/agent-studio/jobs/" + task.job_id,
    );
}

/**
 * Expire pending tasks whose deadline has passed (D06). Runs from the decision and
 * review paths for one task, and as a bounded sweep from Operations. Each task is
 * settled under its job lock; a task already settled by another path is skipped.
 */
export async function expireDueApprovals(tenantId: number, limit = 100) {
  const regular = config.agentStudio.regular;
  if (regular && !regularHarvestAllowed(tenantId)) return { expired: 0 };
  const due = await withAgentTx(tenantId, (tx) =>
    tx.all<{ id: string; job_id: string }>(
      `SELECT t.id, t.job_id FROM agent.approval_tasks t
        JOIN agent.execution_jobs j ON (j.id,j.tenant_id)=(t.job_id,t.tenant_id)
        WHERE t.tenant_id=? AND t.status='PENDING' AND t.expires_at <= now()
        ${regular ? "AND j.feature_key='harvest_claims' AND j.created_at>=?::timestamptz" : ""}
        ORDER BY t.expires_at LIMIT ?`,
      [tenantId, ...(regular ? [regular.newJobsSince] : []), limit],
    ),
  );
  let expired = 0;
  for (const row of due)
    expired += await withAgentTx(tenantId, async (tx) => {
      const job = await tx.get<{ status: string }>(
        "SELECT status FROM agent.execution_jobs WHERE id=? AND tenant_id=? FOR UPDATE",
        [row.job_id, tenantId],
      );
      const task = await tx.get<ApprovalTask>(
        "SELECT * FROM agent.approval_tasks WHERE id=? AND tenant_id=? FOR UPDATE",
        [row.id, tenantId],
      );
      if (
        !task ||
        task.status !== "PENDING" ||
        !task.expires_at ||
        new Date(task.expires_at).getTime() > Date.now()
      )
        return 0;
      if (job?.status !== "WAITING_APPROVAL") {
        // The job left the waiting state by another path; close only the task.
        await tx.run(
          "UPDATE agent.approval_tasks SET status='EXPIRED', decided_at=now() WHERE id=? AND tenant_id=?",
          [task.id, tenantId],
        );
        return 1;
      }
      await haltWaitingJob(tx, tenantId, task, "EXPIRED", { userId: null, comment: null });
      return 1;
    });
  return { expired };
}

export async function decideApproval(
  tdb: TenantDb,
  tenantId: number,
  userId: number,
  taskId: string,
  input: {
    decision: "approved" | "rejected";
    comment?: string;
    decision_payload?: Record<string, unknown>;
  },
  reauthenticated = false,
) {
  const expiredNow = await withAgentTx(tenantId, async (tx) => {
    const ref = await tx.get<{ job_id: string }>(
      "SELECT job_id FROM agent.approval_tasks WHERE id=? AND tenant_id=?",
      [taskId, tenantId],
    );
    if (!ref)
      throw new AgentStudioError(404, "not_found", "Approval task not found.");
    // Lock order job -> task, the same order cancellation uses.
    const job = await tx.get<{ status: string; triggered_by: number | null }>(
      "SELECT status, triggered_by FROM agent.execution_jobs WHERE id=? AND tenant_id=? FOR UPDATE",
      [ref.job_id, tenantId],
    );
    const task = await tx.get<ApprovalTask>(
      "SELECT * FROM agent.approval_tasks WHERE id=? AND tenant_id=? FOR UPDATE",
      [taskId, tenantId],
    );
    if (!task)
      throw new AgentStudioError(404, "not_found", "Approval task not found.");
    if (!(await eligible(tdb, userId, task)))
      throw new AgentStudioError(
        403,
        "not_eligible",
        "Reviewer is not eligible.",
      );
    const authorizedJob = await getAuthorizedJob(tdb, tenantId, userId, task.job_id);
    if (config.agentStudio.regular && !regularHarvestJobAllowed(tenantId, authorizedJob))
      throw new AgentStudioError(409, "approval_not_available", "This job is outside the regular approval release.");
    if (task.status !== "PENDING")
      throw new AgentStudioError(
        409,
        "already_decided",
        "Task is no longer pending.",
      );
    if (task.expires_at && new Date(task.expires_at).getTime() <= Date.now()) {
      // Expiry (D06) stops the job. Settle it now; the decision is refused.
      if (job?.status === "WAITING_APPROVAL")
        await haltWaitingJob(tx, tenantId, task, "EXPIRED", { userId: null, comment: null });
      else
        await tx.run(
          "UPDATE agent.approval_tasks SET status='EXPIRED', decided_at=now() WHERE id=? AND tenant_id=?",
          [task.id, tenantId],
        );
      return true;
    }
    // C4: the approver is a reviewer, not the person who submitted the job.
    if (job?.triggered_by === userId)
      throw new AgentStudioError(
        403,
        "submitter_cannot_decide",
        "The person who submitted this job cannot decide its approval.",
      );
    if (
      task.request_payload.requires_reauthentication === true &&
      !reauthenticated
    )
      throw new AgentStudioError(
        400,
        "password_required",
        "This task requires password verification.",
      );
    const comment = input.comment?.trim() ? input.comment.trim() : null;
    if (job?.status !== "WAITING_APPROVAL")
      throw new AgentStudioError(
        409,
        "job_not_waiting",
        "Job is not waiting for approval.",
      );
    if (input.decision === "rejected") {
      // C4: a comment is mandatory on rejection; rejection stops the job.
      if (!comment)
        throw new AgentStudioError(
          400,
          "comment_required",
          "A comment is required to reject.",
        );
      await haltWaitingJob(tx, tenantId, task, "REJECTED", { userId, comment });
      return { task_id: taskId, status: "REJECTED", job_id: task.job_id };
    }
    const resumeEventId = crypto.randomUUID();
    const decision = {
      ...(input.decision_payload ?? {}),
      resume_event_id: resumeEventId,
      decision: "approved",
      decided_by: userId,
      comment,
      decided_at: new Date().toISOString(),
    };
    await tx.run(
      `UPDATE agent.approval_tasks SET status='APPROVED',decision_payload=?::jsonb,decision_comment=?,decided_by=?,decided_at=now() WHERE id=? AND tenant_id=?`,
      [JSON.stringify(decision), comment, userId, taskId, tenantId],
    );
    await tx.run(
      `UPDATE agent.execution_jobs SET status='RESUMING',updated_at=now() WHERE id=? AND tenant_id=?`,
      [task.job_id, tenantId],
    );
    await tx.run(
      `INSERT INTO agent.outbox_events(id,tenant_id,job_id,queue,event_type,payload) VALUES(?,?,?,'agent-requests','resume',?::jsonb)`,
      [
        resumeEventId,
        tenantId,
        task.job_id,
        JSON.stringify({ event_id: resumeEventId, job_id: task.job_id, type: "resume" }),
      ],
    );
    await tx.run(
      `INSERT INTO agent.execution_logs(tenant_id,job_id,step_id,level,event_code,message,metadata) VALUES(?,?,?,'INFO','APPROVAL_DECIDED','Approval recorded',?::jsonb)`,
      [
        tenantId,
        task.job_id,
        task.step_id,
        JSON.stringify({ task_id: taskId, decided_by: userId }),
      ],
    );
    await writeAudit(tx, {
      tenantId,
      actorId: userId,
      actorType: "user",
      action: "agent.approval_decided",
      module: "agent_studio",
      entityType: "agent_approval",
      entityId: taskId,
      after: { job_id: task.job_id, decision: "approved" },
      source: "ui",
    });
    return { task_id: taskId, status: "APPROVED", job_id: task.job_id };
  });
  // The expiry is committed before the refusal is reported.
  if (expiredNow === true)
    throw new AgentStudioError(
      409,
      "approval_expired",
      "This approval expired before a decision; the job was stopped.",
    );
  return expiredNow;
}

/** Deliberately excludes job pins, model configuration, logs and input manifests. */
export async function getApprovalReview(
  tdb: TenantDb,
  tenantId: number,
  userId: number,
  taskId: string,
) {
  const task = await withAgentTx(tenantId, (tx) =>
    tx.get<ApprovalTask>(
      "SELECT * FROM agent.approval_tasks WHERE id=? AND tenant_id=?",
      [taskId, tenantId],
    ),
  );
  if (!task)
    throw new AgentStudioError(404, "not_found", "Approval task not found.");
  if (!(await eligible(tdb, userId, task)))
    throw new AgentStudioError(
      403,
      "not_eligible",
      "Reviewer is not eligible.",
    );
  const job = await getAuthorizedJob(tdb, tenantId, userId, task.job_id);
  if (config.agentStudio.regular && !regularHarvestJobAllowed(tenantId, job))
    throw new AgentStudioError(409, "approval_not_available", "This job is outside the regular approval release.");
  if (task.status !== "PENDING" || job.status !== "WAITING_APPROVAL")
    throw new AgentStudioError(
      409,
      "task_not_pending",
      "Task is no longer awaiting review.",
    );
  if (task.expires_at && new Date(task.expires_at).getTime() <= Date.now()) {
    await expireDueApprovals(tenantId, 100);
    throw new AgentStudioError(
      409,
      "approval_expired",
      "This approval expired before a decision; the job was stopped.",
    );
  }
  // Worker review collections are intentionally unstructured. Project only typed,
  // review-facing fields; never pass arbitrary nested payloads or storage URLs.
  const scalar = (value: unknown) =>
    typeof value === "string"
      ? value.slice(0, 20000)
      : typeof value === "number" && Number.isFinite(value)
        ? value
        : typeof value === "boolean"
          ? value
          : null;
  const claimSources = new Map<string, { index: number; page: number } | null>();
  const referenceRows = Array.isArray(job.input_manifest.references)
    ? job.input_manifest.references as Record<string, unknown>[] : [];
  if (job.feature_key === "harvest_claims") {
    for (const step of await getJobSteps(tenantId, job.id)) {
      if (step.tool_name !== "harvest_ground_claims" || step.status !== "COMPLETED") continue;
      const proposals = (step.output_payload as Record<string, unknown> | null)?.proposals;
      if (!Array.isArray(proposals)) continue;
      for (const proposal of proposals) {
        const index = proposal?.source?.source_index;
        const page = proposal?.candidate?.page_number;
        const id = proposal?.candidate?.claim_id;
        if (typeof id === "string" && Number.isSafeInteger(index) &&
            referenceRows.some((ref) => ref.source_index === index && ref.kind === "cms_asset") &&
            Number.isSafeInteger(page) && page > 0) {
          const existing = claimSources.get(id);
          const ambiguous = existing === null || (existing && (existing.index !== index || existing.page !== page));
          claimSources.set(id, ambiguous ? null : { index, page });
        }
      }
    }
  }
  const project = (value: unknown) =>
    Array.isArray(value)
      ? value.slice(0, 200).map((item) => {
          const out: Record<string, unknown> = {};
          if (!item || typeof item !== "object") return out;
          const keys = [
            "claim_id",
            "text",
            "claim_text",
            "claim_type",
            "title",
            "summary",
            "reason",
            "status",
            "eligibility",
            "eligibility_reason",
            "disposition",
            "verification_status",
            "page",
            "page_number",
            "page_reference",
            "section_id",
            "section_title",
            "document_id",
            "source_index",
            "pi_section_id",
            "quote",
            "source_quote",
            "product_name",
            "content",
          ];
          // Grounded proposals nest the candidate and its verification one level down.
          const layers = [item as Record<string, unknown>];
          for (const nested of ["candidate", "verification", "source"]) {
            const v = (item as Record<string, unknown>)[nested];
            if (v && typeof v === "object" && !Array.isArray(v)) layers.push(v as Record<string, unknown>);
          }
          for (const layer of layers)
            for (const key of keys)
              if (!Object.hasOwn(out, key) && Object.hasOwn(layer, key)) {
                const v = scalar(layer[key]);
                if (v !== null) out[key] = v;
              }
          const draft = (item as Record<string, unknown>).draft;
          if (draft && typeof draft === "object" && !Array.isArray(draft)) {
            out.draft = Object.fromEntries(
              ["claimText", "claimType", "name"]
                .filter((k) => Object.hasOwn(draft, k))
                .map((k) => [k, scalar((draft as Record<string, unknown>)[k])]),
            );
          }
          const origin = typeof out.claim_id === "string" ? claimSources.get(out.claim_id) : undefined;
          if (origin) {
            out.pinned_source_index = origin.index;
            out.pinned_source_page = origin.page;
          }
          return out;
        })
      : [];
  const source = job.document_id
    ? await tdb.get<{ id: number; title: string; document_number: string }>(
        "SELECT id,title,document_number FROM documents WHERE id=?",
        [job.document_id],
      )
    : null;
  return {
    task: {
      id: task.id,
      job_id: task.job_id,
      step_id: task.step_id,
      status: task.status,
      expires_at: task.expires_at,
      requires_reauthentication:
        task.request_payload.requires_reauthentication === true,
    },
    job: {
      id: job.id,
      status: job.status,
      created_at: job.created_at,
      document_id: job.document_id,
      document_version_id: job.document_version_id,
    },
    source: source ?? null,
    review: {
      summary:
        typeof task.request_payload.summary === "string"
          ? task.request_payload.summary.slice(0, 2000)
          : null,
      review_items: project(task.request_payload.review_items),
      source_references: project(task.request_payload.source_references),
      evidence_references: project(task.request_payload.evidence_references),
    },
  };
}

export async function openApprovalSource(
  tdb: TenantDb, tenantId: number, userId: number, taskId: string, sourceIndex: number,
) {
  const review = await getApprovalReview(tdb, tenantId, userId, taskId);
  if (![...review.review.review_items, ...review.review.source_references].some((item) => item.pinned_source_index === sourceIndex))
    throw new AgentStudioError(404, "approval_source_not_found", "This attachment is not referenced by an item in this approval.");
  const job = await getAuthorizedJob(tdb, tenantId, userId, review.job.id);
  const refs = Array.isArray(job.input_manifest.references) ? job.input_manifest.references as Record<string, unknown>[] : [];
  const ref = refs.find((item) => item.kind === "cms_asset" && item.source_index === sourceIndex);
  const storage = ref?.storage as Record<string, unknown> | undefined;
  const asset = ref && await tdb.get<{ file_path: string; storage_provider: string; mime_type: string }>(
    "SELECT file_path, storage_provider, mime_type FROM assets WHERE id=? AND document_id=? AND document_version_id=?",
    [ref.asset_id, job.document_id, job.document_version_id],
  );
  if (!asset || asset.storage_provider !== "s3" || asset.mime_type !== "application/pdf" ||
      typeof storage?.s3_version_id !== "string" || typeof storage.sha256 !== "string" ||
      typeof storage.size_bytes !== "number")
    throw new AgentStudioError(409, "approval_source_unavailable", "The exact versioned PDF for this claim is unavailable.");
  const driver = await getDriverForAsset(tenantId, tdb, asset.storage_provider);
  const current = driver.getObjectReference?.(asset.file_path);
  if (!driver.readSourceVersionStream || !current || current.bucket !== storage.bucket ||
      current.region !== storage.region || current.object_key !== storage.object_key)
    throw new AgentStudioError(409, "approval_source_changed", "The original attachment storage no longer matches the review source.");
  await verifyPinnedSourceRead(driver, asset.file_path, {
    s3_version_id: storage.s3_version_id, sha256: storage.sha256, size_bytes: storage.size_bytes,
  });
  return driver.readSourceVersionStream(asset.file_path, storage.s3_version_id);
}
