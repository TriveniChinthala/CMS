/**
 * One fan-out point for the "something changed about this document" events that
 * the innovation analytics features react to.
 *
 * Why a single hook instead of N direct calls at each route: the trigger list
 * for Feature 1 (risk score), Feature 4 (regulatory checklist) and Feature 5
 * (content-reuse suggestions) overlaps almost completely — creation, metadata
 * change, claims change, stage move. Wiring each engine into each route
 * individually means six call sites × three engines and a guarantee that one
 * of them gets forgotten. One `void onDocumentEvent(...)` per call site keeps
 * the routes readable and makes "which engines run on a country change?" a
 * single-file question.
 *
 * NON-BLOCKING BY CONTRACT. Every consumer is decoration on top of a primary
 * operation (creating a document, linking a claim, performing a transition).
 * Callers use `void onDocumentEvent(...)`, matching the `void writeAudit(...)`
 * fire-and-forget discipline used throughout this codebase — a failing
 * analytics recompute must never fail or delay the user's actual request.
 */

import type { Db } from "../../db/pg/index.js";
import { logger } from "../../lib/logger.js";
import { scheduleRiskRecompute } from "./risk-scorer.js";
import { refreshChecklistSafely } from "../compliance/regulatory-engine.js";
import { refreshSuggestionsSafely } from "./content-reuse-engine.js";

export type DocumentEvent =
  | "created"
  | "metadata_changed"
  | "claims_changed"
  | "transitioned"
  | "fair_balance_computed"
  | "manual_recompute";

/** Events after which the compliance risk score is stale and must be redone. */
const RISK_RECOMPUTE_EVENTS: ReadonlySet<DocumentEvent> = new Set<DocumentEvent>([
  "created",
  "metadata_changed",
  "claims_changed",
  "transitioned",
  "fair_balance_computed",
  "manual_recompute",
]);

/**
 * Events after which the country regulatory checklist must be rebuilt from
 * scratch — the set of APPLICABLE rules may have changed, not just their
 * results. `created` and `metadata_changed` can both move the document's
 * country, which is what selects the rule set.
 */
const CHECKLIST_FULL_EVENTS: ReadonlySet<DocumentEvent> = new Set<DocumentEvent>([
  "created",
  "metadata_changed",
  "manual_recompute",
]);

/**
 * Events after which only the AUTOMATED results are stale. Claim text feeds
 * the text scans, and entering a review stage is the natural moment to refresh
 * them — but a reviewer's manual sign-offs must survive both.
 */
const CHECKLIST_AUTO_EVENTS: ReadonlySet<DocumentEvent> = new Set<DocumentEvent>([
  "claims_changed",
  "transitioned",
]);

/**
 * Events after which the content-reuse suggestions are stale. The matching is
 * keyed entirely on brand / molecule / therapy / content type / country and on
 * linked claims, so exactly those changes need a recompute — a stage move does
 * not change what this document is similar to.
 */
const REUSE_REFRESH_EVENTS: ReadonlySet<DocumentEvent> = new Set<DocumentEvent>([
  "created",
  "metadata_changed",
  "claims_changed",
  "manual_recompute",
]);

export async function onDocumentEvent(
  db: Db,
  tenantId: number,
  documentId: number,
  event: DocumentEvent,
): Promise<void> {
  try {
    if (RISK_RECOMPUTE_EVENTS.has(event)) {
      await scheduleRiskRecompute(db, documentId, tenantId, event);
    }
    if (REUSE_REFRESH_EVENTS.has(event)) {
      await refreshSuggestionsSafely(db, documentId, tenantId);
    }
    if (CHECKLIST_FULL_EVENTS.has(event)) {
      await refreshChecklistSafely(db, documentId, tenantId, "full");
    } else if (CHECKLIST_AUTO_EVENTS.has(event)) {
      await refreshChecklistSafely(db, documentId, tenantId, "automated_only");
    }
  } catch (e) {
    // scheduleRiskRecompute already swallows its own errors; this is the
    // belt-and-braces guard so a future consumer added below can never escape.
    logger.warn(
      { err: (e as Error).message, documentId, tenantId, event },
      "document-hooks: handler threw",
    );
  }
}
