import type { TenantDb } from "../../db/pg/tenantDb.js";
import { canRead, type DocumentRow } from "../document.js";
import { resolveEffectiveRoles } from "../delegation.js";
import { redactValue } from "../audit.js";
import { withAgentTx } from "./agentDb.js";
import { AgentStudioError } from "./agents.js";
import type {
  ExecutionJobRow,
  ExecutionLogRow,
  ExecutionResultRow,
  ExecutionStepRow,
} from "./jobs.js";

export async function listAgentJobs(
  tdb: TenantDb,
  tenantId: number,
  userId: number,
  opts: {
    status?: string;
    agent_id?: string;
    feature_key?: string;
    document_id?: number;
    from?: string;
    to?: string;
    trigger?: "all" | "business" | "test";
    limit?: number;
    offset?: number;
  } = {},
): Promise<{ jobs: ExecutionJobRow[]; total: number }> {
  const limit = Math.min(Math.max(1, Number(opts.limit ?? 50)), 200);
  const offset = Math.max(0, Number(opts.offset ?? 0));

  const rows = await withAgentTx(tenantId, async (tx) => {
    const where = ["tenant_id = ?"];
    const params: unknown[] = [tenantId];
    if (opts.from) { where.push("created_at >= ?"); params.push(opts.from); }
    if (opts.to) { where.push("created_at < ?"); params.push(opts.to); }
    if (opts.trigger === "test") where.push("trigger_type = 'test'");
    if (opts.trigger === "business") where.push("trigger_type IS DISTINCT FROM 'test'");
    if (opts.status) {
      where.push("status = ?");
      params.push(opts.status);
    }
    if (opts.agent_id) {
      where.push("agent_id = ?");
      params.push(opts.agent_id);
    }
    if (opts.feature_key) {
      where.push("feature_key = ?");
      params.push(opts.feature_key);
    }
    if (opts.document_id != null) {
      where.push("document_id = ?");
      params.push(opts.document_id);
    }
    return tx.all<ExecutionJobRow>(
      `SELECT * FROM agent.execution_jobs
        WHERE ${where.join(" AND ")}
        ORDER BY created_at DESC, id DESC`,
      params,
    );
  });

  // Filter out jobs linked to documents the caller cannot read
  const visible: ExecutionJobRow[] = [];
  for (const job of rows) {
    try {
      await getAuthorizedJob(tdb, tenantId, userId, job.id);
    } catch (e) {
      if (e instanceof AgentStudioError && [403, 404].includes(e.status))
        continue;
      throw e;
    }
    visible.push(job);
  }
  return { jobs: visible.slice(offset, offset + limit), total: visible.length };
}

export async function getAuthorizedJob(
  tdb: TenantDb,
  tenantId: number,
  userId: number,
  jobId: string,
): Promise<ExecutionJobRow> {
  const job = await withAgentTx(tenantId, (tx) =>
    tx.get<ExecutionJobRow>(
      "SELECT * FROM agent.execution_jobs WHERE id = ? AND tenant_id = ?",
      [jobId, tenantId],
    ),
  );
  if (!job)
    throw new AgentStudioError(404, "not_found", "Execution job not found.");

  const ids = new Set<number>(job.document_id == null ? [] : [job.document_id]);
  for (const ref of (job.input_manifest.references ?? []) as Array<
    Record<string, unknown>
  >)
    if (typeof ref.document_id === "number") ids.add(ref.document_id);
  for (const docId of ids) {
    const doc = await tdb.get<DocumentRow>(
      "SELECT * FROM documents WHERE id = ?",
      [docId],
    );
    if (!doc)
      throw new AgentStudioError(
        404,
        "not_found",
        "Referenced document not found.",
      );
    const { effectiveRoleIds } = await resolveEffectiveRoles(tdb, userId);
    if (!(await canRead(tdb, effectiveRoleIds, doc, userId))) {
      throw new AgentStudioError(
        403,
        "forbidden",
        "You do not have access to this job's document.",
      );
    }
  }
  return job;
}

export async function getJobSteps(
  tenantId: number,
  jobId: string,
): Promise<ExecutionStepRow[]> {
  return withAgentTx(tenantId, (tx) =>
    tx.all<ExecutionStepRow>(
      `SELECT id, tenant_id, job_id, step_id, step_index, tool_name, tool_version,
              attempt, fencing_token, status, input_payload, output_payload,
              output_artifact_key, error_payload, started_at, completed_at
         FROM agent.execution_steps
        WHERE job_id = ? AND tenant_id = ?
        ORDER BY step_index ASC, started_at ASC`,
      [jobId, tenantId],
    ),
  );
}

export async function getJobLogs(
  tenantId: number,
  jobId: string,
  opts: { level?: string; limit?: number; offset?: number } = {},
): Promise<ExecutionLogRow[]> {
  const limit = Math.min(Math.max(1, Number(opts.limit ?? 200)), 1000);
  const offset = Math.max(0, Number(opts.offset ?? 0));
  return withAgentTx(tenantId, (tx) => {
    const where = ["job_id = ?", "tenant_id = ?"];
    const params: unknown[] = [jobId, tenantId];
    if (opts.level) {
      where.push("level = ?");
      params.push(opts.level.toUpperCase());
    }
    return tx.all<ExecutionLogRow>(
      `SELECT id, tenant_id, job_id, step_id, level, event_code, message, metadata, created_at
         FROM agent.execution_logs
        WHERE ${where.join(" AND ")}
        ORDER BY created_at ASC
        LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
  });
}

export function redactAgentResultPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const isPiResult =
    payload.overall_eligibility === "pending" &&
    Array.isArray(payload.sections) &&
    typeof payload.taxonomy_id === "string" &&
    typeof payload.taxonomy_version === "string";
  const document = payload.document as Record<string, unknown> | null | undefined;
  const layout = payload.layout as Record<string, unknown> | null | undefined;
  const isPdfResult =
    typeof document?.document_id === "string" &&
    document.document_id === layout?.document_id &&
    Array.isArray(document.pages) &&
    Number.isInteger(payload.total_pages) &&
    Number.isInteger(payload.extracted_pages) &&
    typeof payload.truncated === "boolean";

  return redactValue(payload, [], (path, value) => {
    const [root, a, b, c, d] = path;
    if (
      path.length === 5 && root === "layout" && a === "lines_by_block" &&
      typeof b === "string" && typeof c === "number"
    ) {
      if (d === "y" && typeof value === "number") return Number.isFinite(value);
      return isPdfResult && d === "text" && typeof value === "string";
    }
    if (typeof value !== "string") return false;
    if (isPiResult && path.length === 3 && root === "sections" && typeof a === "number")
      return b === "content" || b === "title";
    if (isPiResult && path.length === 5 && root === "review_policy" && a === "taxonomy" && b === "entries")
      return typeof c === "number" && d === "code";
    if (isPiResult && path.length === 3 && root === "warnings")
      return typeof a === "number" && b === "code";

    const documentPath = isPiResult && root === "source" && a === "document"
      ? path.slice(2)
      : isPdfResult && root === "document" ? path.slice(1) : [];
    const [field, pageIndex, collection, blockIndex, attribute, row, cell] = documentPath;
    if (documentPath.length === 3 && field === "warnings")
      return typeof pageIndex === "number" && collection === "code";
    if (
      field !== "pages" || typeof pageIndex !== "number" ||
      collection !== "blocks" || typeof blockIndex !== "number"
    ) return false;
    return (documentPath.length === 5 && attribute === "text") ||
      (documentPath.length === 7 && attribute === "table_rows" &&
        typeof row === "number" && typeof cell === "number");
  }) as Record<string, unknown>;
}

export async function getJobResult(
  tenantId: number,
  jobId: string,
): Promise<ExecutionResultRow | null> {
  const row = await withAgentTx(tenantId, (tx) =>
    tx.get<ExecutionResultRow>(
      `SELECT id, tenant_id, job_id, outcome, result_payload, result_artifact_key,
              result_sha256, import_status, imported_at, imported_by, created_at
         FROM agent.execution_results
        WHERE job_id = ? AND tenant_id = ?`,
      [jobId, tenantId],
    ),
  );
  if (!row) return null;
  return {
    ...row,
    result_payload: row.result_payload
      ? redactAgentResultPayload(row.result_payload)
      : null,
  };
}
