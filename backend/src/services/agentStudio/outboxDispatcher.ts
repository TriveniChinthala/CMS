import { logger } from "../../lib/logger.js";
import type { SqsQueueAdapter, AgentSqsEnvelope } from "./sqsAdapter.js";
import { agentRawDb, withAgentTx } from "./agentDb.js";

// Enumerate trusted CMS tenant records; each batch still runs under FORCE RLS.
export async function agentTenantIds(): Promise<number[]> {
  return (
    await agentRawDb.all<{ id: number }>(
      "SELECT id FROM public.tenants ORDER BY id",
    )
  ).map((t) => t.id);
}
// Enumerate only tenants that currently have pending request outbox work to
// avoid N+1 empty transactions across every tenant on every poll tick. Each
// tenant batch still executes inside withAgentTx() under FORCE RLS.
export async function pendingOutboxTenantIds(
  queue: string,
  newJobsSince?: string,
): Promise<number[]> {
  return (
    await agentRawDb.all<{ tenant_id: number }>(
      `SELECT DISTINCT e.tenant_id
         FROM agent.outbox_events e
        WHERE e.queue = ?
          AND e.published_at IS NULL
          AND e.status = 'PENDING'
          AND e.next_attempt_at <= now()
          ${newJobsSince ? "AND EXISTS (SELECT 1 FROM agent.execution_jobs j WHERE j.id=e.job_id AND j.tenant_id=e.tenant_id AND j.created_at>=?::timestamptz)" : ""}
        ORDER BY e.tenant_id`,
      newJobsSince ? [queue, newJobsSince] : [queue],
    )
  ).map((t) => t.tenant_id);
}
export async function dispatchAgentOutbox(
  adapter: SqsQueueAdapter,
  queueUrl: string,
  tenantIds?: number[],
  newJobsSince?: string,
): Promise<{ sent: number; failed: number }> {
  const stats = { sent: 0, failed: 0 };
  for (const tenantId of tenantIds ?? (await pendingOutboxTenantIds("agent-requests", newJobsSince)))
    await withAgentTx(tenantId, async (tx) => {
      const events = await tx.all<{
        id: string;
        job_id: string;
        event_type: "start" | "resume";
        attempts: number;
      }>(
        `SELECT id,job_id,event_type,attempts FROM agent.outbox_events e WHERE tenant_id=? AND queue='agent-requests'
       AND published_at IS NULL AND status='PENDING' AND next_attempt_at<=now()
       ${newJobsSince ? "AND EXISTS (SELECT 1 FROM agent.execution_jobs j WHERE j.id=e.job_id AND j.tenant_id=e.tenant_id AND j.created_at>=?::timestamptz)" : ""}
       ORDER BY created_at LIMIT 25 FOR UPDATE SKIP LOCKED`,
        newJobsSince ? [tenantId, newJobsSince] : [tenantId],
      );
      for (const event of events) {
        try {
          const body: AgentSqsEnvelope = {
            event_id: event.id,
            job_id: event.job_id,
            type: event.event_type,
          };
          await adapter.sendMessage(queueUrl, body);
        } catch {
          await tx.run(
            `UPDATE agent.outbox_events SET attempts=attempts+1,status=CASE WHEN attempts+1>=8 THEN 'FAILED' ELSE 'PENDING' END,last_error='sqs_send_failed',
          next_attempt_at=now() + (? * interval '1 second') WHERE id=? AND tenant_id=?`,
            [
              Math.min(900, 2 ** Math.min(event.attempts + 1, 10)),
              event.id,
              tenantId,
            ],
          );
          logger.warn(
            {
              tenant_id: tenantId,
              job_id: event.job_id,
              event_id: event.id,
              attempt: event.attempts + 1,
            },
            "Agent outbox send failed",
          );
          stats.failed++;
          continue;
        }
        // At-least-once: a crash after send can resend the same stable event_id.
        await tx.run(
          `UPDATE agent.outbox_events SET status='DISPATCHED',attempts=attempts+1,published_at=now(),dispatched_at=now(),last_error=NULL WHERE id=? AND tenant_id=?`,
          [event.id, tenantId],
        );
        await tx.run(
          `UPDATE agent.execution_jobs SET status=CASE WHEN status='PENDING' THEN 'QUEUED' ELSE status END,updated_at=now() WHERE id=? AND tenant_id=?`,
          [event.job_id, tenantId],
        );
        logger.info(
          {
            tenant_id: tenantId,
            job_id: event.job_id,
            event_id: event.id,
            type: event.event_type,
          },
          "Agent outbox dispatched",
        );
        stats.sent++;
      }
    });
  return stats;
}
