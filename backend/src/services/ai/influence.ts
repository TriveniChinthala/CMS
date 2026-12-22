/**
 * AI influence tracking (F14).
 *
 * Two facts, deliberately stored in two places:
 *
 *   documents.ai_generated          — is this document AI-drafted? (mutable
 *                                     state, answers "what is true now")
 *   document_transitions
 *     .content_was_ai_generated     — was the content AI-drafted AT THE MOMENT
 *                                     THIS APPROVAL WAS SIGNED? (append-only,
 *                                     hash-chained, answers "what was true
 *                                     then")
 *
 * The second is the one an inspector asks for, and it is why the flag is copied
 * onto the transition row at insert time instead of being joined back from the
 * document. document_transitions is immutable by trigger — the only UPDATE the
 * trigger permits is the hash-chain write — so a flag written there cannot be
 * revised afterwards by editing the document. Reading documents.ai_generated at
 * report time would answer a different, much weaker question.
 */

import type { Db } from "../../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../../db/pg/tenantDb.js";
import { logger } from "../../lib/logger.js";
import type { AiSurface } from "./audit-trail.js";

/**
 * Mark a document as AI-generated. Best-effort, like the audit write: a failure
 * here must not roll back the document the author is waiting for.
 */
export async function markDocumentAiGenerated(
  rawDb: Db,
  tenantId: number,
  documentId: number,
  surface: AiSurface,
  auditId: number | null,
): Promise<void> {
  try {
    const tdb = getTenantDb(rawDb, tenantId);
    await tdb.run(
      `UPDATE documents
          SET ai_generated = true,
              ai_generation_surface = ?,
              ai_generation_session_id = COALESCE(?, ai_generation_session_id)
        WHERE id = ?`,
      [surface, auditId, documentId],
    );
  } catch (err) {
    logger.error(
      { err: (err as Error).message, documentId, surface },
      "ai-influence: could not flag document as AI-generated",
    );
  }
}

/**
 * Whether this document's content is AI-generated, for stamping onto the
 * transition row being inserted.
 *
 * Fails to FALSE rather than throwing: a lookup problem must not block an
 * approval. The consequence of a false negative is one transition row that
 * under-reports, which is visible against documents.ai_generated; the
 * consequence of throwing would be a reviewer unable to approve.
 */
export async function isDocumentAiGenerated(
  tdb: TenantDb, documentId: number,
): Promise<boolean> {
  try {
    const row = await tdb.get<{ ai_generated: boolean }>(
      "SELECT ai_generated FROM documents WHERE id = ?", [documentId],
    );
    return !!row?.ai_generated;
  } catch (err) {
    logger.error(
      { err: (err as Error).message, documentId },
      "ai-influence: ai_generated lookup failed — recording false on this transition",
    );
    return false;
  }
}

// ---------------------------------------------------------------------------
// Analytics
// ---------------------------------------------------------------------------

export interface AiGeneratedStats {
  total_documents: number;
  ai_generated_count: number;
  ai_generated_approved_count: number;
  approvals_on_ai_content: number;
  by_surface: { surface: string; count: number }[];
}

export async function getAiGeneratedStats(
  rawDb: Db, tenantId: number,
): Promise<AiGeneratedStats> {
  const tdb = getTenantDb(rawDb, tenantId);

  const totals = await tdb.get<{ total: number; ai: number }>(
    `SELECT COUNT(*) AS total,
            COUNT(*) FILTER (WHERE ai_generated) AS ai
       FROM documents WHERE is_disabled = 0`,
  );

  // "Approved" is a stage that issues an approval code — the same definition
  // services/amendment.ts uses to decide a document is approvable, rather than
  // a hardcoded stage name that would be wrong for any tenant that renamed it.
  const approved = await tdb.get<{ n: number }>(
    `SELECT COUNT(*) AS n
       FROM documents d
       JOIN stages s ON s.id = d.current_stage_id
      WHERE d.ai_generated AND d.is_disabled = 0 AND s.issues_approval_code = 1`,
  );

  const approvals = await tdb.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM document_transitions WHERE content_was_ai_generated",
  );

  const bySurface = await tdb.all<{ surface: string; count: number }>(
    `SELECT COALESCE(ai_generation_surface, 'unknown') AS surface, COUNT(*) AS count
       FROM documents
      WHERE ai_generated AND is_disabled = 0
      GROUP BY 1 ORDER BY 2 DESC`,
  );

  return {
    total_documents: Number(totals?.total ?? 0),
    ai_generated_count: Number(totals?.ai ?? 0),
    ai_generated_approved_count: Number(approved?.n ?? 0),
    approvals_on_ai_content: Number(approvals?.n ?? 0),
    by_surface: bySurface.map((r) => ({ surface: r.surface, count: Number(r.count) })),
  };
}
