import { withAgentTx } from "./agentDb.js";

const outboxSummary = `SELECT
  count(*) FILTER (WHERE status='PENDING' AND published_at IS NULL)::integer AS pending,
  count(*) FILTER (WHERE status='PENDING' AND attempts>0 AND published_at IS NULL)::integer AS retrying,
  count(*) FILTER (WHERE status='FAILED' AND published_at IS NULL)::integer AS failed,
  min(created_at) FILTER (WHERE status='PENDING' AND published_at IS NULL) AS oldest_pending_at
  FROM agent.outbox_events WHERE tenant_id=? AND queue=?`;

export async function agentOperationalStatus(tenantId: number) {
  return withAgentTx(tenantId, async (tx) => ({
    dispatch_events: await tx.all(
      `SELECT id,job_id,status,attempts,next_attempt_at,last_error,created_at FROM agent.outbox_events WHERE tenant_id=? AND queue='agent-requests' AND published_at IS NULL ORDER BY created_at LIMIT 100`,
      [tenantId],
    ),
    jobs: await tx.all<{ status: string; count: number }>(
      "SELECT status,count(*)::integer AS count FROM agent.execution_jobs WHERE tenant_id=? GROUP BY status ORDER BY status",
      [tenantId],
    ),
    outbox: await tx.get(outboxSummary, [tenantId, "agent-requests"]),
    response_outbox: await tx.get(outboxSummary, [tenantId, "agent-responses"]),
    leases: await tx.get(
      `SELECT count(*)::integer AS expired FROM agent.execution_jobs WHERE tenant_id=? AND status IN ('RUNNING','RESUMING') AND lease_expires_at<now()`,
      [tenantId],
    ),
    approvals: await tx.get(
      `SELECT count(*)::integer AS expired_pending FROM agent.approval_tasks WHERE tenant_id=? AND status='PENDING' AND expires_at<now()`,
      [tenantId],
    ),
  }));
}
