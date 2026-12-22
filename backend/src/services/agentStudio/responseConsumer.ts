import type { Db } from "../../db/pg/index.js";
import { logger } from "../../lib/logger.js";
import { z } from "zod";
import type { SqsQueueAdapter } from "./sqsAdapter.js";
import { agentTenantIds } from "./outboxDispatcher.js";
import { withAgentTx, agentRawDb } from "./agentDb.js";
import type { ExecutionJobRow, ExecutionResultRow } from "./jobs.js";
import { getTenantDb } from "../../db/pg/tenantDb.js";
import { createNotification } from "../notifications.js";
const envelope = z
  .object({
    event_id: z.string().uuid(),
    job_id: z.string().uuid(),
    type: z.literal("done"),
  })
  .strict();
export async function consumeAgentResponses(
  adapter: SqsQueueAdapter,
  queueUrl: string,
  tenantIds?: number[],
  newJobsSince?: string,
): Promise<{ processed: number; retained: number }> {
  const stats = { processed: 0, retained: 0 };
  const ids = tenantIds ?? (await agentTenantIds());
  for (const message of await adapter.receiveMessages(queueUrl, 10, 1)) {
    let parsed;
    try {
      parsed = envelope.safeParse(JSON.parse(message.rawBody));
    } catch {
      stats.retained++;
      continue;
    }
    if (!parsed.success) {
      stats.retained++;
      continue;
    } // Leave poison messages for configured SQS redrive/DLQ.
    const event = parsed.data;
    let committed = false;
    for (const tenantId of ids) {
      const found = await withAgentTx(tenantId, async (tx) => {
        const job = await tx.get<ExecutionJobRow>(
          `SELECT * FROM agent.execution_jobs WHERE id=? AND tenant_id=? ${newJobsSince ? "AND created_at>=?::timestamptz" : ""} FOR UPDATE`,
          newJobsSince ? [event.job_id, tenantId, newJobsSince] : [event.job_id, tenantId],
        );
        if (!job || job.completion_mode === "database") return false;
        const duplicate = await tx.get(
          "SELECT id FROM agent.processed_events WHERE event_id=? AND consumer=? AND tenant_id=? AND job_id=?",
          [event.event_id, "cms-response-consumer", tenantId, event.job_id],
        );
        if (duplicate) {
          committed = true;
          return true;
        }
        const sourceEvent = await tx.get(
          `SELECT id FROM agent.outbox_events WHERE id=? AND tenant_id=? AND job_id=? AND event_type='done' AND queue='agent-responses'`,
          [event.event_id, tenantId, job.id],
        );
        if (!sourceEvent) return true;
        const result = await tx.get<ExecutionResultRow>(
          "SELECT * FROM agent.execution_results WHERE job_id=? AND tenant_id=?",
          [job.id, tenantId],
        );
        if (!result || (job.status !== "COMPLETING" && !job.finalized_at))
          return true;
        await finalizeJob(tx, tenantId, job, result);
        await tx.run(
          `INSERT INTO agent.processed_events(event_id,consumer,tenant_id,job_id,event_type) VALUES(?,'cms-response-consumer',?,?,'done') ON CONFLICT DO NOTHING`,
          [event.event_id, tenantId, job.id],
        );
        committed = true;
        return true;
      });
      if (found) break;
    }
    // Never acknowledge before the authoritative database transaction commits.
    if (committed) {
      await adapter.deleteMessage(queueUrl, message.receiptHandle);
      stats.processed++;
    } else stats.retained++;
  }
  return stats;
}

async function finalizeJob(tx: Db, tenantId: number, job: ExecutionJobRow, result: ExecutionResultRow) {
  if (!job.finalized_at) {
    const pending =
      job.trigger_type !== "test" &&
      result.outcome === "COMPLETED" &&
      result.import_status === "pending";
    if (job.trigger_type === "test" && result.import_status === "pending") {
      await tx.run(
        "UPDATE agent.execution_results SET import_status='not_applicable' WHERE job_id=? AND tenant_id=?",
        [job.id, tenantId],
      );
    }
    await tx.run(
      `UPDATE agent.execution_jobs SET status=?,import_status=?,finalized_at=now(),completed_at=COALESCE(completed_at,now()),updated_at=now() WHERE id=? AND tenant_id=?`,
      [
        result.outcome,
        pending ? "pending_review" : "skipped",
        job.id,
        tenantId,
      ],
    );
    await tx.run(
      `INSERT INTO agent.execution_logs(tenant_id,job_id,level,event_code,message,metadata) VALUES(?,?,'INFO','CMS_FINALIZED','Worker result finalized by CMS','{}'::jsonb)`,
      [tenantId, job.id],
    );
    if (job.triggered_by)
      await createNotification(
        getTenantDb(tx, tenantId),
        job.triggered_by,
        "bulk_jobs",
        "Agent job " + result.outcome.toLowerCase(),
        job.document_id,
        "/app/agent-studio/jobs/" + job.id,
      );
  }
}

/** Discover only tenants with unfinalized database-completed jobs to avoid N+1 empty polls. */
export async function pendingDatabaseCompletionTenantIds(newJobsSince?: string): Promise<number[]> {
  return (
    await agentRawDb.all<{ tenant_id: number }>(
      `SELECT DISTINCT tenant_id
         FROM agent.execution_jobs
        WHERE completion_mode = 'database'
          AND status = 'COMPLETING'
          AND finalized_at IS NULL
          AND created_at >= COALESCE(?::timestamptz, '-infinity')
        ORDER BY tenant_id`,
      [newJobsSince ?? null],
    )
  ).map((t) => t.tenant_id);
}

/** Results and COMPLETING are committed by the worker in one transaction. */
export async function finalizeDatabaseCompletions(tenantIds?: number[], newJobsSince?: string) {
  let processed = 0;
  let failed = 0;
  for (const tenantId of tenantIds ?? await pendingDatabaseCompletionTenantIds(newJobsSince)) {
    const candidates = await withAgentTx(tenantId, (tx) => tx.all<{ id: string }>(
      `SELECT id FROM agent.execution_jobs
       WHERE tenant_id=? AND completion_mode='database' AND status='COMPLETING'
         AND finalized_at IS NULL AND created_at>=COALESCE(?::timestamptz, '-infinity')
       ORDER BY updated_at, id LIMIT 25`,
      [tenantId, newJobsSince ?? null],
    ));
    for (const { id } of candidates) {
      try {
        const finalized = await withAgentTx(tenantId, async (tx) => {
          const job = await tx.get<ExecutionJobRow>(
            `SELECT * FROM agent.execution_jobs WHERE id=? AND tenant_id=?
               AND completion_mode='database' AND status='COMPLETING' AND finalized_at IS NULL
               FOR UPDATE SKIP LOCKED`,
            [id, tenantId],
          );
          if (!job) return false;
          const result = await tx.get<ExecutionResultRow>(
            "SELECT * FROM agent.execution_results WHERE job_id=? AND tenant_id=?",
            [id, tenantId],
          );
          if (!result) throw new Error("agent_completion_result_missing");
          await finalizeJob(tx, tenantId, job, result);
          return true;
        });
        if (finalized) processed++;
      } catch {
        failed++;
        logger.error({ jobId: id, tenantId }, "Database agent completion failed");
        // Give other jobs priority without changing the original completion timestamp.
        await withAgentTx(tenantId, (tx) => tx.run(
          `UPDATE agent.execution_jobs SET updated_at=now() WHERE id=? AND tenant_id=?
           AND status='COMPLETING' AND finalized_at IS NULL`,
          [id, tenantId],
        ));
      }
    }
  }
  return { processed, failed };
}
