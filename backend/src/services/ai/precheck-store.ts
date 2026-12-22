// ---------------------------------------------------------------------------
// Persistence for the AI pre-review agents (Features 2 and 3, migration 061).
//
// Both agents write the same two tables, so the run lifecycle
// (start -> findings -> complete/fail) lives here once rather than being
// duplicated in each agent.
// ---------------------------------------------------------------------------

import type { Db } from "../../db/pg/index.js";
import type { TenantDb } from "../../db/pg/tenantDb.js";
import { crossReferenceAiRun } from "./audit-trail.js";

export type PrecheckRunType = "spelling_grammar" | "phrase_safety";
export type PrecheckRunStatus = "running" | "completed" | "failed" | "ai_unavailable";
export type PrecheckTrigger = "manual" | "stage_entry" | "api";
export type FindingSeverity = "error" | "warning" | "info";
export const FINDING_STATUSES = ["open", "accepted", "rejected", "fixed"] as const;
export type FindingStatus = (typeof FINDING_STATUSES)[number];

export interface PrecheckRunRow {
  id: number;
  document_id: number;
  run_type: PrecheckRunType;
  status: PrecheckRunStatus;
  input_token_count: number | null;
  output_token_count: number | null;
  model_used: string | null;
  duration_ms: number | null;
  results: Record<string, unknown>;
  summary: Record<string, unknown>;
  triggered_by: PrecheckTrigger;
  run_by: number | null;
  created_at: string;
}

export interface PrecheckFindingRow {
  id: number;
  run_id: number;
  document_id: number;
  finding_type: string;
  severity: FindingSeverity;
  original_text: string;
  suggested_text: string | null;
  explanation: string | null;
  location: string | null;
  context_snippet: string | null;
  terminology_rule_id: number | null;
  status: FindingStatus;
  resolved_by: number | null;
  resolved_at: string | null;
  created_at: string;
}

export interface NewFinding {
  finding_type: string;
  severity: FindingSeverity;
  original_text: string;
  suggested_text?: string | null;
  explanation?: string | null;
  location?: string | null;
  context_snippet?: string | null;
  terminology_rule_id?: number | null;
}

const RUN_COLUMNS = `id, document_id, run_type, status, input_token_count, output_token_count,
  model_used, duration_ms, results, summary, triggered_by, run_by, created_at`;

const FINDING_COLUMNS = `id, run_id, document_id, finding_type, severity, original_text, suggested_text,
  explanation, location, context_snippet, terminology_rule_id, status, resolved_by, resolved_at, created_at`;

export async function startRun(
  tdb: TenantDb,
  args: {
    documentId: number;
    runType: PrecheckRunType;
    inputText: string;
    triggeredBy: PrecheckTrigger;
    runBy: number | null;
  },
): Promise<number> {
  const row = await tdb.get<{ id: number }>(
    `INSERT INTO ai_precheck_runs (document_id, run_type, status, input_text, triggered_by, run_by)
     VALUES (?, ?, 'running', ?, ?, ?) RETURNING id`,
    // input_text is kept so a reviewer (or an auditor) can see exactly what the
    // model was shown. Capped: the full asset text of a 40-page PDF is not
    // worth storing per run.
    [args.documentId, args.runType, args.inputText.slice(0, 200_000), args.triggeredBy, args.runBy],
  );
  return row!.id;
}

export async function finishRun(
  tdb: TenantDb,
  runId: number,
  args: {
    status: PrecheckRunStatus;
    results?: unknown;
    summary?: unknown;
    modelUsed?: string | null;
    durationMs?: number;
    inputTokens?: number | null;
    outputTokens?: number | null;
    /**
     * F13 — when supplied, a THIN cross-reference row is written to
     * ai_audit_trail so "all AI activity on this document" is one query. The
     * findings stay here: this table is their authority and duplicating them
     * would create two records that can disagree.
     */
    audit?: { rawDb: Db; tenantId: number; documentId: number; userId: number | null };
  },
): Promise<void> {
  await tdb.run(
    `UPDATE ai_precheck_runs
        SET status = ?, results = CAST(? AS jsonb), summary = CAST(? AS jsonb),
            model_used = ?, duration_ms = ?, input_token_count = ?, output_token_count = ?
      WHERE id = ?`,
    [
      args.status,
      JSON.stringify(args.results ?? {}),
      JSON.stringify(args.summary ?? {}),
      args.modelUsed ?? null,
      args.durationMs ?? null,
      args.inputTokens ?? null,
      args.outputTokens ?? null,
      runId,
    ],
  );

  if (args.audit) {
    void crossReferenceAiRun(args.audit.rawDb, {
      tenantId: args.audit.tenantId,
      userId: args.audit.userId,
      surface: "precheck",
      documentId: args.audit.documentId,
      sessionId: runId,
      sourceTable: "ai_precheck_runs",
      modelUsed: args.modelUsed ?? null,
      inputTokens: args.inputTokens ?? null,
      outputTokens: args.outputTokens ?? null,
      responseTimeMs: args.durationMs ?? null,
      status: args.status === "completed" ? "completed"
        : args.status === "ai_unavailable" ? "ai_unavailable" : "failed",
    });
  }
}

export async function insertFindings(
  tdb: TenantDb,
  runId: number,
  documentId: number,
  findings: NewFinding[],
): Promise<number> {
  for (const f of findings) {
    await tdb.run(
      `INSERT INTO ai_precheck_findings
         (run_id, document_id, finding_type, severity, original_text, suggested_text,
          explanation, location, context_snippet, terminology_rule_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        runId, documentId, f.finding_type, f.severity,
        f.original_text.slice(0, 4000),
        f.suggested_text ?? null,
        f.explanation ?? null,
        f.location ?? null,
        f.context_snippet ?? null,
        f.terminology_rule_id ?? null,
      ],
    );
  }
  return findings.length;
}

export async function listRuns(
  tdb: TenantDb,
  documentId: number,
  filter: { runType?: PrecheckRunType; limit?: number } = {},
): Promise<PrecheckRunRow[]> {
  const where = ["document_id = ?"];
  const params: unknown[] = [documentId];
  if (filter.runType) { where.push("run_type = ?"); params.push(filter.runType); }
  params.push(Math.min(100, Math.max(1, filter.limit ?? 20)));
  return tdb.all<PrecheckRunRow>(
    `SELECT ${RUN_COLUMNS} FROM ai_precheck_runs WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ?`,
    params,
  );
}

export async function getRun(tdb: TenantDb, runId: number): Promise<PrecheckRunRow | undefined> {
  return tdb.get<PrecheckRunRow>(`SELECT ${RUN_COLUMNS} FROM ai_precheck_runs WHERE id = ?`, [runId]);
}

/** The most recent COMPLETED run of a type, which is what the panel shows. */
export async function latestRun(
  tdb: TenantDb,
  documentId: number,
  runType: PrecheckRunType,
): Promise<PrecheckRunRow | undefined> {
  return tdb.get<PrecheckRunRow>(
    `SELECT ${RUN_COLUMNS} FROM ai_precheck_runs
      WHERE document_id = ? AND run_type = ? AND status = 'completed'
      ORDER BY id DESC LIMIT ?`,
    [documentId, runType, 1],
  );
}

export async function listFindings(
  tdb: TenantDb,
  documentId: number,
  filter: { runId?: number; findingType?: string; severity?: string; status?: string } = {},
): Promise<PrecheckFindingRow[]> {
  const where = ["document_id = ?"];
  const params: unknown[] = [documentId];
  if (filter.runId != null) { where.push("run_id = ?"); params.push(filter.runId); }
  if (filter.findingType) { where.push("finding_type = ?"); params.push(filter.findingType); }
  if (filter.severity) { where.push("severity = ?"); params.push(filter.severity); }
  if (filter.status) { where.push("status = ?"); params.push(filter.status); }
  return tdb.all<PrecheckFindingRow>(
    `SELECT ${FINDING_COLUMNS} FROM ai_precheck_findings WHERE ${where.join(" AND ")} ORDER BY id`,
    params,
  );
}

export async function getFinding(tdb: TenantDb, findingId: number): Promise<PrecheckFindingRow | undefined> {
  return tdb.get<PrecheckFindingRow>(`SELECT ${FINDING_COLUMNS} FROM ai_precheck_findings WHERE id = ?`, [findingId]);
}

export async function updateFindingStatus(
  tdb: TenantDb,
  documentId: number,
  findingId: number,
  status: FindingStatus,
  userId: number,
): Promise<PrecheckFindingRow | undefined> {
  const r = await tdb.run(
    `UPDATE ai_precheck_findings SET status = ?, resolved_by = ?, resolved_at = now()
      WHERE id = ? AND document_id = ?`,
    [status, userId, findingId, documentId],
  );
  if ((r.changes ?? 0) === 0) return undefined;
  return getFinding(tdb, findingId);
}

/** Link a finding to the terminology rule that a reviewer just taught from it. */
export async function attachRuleToFinding(
  tdb: TenantDb,
  findingId: number,
  ruleId: number,
): Promise<void> {
  await tdb.run("UPDATE ai_precheck_findings SET terminology_rule_id = ? WHERE id = ?", [ruleId, findingId]);
}

export interface SeverityBreakdown { error: number; warning: number; info: number }

export function severityBreakdown(findings: Pick<NewFinding, "severity">[]): SeverityBreakdown {
  const out: SeverityBreakdown = { error: 0, warning: 0, info: 0 };
  for (const f of findings) out[f.severity]++;
  return out;
}
