import { withAgentTx } from "./agentDb.js";
import { getJobSteps, type ExecutionJobRow } from "./jobs.js";
export async function getAgentJobUsage(tenantId: number, job: ExecutionJobRow) {
  const steps = await getJobSteps(tenantId, job.id);
  const counters = steps.map((step) => {
    const output = (step.output_payload ?? {}) as Record<string, unknown>;
    function count(key: string): number | null {
      const v = output[key];
      return typeof v === "number" && Number.isSafeInteger(v) && v >= 0
        ? v
        : null;
    }
    return {
      step_id: step.step_id,
      tool: step.tool_name,
      duration_ms: step.completed_at
        ? Math.max(
            0,
            new Date(step.completed_at).getTime() -
              new Date(step.started_at).getTime(),
          )
        : null,
      input_tokens: count("input_tokens"),
      output_tokens: count("output_tokens"),
    };
  });
  function sum(key: "input_tokens" | "output_tokens") {
    const known = counters
      .map((c) => c[key])
      .filter((n): n is number => n !== null);
    return known.length ? known.reduce((a, b) => a + b, 0) : null;
  }
  return {
    duration_ms:
      job.started_at && job.completed_at
        ? Math.max(
            0,
            new Date(job.completed_at).getTime() -
              new Date(job.started_at).getTime(),
          )
        : null,
    input_tokens: sum("input_tokens"),
    output_tokens: sum("output_tokens"),
    steps: counters,
  };
}

/**
 * Tenant usage for the AI Playground (manage only). Agent Studio jobs and their
 * step token counters come from the agent schema. Synchronous CMS AI features are
 * reported separately from ai_audit_trail: Worker jobs never write that table, so
 * the two sections never count the same call. No prices are computed.
 */
/**
 * Review-summary cross-reference rows written before token_source was recorded
 * carry an estimate of the prompt size in output_tokens (not provider usage).
 */
const LEGACY_ESTIMATE =
  "surface = 'review_summary' AND output_tokens IS NOT NULL AND (parsed_response ->> 'token_source') IS NULL";

export async function getAgentUsageSummary(
  tenantId: number,
  tdb: import("../../db/pg/tenantDb.js").TenantDb,
  opts: { from: Date; to: Date; trigger: "all" | "business" | "test" },
) {
  const triggerClause =
    opts.trigger === "test"
      ? "AND j.trigger_type = 'test'"
      : opts.trigger === "business"
        ? "AND j.trigger_type IS DISTINCT FROM 'test'"
        : "";
  const params = [tenantId, opts.from.toISOString(), opts.to.toISOString()];
  const jobsCte = `WITH j AS (
      SELECT j.id, j.status, j.agent_id, j.agent_version_id, j.trigger_type,
             CASE WHEN j.started_at IS NOT NULL AND j.completed_at IS NOT NULL
                  THEN GREATEST(0, EXTRACT(EPOCH FROM (j.completed_at - j.started_at)) * 1000)::bigint END AS duration_ms
        FROM agent.execution_jobs j
       WHERE j.tenant_id = ? AND j.created_at >= ?::timestamptz AND j.created_at < ?::timestamptz ${triggerClause}
    ), s AS (
      SELECT st.job_id,
             COALESCE(NULLIF(st.output_payload->>'model',''), NULLIF(st.output_payload->>'model_alias',''), 'not reported') AS model,
             CASE WHEN jsonb_typeof(st.output_payload->'input_tokens') = 'number' THEN (st.output_payload->>'input_tokens')::bigint END AS input_tokens,
             CASE WHEN jsonb_typeof(st.output_payload->'output_tokens') = 'number' THEN (st.output_payload->>'output_tokens')::bigint END AS output_tokens
        FROM agent.execution_steps st JOIN j ON j.id = st.job_id
       WHERE st.tenant_id = ${tenantId | 0}
    ), jt AS (
      SELECT job_id, sum(input_tokens)::bigint AS input_tokens, sum(output_tokens)::bigint AS output_tokens
        FROM s GROUP BY job_id
    )`;
  const stats = `count(*)::integer AS jobs,
      count(*) FILTER (WHERE j.status IN ('COMPLETED','DONE'))::integer AS succeeded,
      count(*) FILTER (WHERE j.status = 'FAILED')::integer AS failed,
      count(*) FILTER (WHERE j.status = 'CANCELLED')::integer AS cancelled,
      count(*) FILTER (WHERE j.status IN ('REJECTED','EXPIRED'))::integer AS stopped_at_approval,
      count(*) FILTER (WHERE j.status = 'WAITING_APPROVAL')::integer AS pending_approvals,
      count(*) FILTER (WHERE j.status NOT IN ('COMPLETED','DONE','FAILED','CANCELLED','REJECTED','EXPIRED'))::integer AS in_progress,
      count(*) FILTER (WHERE j.trigger_type = 'test')::integer AS test_runs,
      COALESCE(sum(j.duration_ms),0)::bigint AS duration_ms_total,
      round(avg(j.duration_ms))::bigint AS duration_ms_avg,
      sum(jt.input_tokens)::bigint AS input_tokens,
      sum(jt.output_tokens)::bigint AS output_tokens`;
  const num = (v: unknown) => (v == null ? null : Number(v));
  const norm = <T extends Record<string, unknown>>(rows: T[]) =>
    rows.map((r) => {
      const out: Record<string, unknown> = { ...r };
      for (const k of ["duration_ms_total", "duration_ms_avg", "input_tokens", "output_tokens"])
        if (k in out) out[k] = num(out[k]);
      out.total_tokens =
        out.input_tokens == null && out.output_tokens == null
          ? null
          : Number(out.input_tokens ?? 0) + Number(out.output_tokens ?? 0);
      return out;
    });
  const agentData = await withAgentTx(tenantId, async (tx) => ({
    totals: await tx.get<Record<string, unknown>>(
      `${jobsCte} SELECT ${stats} FROM j LEFT JOIN jt ON jt.job_id = j.id`,
      params,
    ),
    by_agent: await tx.all<Record<string, unknown>>(
      `${jobsCte} SELECT j.agent_id, a.name AS agent_name, a.slug AS agent_slug, ${stats}
         FROM j LEFT JOIN jt ON jt.job_id = j.id
         JOIN agent.agents a ON a.id = j.agent_id AND a.tenant_id = ${tenantId | 0}
        GROUP BY j.agent_id, a.name, a.slug ORDER BY count(*) DESC LIMIT 200`,
      params,
    ),
    by_version: await tx.all<Record<string, unknown>>(
      `${jobsCte} SELECT j.agent_version_id, j.agent_id, a.name AS agent_name, v.version AS agent_version, ${stats}
         FROM j LEFT JOIN jt ON jt.job_id = j.id
         JOIN agent.agents a ON a.id = j.agent_id AND a.tenant_id = ${tenantId | 0}
         JOIN agent.agent_versions v ON v.id = j.agent_version_id AND v.tenant_id = ${tenantId | 0}
        GROUP BY j.agent_version_id, j.agent_id, a.name, v.version ORDER BY a.name, v.version DESC LIMIT 400`,
      params,
    ),
    by_model: await tx.all<Record<string, unknown>>(
      `${jobsCte} SELECT s.model, count(*)::integer AS steps, count(DISTINCT s.job_id)::integer AS jobs,
              sum(s.input_tokens)::bigint AS input_tokens, sum(s.output_tokens)::bigint AS output_tokens
         FROM s WHERE s.input_tokens IS NOT NULL OR s.output_tokens IS NOT NULL
        GROUP BY s.model ORDER BY s.model LIMIT 200`,
      params,
    ),
  }));
  // Tenant-scoped through the CMS SQL guard (no casts in guarded SQL).
  const sync = (
    await tdb.all<Record<string, unknown>>(
      `SELECT surface, model_used AS model, count(*) AS calls,
              sum(CASE WHEN status <> 'completed' THEN 1 ELSE 0 END) AS failed,
              sum(CASE WHEN ${LEGACY_ESTIMATE} THEN NULL ELSE input_tokens END) AS input_tokens,
              sum(CASE WHEN ${LEGACY_ESTIMATE} THEN NULL ELSE output_tokens END) AS output_tokens,
              sum(CASE WHEN ${LEGACY_ESTIMATE} THEN 1 ELSE 0 END) AS estimated_calls,
              avg(response_time_ms) AS duration_ms_avg
         FROM ai_audit_trail
        WHERE created_at >= ? AND created_at < ?
        GROUP BY surface, model_used ORDER BY surface, model_used LIMIT 500`,
      [opts.from.toISOString(), opts.to.toISOString()],
    )
  ).map((r) => ({
    surface: r.surface,
    model: r.model,
    calls: Number(r.calls),
    failed: Number(r.failed ?? 0),
    input_tokens: r.input_tokens == null ? null : Number(r.input_tokens),
    output_tokens: r.output_tokens == null ? null : Number(r.output_tokens),
    duration_ms_avg: r.duration_ms_avg == null ? null : Math.round(Number(r.duration_ms_avg)),
    estimated_calls: Number(r.estimated_calls ?? 0),
  }));
  return {
    range: { from: opts.from.toISOString(), to: opts.to.toISOString(), trigger: opts.trigger },
    agent_jobs: {
      totals: norm([agentData.totals ?? {}])[0],
      by_agent: norm(agentData.by_agent),
      by_version: norm(agentData.by_version),
      by_model: norm(agentData.by_model),
    },
    sync_ai: norm(sync),
    pricing: null,
    notes: [
      "Token counts are the counters each Worker step reported; steps that report none are excluded, not estimated.",
      "Synchronous CMS AI calls come from the AI audit trail and are not included in agent job totals.",
      "Earlier review-summary audit rows stored an estimate of the prompt size as output tokens; those estimates are excluded and counted as 'estimated, excluded'.",
      "AI Designer drafts are recorded under the agent_designer surface.",
    ],
  };
}
