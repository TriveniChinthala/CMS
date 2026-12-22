/**
 * The one index of every AI interaction in this system (F13), plus the model /
 * parameter recording that goes with it (F15).
 *
 * ---------------------------------------------------------------------------
 * NEVER FAILS THE CALLER
 * ---------------------------------------------------------------------------
 * Every write here is best-effort and swallows its own errors. An audit row is
 * evidence ABOUT a generation, not part of it: if this table is full, locked or
 * missing, the author's draft must still appear. The failure is logged at error
 * level so it is visible in the log stream rather than silent.
 *
 * That is the opposite of the rule for esignatures and document_transitions,
 * where a failed audit write MUST abort the operation — because there the
 * record IS the regulated artefact. Here the regulated artefact is the document
 * and its approval chain; this is the provenance annotation on it.
 *
 * ---------------------------------------------------------------------------
 * TWO KINDS OF ROW
 * ---------------------------------------------------------------------------
 * `recordAiInteraction` writes a FULL row — prompts, response, tokens, timing —
 * for surfaces that had no record at all before this (brief generation, content
 * generation, localization, repurposing, classification, meeting minutes).
 *
 * `crossReferenceAiRun` writes a THIN row for surfaces that already keep their
 * own detailed table (ai_precheck_runs, ai_review_summaries, document chat). It
 * records enough to make "all AI activity on document 42" one query, and points
 * at the owning row rather than copying its findings — those tables stay the
 * authority for their own data.
 */

import type { Db } from "../../db/pg/index.js";
import { getTenantDb } from "../../db/pg/tenantDb.js";
import { logger } from "../../lib/logger.js";
import { AI_MODEL } from "../aiClient.js";

/**
 * Every place this system talks to a model. A closed list rather than free
 * text so the audit log's surface filter is a fixed set an admin can reason
 * about, and so a typo cannot create a surface nobody ever filters on.
 */
export const AI_SURFACES = [
  "brief_generation",
  "brief_variants",
  "content_generation",
  "localization",
  "repurposing",
  "taxonomy_classification",
  "meeting_minutes",
  "precheck",
  "review_summary",
  "document_chat",
  "asset_autotag",
  "claim_suggestion",
  "agent_designer",
] as const;
export type AiSurface = (typeof AI_SURFACES)[number];

export interface AiInteractionInput {
  tenantId: number;
  userId: number | null;
  surface: AiSurface;
  documentId?: number | null;
  /** The owning row in a surface's own table (precheck run, chat session, …). */
  sessionId?: number | null;
  userPrompt?: string | null;
  systemPrompt?: string | null;
  sourceDataUsed?: Record<string, unknown>;
  rawResponse?: string | null;
  parsedResponse?: unknown;
  modelUsed?: string;
  modelVersion?: string | null;
  /**
   * Only pass this when the call site ACTUALLY set a temperature. This
   * codebase's Anthropic calls do not, so it is normally omitted — recording a
   * value nobody configured would be a fabricated audit entry.
   */
  temperature?: number | null;
  maxTokens?: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  responseTimeMs?: number | null;
  status?: "completed" | "failed" | "ai_unavailable";
  errorMessage?: string | null;
  resultingDocumentId?: number | null;
  resultingTextAssetId?: number | null;
}

/** F15 — the model identity every audit row records, env-overridable. */
export function getModelInfo(): { model: string; version: string | null; source: "env" | "default" } {
  const fromEnv = process.env.AI_MODEL;
  return {
    model: AI_MODEL,
    // The Anthropic model id carries its own dated version suffix, so the
    // "version" is the suffix rather than a separately-tracked number.
    version: /-(\d{8})$/.exec(AI_MODEL)?.[1] ?? null,
    source: fromEnv ? "env" : "default",
  };
}

function truncate(v: string | null | undefined, max: number): string | null {
  if (v == null) return null;
  return v.length > max ? `${v.slice(0, max)}\n…[truncated ${v.length - max} characters]` : v;
}

/** Writes a full interaction row. Returns the row id, or null if it could not. */
export async function recordAiInteraction(
  rawDb: Db,
  input: AiInteractionInput,
): Promise<number | null> {
  try {
    const tdb = getTenantDb(rawDb, input.tenantId);
    const info = getModelInfo();
    const res = await tdb.run(
      `INSERT INTO ai_audit_trail
         (user_id, surface, document_id, session_id, user_prompt, system_prompt,
          source_data_used, raw_response, parsed_response, model_used, model_version,
          temperature, max_tokens, input_tokens, output_tokens, response_time_ms,
          status, error_message, resulting_document_id, resulting_text_asset_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.userId ?? null,
        input.surface,
        input.documentId ?? null,
        input.sessionId ?? null,
        // Generous caps rather than none: a repurposing prompt can carry a
        // whole document, and an unbounded column is how an audit table becomes
        // the largest thing in the database.
        truncate(input.userPrompt, 100_000),
        truncate(input.systemPrompt, 100_000),
        JSON.stringify(input.sourceDataUsed ?? {}),
        truncate(input.rawResponse, 200_000),
        input.parsedResponse === undefined ? null : JSON.stringify(input.parsedResponse),
        input.modelUsed ?? info.model,
        input.modelVersion !== undefined ? input.modelVersion : info.version,
        input.temperature ?? null,
        input.maxTokens ?? null,
        input.inputTokens ?? null,
        input.outputTokens ?? null,
        input.responseTimeMs ?? null,
        input.status ?? "completed",
        input.errorMessage ?? null,
        input.resultingDocumentId ?? null,
        input.resultingTextAssetId ?? null,
      ],
    );
    return Number(res.lastInsertRowid) || null;
  } catch (err) {
    logger.error(
      { err: (err as Error).message, surface: input.surface, tenantId: input.tenantId },
      "ai-audit: failed to record interaction — the generation itself was unaffected",
    );
    return null;
  }
}

/**
 * Thin cross-reference for a surface that keeps its own detailed table.
 * `sessionId` is that table's row id; `parsedResponse` carries the pointer so a
 * reader of the audit log can jump to the detail.
 */
export async function crossReferenceAiRun(
  rawDb: Db,
  input: {
    tenantId: number;
    userId: number | null;
    surface: AiSurface;
    documentId: number | null;
    sessionId: number | null;
    sourceTable: string;
    modelUsed?: string | null;
    inputTokens?: number | null;
    outputTokens?: number | null;
    responseTimeMs?: number | null;
    status?: "completed" | "failed" | "ai_unavailable";
    summary?: Record<string, unknown>;
  },
): Promise<number | null> {
  return recordAiInteraction(rawDb, {
    tenantId: input.tenantId,
    userId: input.userId,
    surface: input.surface,
    documentId: input.documentId,
    sessionId: input.sessionId,
    systemPrompt: null,
    userPrompt: null,
    rawResponse: null,
    parsedResponse: {
      cross_reference: true,
      source_table: input.sourceTable,
      source_row_id: input.sessionId,
      ...(input.summary ?? {}),
    },
    sourceDataUsed: { source_table: input.sourceTable },
    modelUsed: input.modelUsed ?? undefined,
    inputTokens: input.inputTokens ?? null,
    outputTokens: input.outputTokens ?? null,
    responseTimeMs: input.responseTimeMs ?? null,
    status: input.status ?? "completed",
  });
}

/** Attach the resulting document to an interaction recorded before it existed. */
export async function linkAiInteractionResult(
  rawDb: Db,
  tenantId: number,
  auditId: number | null,
  result: { documentId?: number | null; textAssetId?: number | null; userAccepted?: boolean },
): Promise<void> {
  if (auditId == null) return;
  try {
    const tdb = getTenantDb(rawDb, tenantId);
    await tdb.run(
      `UPDATE ai_audit_trail
          SET resulting_document_id = COALESCE(?, resulting_document_id),
              resulting_text_asset_id = COALESCE(?, resulting_text_asset_id),
              document_id = COALESCE(document_id, ?),
              user_accepted = COALESCE(?, user_accepted)
        WHERE id = ?`,
      [
        result.documentId ?? null,
        result.textAssetId ?? null,
        result.documentId ?? null,
        result.userAccepted ?? null,
        auditId,
      ],
    );
  } catch (err) {
    logger.error({ err: (err as Error).message, auditId }, "ai-audit: failed to link result");
  }
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export interface AiAuditRow {
  id: number;
  user_id: number | null;
  user_name: string | null;
  surface: string;
  document_id: number | null;
  document_number: string | null;
  document_title: string | null;
  session_id: number | null;
  model_used: string;
  model_version: string | null;
  temperature: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  response_time_ms: number | null;
  status: string;
  error_message: string | null;
  user_accepted: boolean | null;
  resulting_document_id: number | null;
  resulting_text_asset_id: number | null;
  created_at: string;
}

export interface AiAuditDetailRow extends AiAuditRow {
  user_prompt: string | null;
  system_prompt: string | null;
  source_data_used: unknown;
  raw_response: string | null;
  parsed_response: unknown;
  user_edits: unknown;
  max_tokens: number | null;
}

const LIST_COLUMNS = `a.id, a.user_id, a.surface, a.document_id, a.session_id,
        a.model_used, a.model_version, a.temperature, a.input_tokens, a.output_tokens,
        a.response_time_ms, a.status, a.error_message, a.user_accepted,
        a.resulting_document_id, a.resulting_text_asset_id, a.created_at,
        (SELECT u.name FROM users u WHERE u.id = a.user_id) AS user_name,
        (SELECT d.document_number FROM documents d WHERE d.id = a.document_id) AS document_number,
        (SELECT d.title FROM documents d WHERE d.id = a.document_id) AS document_title`;

export interface AiAuditFilters {
  surface?: string;
  documentId?: number;
  userId?: number;
  status?: string;
  dateFrom?: string;
  dateTo?: string;
  page?: number;
  pageSize?: number;
}

export async function listAiAudit(
  rawDb: Db, tenantId: number, filters: AiAuditFilters,
): Promise<{ rows: AiAuditRow[]; total: number; page: number; page_size: number }> {
  const tdb = getTenantDb(rawDb, tenantId);
  const where: string[] = [];
  const params: unknown[] = [];

  if (filters.surface) { where.push("a.surface = ?"); params.push(filters.surface); }
  if (filters.documentId != null) { where.push("a.document_id = ?"); params.push(filters.documentId); }
  if (filters.userId != null) { where.push("a.user_id = ?"); params.push(filters.userId); }
  if (filters.status) { where.push("a.status = ?"); params.push(filters.status); }
  if (filters.dateFrom) { where.push("a.created_at >= ?"); params.push(filters.dateFrom); }
  if (filters.dateTo) { where.push("a.created_at <= ?"); params.push(filters.dateTo); }

  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const pageSize = Math.min(Math.max(filters.pageSize ?? 50, 1), 200);
  const page = Math.max(filters.page ?? 1, 1);

  const totalRow = await tdb.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM ai_audit_trail a ${clause}`, params,
  );
  const rows = await tdb.all<AiAuditRow>(
    `SELECT ${LIST_COLUMNS} FROM ai_audit_trail a ${clause}
      ORDER BY a.id DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
    params,
  );
  return { rows, total: Number(totalRow?.n ?? 0), page, page_size: pageSize };
}

export async function getAiAuditDetail(
  rawDb: Db, tenantId: number, id: number,
): Promise<AiAuditDetailRow | null> {
  const tdb = getTenantDb(rawDb, tenantId);
  const row = await tdb.get<AiAuditDetailRow>(
    `SELECT ${LIST_COLUMNS}, a.user_prompt, a.system_prompt, a.source_data_used,
            a.raw_response, a.parsed_response, a.user_edits, a.max_tokens
       FROM ai_audit_trail a WHERE a.id = ?`,
    [id],
  );
  return row ?? null;
}

/**
 * Every AI interaction touching a document — whether it produced the document
 * or merely ran against it. The OR is why this is one table: a generation that
 * created the document records it in resulting_document_id, and everything
 * afterwards records it in document_id.
 */
export async function listAiAuditForDocument(
  rawDb: Db, tenantId: number, documentId: number,
): Promise<AiAuditRow[]> {
  const tdb = getTenantDb(rawDb, tenantId);
  return tdb.all<AiAuditRow>(
    `SELECT ${LIST_COLUMNS} FROM ai_audit_trail a
      WHERE a.document_id = ? OR a.resulting_document_id = ?
      ORDER BY a.id DESC LIMIT 200`,
    [documentId, documentId],
  );
}
