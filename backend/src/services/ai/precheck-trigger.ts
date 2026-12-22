// ---------------------------------------------------------------------------
// AI Feature 2 — optional automatic pre-review on entry to a review stage.
//
// OFF by default, per tenant (tenant_settings.ai_precheck_auto_trigger, see
// migration 061). An automatic run spends real model tokens on every single
// transition into a review stage, which is a cost decision each tenant's
// compliance team owns.
//
// NON-BLOCKING BY CONTRACT, exactly like services/analytics/document-hooks.ts:
// callers use `void maybeRunAutoPrecheck(...)`. A pre-review is decoration on
// top of the transition; it must never delay or fail the reviewer's action.
// Every error is swallowed and logged.
//
// The notification it sends is a real EventType on the existing notification
// system (services/notifications.ts), not a parallel mechanism — so it honours
// per-user email preferences, writes the in-app bell row, lands in email_log,
// and can be re-worded by a tenant admin in the email template editor.
// ---------------------------------------------------------------------------

import type { Db } from "../../db/pg/index.js";
import { getTenantDb } from "../../db/pg/tenantDb.js";
import { logger } from "../../lib/logger.js";
import { isAiAvailable } from "../aiClient.js";
import { sendNotification, buildDocumentUrl } from "../notifications.js";
import { runSpellingGrammarCheck } from "./spelling-grammar-agent.js";

export async function isAutoPrecheckEnabled(db: Db, tenantId: number): Promise<boolean> {
  const tdb = getTenantDb(db, tenantId);
  const row = await tdb.get<{ ai_precheck_auto_trigger: number }>(
    "SELECT ai_precheck_auto_trigger FROM tenant_settings",
  );
  return (row?.ai_precheck_auto_trigger ?? 0) === 1;
}

/** Stages that count as "a review stage" for the auto-trigger. */
function isReviewStage(stage: {
  is_medical_review: number | null;
  is_legal_review: number | null;
  is_regulatory_review: number | null;
}): boolean {
  return (stage.is_medical_review ?? 0) === 1
    || (stage.is_legal_review ?? 0) === 1
    || (stage.is_regulatory_review ?? 0) === 1;
}

export async function maybeRunAutoPrecheck(
  db: Db,
  tenantId: number,
  documentId: number,
  toStageId: number,
  actingUserId: number,
): Promise<void> {
  try {
    if (!isAiAvailable()) return;
    if (!(await isAutoPrecheckEnabled(db, tenantId))) return;

    const tdb = getTenantDb(db, tenantId);
    const stage = await tdb.get<{
      id: number; name: string; owner_role_id: number | null;
      is_medical_review: number | null; is_legal_review: number | null; is_regulatory_review: number | null;
    }>(
      `SELECT id, name, owner_role_id, is_medical_review, is_legal_review, is_regulatory_review
         FROM stages WHERE id = ?`,
      [toStageId],
    );
    if (!stage || !isReviewStage(stage)) return;

    const result = await runSpellingGrammarCheck(db, tenantId, documentId, actingUserId, {
      triggeredBy: "stage_entry",
      // Asset PDF extraction is the slow part and this runs behind a
      // fire-and-forget on a user's transition; the text fields and claims are
      // where the auto-run earns its keep.
      includeAssets: false,
    });
    if (result.summary.total_findings === 0) return;

    const doc = await tdb.get<{
      id: number; document_number: string; title: string;
      created_by: number; assigned_user_id: number | null;
    }>(
      "SELECT id, document_number, title, created_by, assigned_user_id FROM documents WHERE id = ?",
      [documentId],
    );
    if (!doc) return;

    const recipients = new Set<number>();
    if (doc.assigned_user_id) recipients.add(doc.assigned_user_id);
    if (stage.owner_role_id != null) {
      const holders = await tdb.all<{ user_id: number }>(
        "SELECT ur.user_id FROM user_roles ur WHERE ur.role_id = ?",
        [stage.owner_role_id],
      );
      for (const h of holders) recipients.add(h.user_id);
    }
    recipients.add(doc.created_by);
    if (recipients.size === 0) return;

    const s = result.summary;
    const parts: string[] = [];
    if (s.prohibited_terms > 0) parts.push(`${s.prohibited_terms} prohibited term${s.prohibited_terms === 1 ? "" : "s"}`);
    if (s.spelling_errors > 0) parts.push(`${s.spelling_errors} spelling error${s.spelling_errors === 1 ? "" : "s"}`);
    if (s.grammar_errors > 0) parts.push(`${s.grammar_errors} grammar issue${s.grammar_errors === 1 ? "" : "s"}`);
    if (s.missing_preferred_terms > 0) parts.push(`${s.missing_preferred_terms} non-preferred term${s.missing_preferred_terms === 1 ? "" : "s"}`);

    await sendNotification({
      tenant_id: tenantId,
      event_type: "ai_precheck_findings",
      document_id: documentId,
      recipient_user_ids: [...recipients],
      context: {
        document_number: doc.document_number,
        document_title: doc.title,
        to_stage: stage.name,
        current_stage: stage.name,
        finding_count: s.total_findings,
        error_count: s.severity_breakdown.error,
        warning_count: s.severity_breakdown.warning,
        precheck_summary: parts.length ? `${parts.join(", ")}.` : "",
        document_url: `${buildDocumentUrl(documentId)}?tab=ai-pre-review`,
      },
    });
  } catch (e) {
    logger.warn(
      { err: (e as Error).message, documentId, tenantId },
      "ai precheck auto-trigger failed (non-blocking)",
    );
  }
}
