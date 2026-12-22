// Section C — the 484-item MLR compliance checklist: per-document tracking
// against the profile (which items apply) for that document's content
// subtype (content_taxonomy.type_code — see migration 037's note on why
// that table, not a new "content_subtypes" one).
import type { TenantDb } from "../db/pg/tenantDb.js";

export interface MlrChecklistItemRow {
  id: number;
  item_number: number;
  review_area: "Medical" | "Legal" | "Marketing" | "Regulatory";
  section: string;
  sub_section: string;
  checklist_item: string;
  needs_ground_truth: number;
  ground_truth_category: string | null;
  validation_type: "GROUND TRUTH-DEPENDENT" | "RULE-BASED";
  priority: "HIGH" | "MEDIUM" | "LOW";
  is_active: number;
}

export interface MlrCheckResultRow {
  checklist_item_id: number;
  status: "not_checked" | "pass" | "fail" | "na" | "waived";
  checked_by: number | null;
  checked_by_name?: string | null;
  checked_at: string | null;
  notes: string | null;
  evidence: string | null;
  ai_suggestion: string | null;
  /** The AI MLR review's verdict for this item (services/mlrAiReview). */
  ai_status?: "pass" | "fail" | "needs_review" | "na" | null;
  ai_evidence?: {
    requirement: string | null;
    reason: string | null;
    recommendation: string | null;
    supporting_evidence: unknown[];
    reviewed_content: unknown[];
  } | null;
  ai_review_run_id?: number | null;
}

export interface MlrChecklistEntry extends MlrChecklistItemRow {
  result: MlrCheckResultRow;
}

const ITEM_COLUMNS = `id, item_number, review_area, section, sub_section, checklist_item,
  needs_ground_truth, ground_truth_category, validation_type, priority, is_active`;

export async function listChecklistItems(
  tdb: TenantDb,
  filter: { reviewArea?: string; section?: string; includeInactive?: boolean } = {},
): Promise<MlrChecklistItemRow[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (!filter.includeInactive) where.push("is_active = 1");
  if (filter.reviewArea) { where.push("review_area = ?"); params.push(filter.reviewArea); }
  if (filter.section) { where.push("section = ?"); params.push(filter.section); }
  return tdb.all<MlrChecklistItemRow>(
    `SELECT ${ITEM_COLUMNS} FROM mlr_checklist_items${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY item_number`,
    params,
  );
}

export async function getChecklistItem(tdb: TenantDb, id: number): Promise<MlrChecklistItemRow | undefined> {
  return tdb.get<MlrChecklistItemRow>(`SELECT ${ITEM_COLUMNS} FROM mlr_checklist_items WHERE id = ?`, [id]);
}

// Items are no longer seed-only — admins can add a tenant-specific check
// (e.g. a local-market requirement the 484-item baseline doesn't cover),
// edit wording, or deactivate one, all without a migration. New items are
// auto-numbered past the seeded 1-484 range so that baseline never collides.
export async function createChecklistItem(
  tdb: TenantDb,
  args: {
    reviewArea: MlrChecklistItemRow["review_area"];
    section: string;
    subSection: string;
    checklistItem: string;
    needsGroundTruth: boolean;
    groundTruthCategory?: string;
    validationType: MlrChecklistItemRow["validation_type"];
    priority: MlrChecklistItemRow["priority"];
  },
): Promise<MlrChecklistItemRow> {
  const max = await tdb.get<{ n: number | null }>("SELECT MAX(item_number) AS n FROM mlr_checklist_items");
  const itemNumber = (max?.n ?? 0) + 1;
  return (await tdb.get<MlrChecklistItemRow>(
    `INSERT INTO mlr_checklist_items
       (item_number, review_area, section, sub_section, checklist_item, needs_ground_truth, ground_truth_category, validation_type, priority)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING ${ITEM_COLUMNS}`,
    [
      itemNumber, args.reviewArea, args.section, args.subSection, args.checklistItem,
      args.needsGroundTruth ? 1 : 0, args.groundTruthCategory ?? null, args.validationType, args.priority,
    ],
  )) as MlrChecklistItemRow;
}

export async function updateChecklistItem(
  tdb: TenantDb,
  id: number,
  patch: {
    section?: string; subSection?: string; checklistItem?: string; priority?: MlrChecklistItemRow["priority"];
    isActive?: boolean;
  },
): Promise<MlrChecklistItemRow | undefined> {
  return tdb.get<MlrChecklistItemRow>(
    `UPDATE mlr_checklist_items SET
       section = COALESCE(?, section),
       sub_section = COALESCE(?, sub_section),
       checklist_item = COALESCE(?, checklist_item),
       priority = COALESCE(?, priority),
       is_active = COALESCE(?, is_active)
     WHERE id = ?
     RETURNING ${ITEM_COLUMNS}`,
    [
      patch.section ?? null, patch.subSection ?? null, patch.checklistItem ?? null, patch.priority ?? null,
      patch.isActive == null ? null : (patch.isActive ? 1 : 0),
      id,
    ],
  );
}

export async function deleteChecklistItem(tdb: TenantDb, id: number): Promise<boolean> {
  const result = await tdb.run("DELETE FROM mlr_checklist_items WHERE id = ?", [id]);
  return (result.changes ?? 0) > 0;
}

// Resolves which checklist items apply to a document: its content_taxonomy
// subtype -> the matching mlr_checklist_profiles row -> those item ids.
// Falls back to every active item when the document's subtype has no
// profile (e.g. Reference/Component taxonomy entries the brief never
// defined a profile for) so a checklist is never silently empty.
export async function getChecklistForDocument(tdb: TenantDb, documentId: number): Promise<MlrChecklistEntry[]> {
  const doc = await tdb.get<{ document_type_id: number | null }>(
    "SELECT document_type_id FROM documents WHERE id = ?",
    [documentId],
  );
  if (!doc) throw new Error(`document ${documentId} not found`);

  let itemIds: number[] | null = null;
  if (doc.document_type_id != null) {
    const taxonomy = await tdb.get<{ type_code: string }>(
      "SELECT type_code FROM content_taxonomy WHERE id = ?",
      [doc.document_type_id],
    );
    if (taxonomy) {
      const profile = await tdb.get<{ checklist_item_ids: number[] }>(
        "SELECT checklist_item_ids FROM mlr_checklist_profiles WHERE subtype_code = ?",
        [taxonomy.type_code],
      );
      if (profile) itemIds = profile.checklist_item_ids;
    }
  }

  const items = itemIds
    ? await tdb.all<MlrChecklistItemRow>(
        `SELECT ${ITEM_COLUMNS} FROM mlr_checklist_items WHERE is_active = 1 AND id = ANY(?) ORDER BY item_number`,
        [itemIds],
      )
    : await listChecklistItems(tdb);

  const results = await tdb.all<MlrCheckResultRow & { checklist_item_id: number }>(
    `SELECT r.checklist_item_id, r.status, r.checked_by, u.name AS checked_by_name, r.checked_at, r.notes, r.evidence, r.ai_suggestion,
            r.ai_status, r.ai_evidence, r.ai_review_run_id
       FROM mlr_check_results r
       LEFT JOIN users u ON u.id = r.checked_by
      WHERE r.document_id = ?`,
    [documentId],
  );
  const byItemId = new Map(results.map((r) => [r.checklist_item_id, r]));

  return items.map((item) => ({
    ...item,
    result: byItemId.get(item.id) ?? {
      checklist_item_id: item.id, status: "not_checked", checked_by: null, checked_at: null,
      notes: null, evidence: null, ai_suggestion: null,
      ai_status: null, ai_evidence: null, ai_review_run_id: null,
    },
  }));
}

export async function updateCheckResult(
  tdb: TenantDb,
  documentId: number,
  itemId: number,
  args: { status: MlrCheckResultRow["status"]; notes?: string; reviewerArea?: string; checkedBy: number },
): Promise<void> {
  await tdb.run(
    `INSERT INTO mlr_check_results (document_id, checklist_item_id, status, checked_by, checked_at, reviewer_area, notes)
     VALUES (?, ?, ?, ?, now(), ?, ?)
     ON CONFLICT (tenant_id, document_id, checklist_item_id) DO UPDATE SET
       status = excluded.status, checked_by = excluded.checked_by, checked_at = excluded.checked_at,
       reviewer_area = excluded.reviewer_area, notes = excluded.notes, updated_at = now()`,
    [documentId, itemId, args.status, args.checkedBy, args.reviewerArea ?? null, args.notes ?? null],
  );
}

export async function bulkUpdateCheckResults(
  tdb: TenantDb,
  documentId: number,
  checks: { itemId: number; status: MlrCheckResultRow["status"]; notes?: string }[],
  checkedBy: number,
): Promise<void> {
  for (const c of checks) {
    await updateCheckResult(tdb, documentId, c.itemId, { status: c.status, notes: c.notes, checkedBy });
  }
}

export interface MlrSummary {
  total_applicable: number;
  checked: number;
  passed: number;
  failed: number;
  na: number;
  waived: number;
  not_checked: number;
  by_area: Record<string, { total: number; checked: number; passed: number; failed: number }>;
}

export async function getMlrSummary(tdb: TenantDb, documentId: number): Promise<MlrSummary> {
  const entries = await getChecklistForDocument(tdb, documentId);
  const summary: MlrSummary = {
    total_applicable: entries.length, checked: 0, passed: 0, failed: 0, na: 0, waived: 0, not_checked: 0,
    by_area: {},
  };
  for (const e of entries) {
    const area = summary.by_area[e.review_area] ?? { total: 0, checked: 0, passed: 0, failed: 0 };
    area.total++;
    if (e.result.status !== "not_checked") { summary.checked++; area.checked++; }
    if (e.result.status === "pass") { summary.passed++; area.passed++; }
    else if (e.result.status === "fail") { summary.failed++; area.failed++; }
    else if (e.result.status === "na") summary.na++;
    else if (e.result.status === "waived") summary.waived++;
    else summary.not_checked++;
    summary.by_area[e.review_area] = area;
  }
  return summary;
}

// CMS-289 MLR compliance gate. A stage with requires_mlr_checklist_complete
// refuses a forward move out of it while any item in its review areas is
// still not_checked. The areas are the stage's own review flags; a stage
// with none set covers every area. Returns the areas with unchecked items,
// empty when the gate is satisfied.
export async function mlrGateUnchecked(
  tdb: TenantDb,
  documentId: number,
  stage: { is_medical_review: number; is_legal_review: number; is_regulatory_review: number },
): Promise<{ area: string; unchecked: number }[]> {
  const flagged = [
    stage.is_medical_review === 1 && "Medical",
    stage.is_legal_review === 1 && "Legal",
    stage.is_regulatory_review === 1 && "Regulatory",
  ].filter(Boolean) as string[];
  const { by_area } = await getMlrSummary(tdb, documentId);
  return Object.entries(by_area)
    .filter(([area]) => flagged.length === 0 || flagged.includes(area))
    .map(([area, a]) => ({ area, unchecked: a.total - a.checked }))
    .filter((a) => a.unchecked > 0);
}

export function mlrGateMessage(open: { area: string; unchecked: number }[]): string {
  return `MLR checklist incomplete: ${open.map((a) => `${a.area} ${a.unchecked} unchecked`).join(", ")}. ` +
    "Complete these items on the MLR Checklist tab before moving the document on.";
}

// A very small "rule-based pre-check": RULE-BASED items (no ground-truth
// lookup needed) that are still not_checked get an AI-suggestion note
// pointing the reviewer at what to look for. This does NOT set a status —
// only a human check (pass/fail/na/waived) counts toward the summary. A
// real rule engine (parsing the design_instance's canvas text against each
// rule) is future work; this keeps the "Run AI Pre-Check" affordance real
// without overclaiming automated compliance determination.
export async function runRuleBasedPreCheck(tdb: TenantDb, documentId: number): Promise<number> {
  const entries = await getChecklistForDocument(tdb, documentId);
  let suggested = 0;
  for (const e of entries) {
    if (e.validation_type !== "RULE-BASED" || e.result.status !== "not_checked") continue;
    await tdb.run(
      `INSERT INTO mlr_check_results (document_id, checklist_item_id, ai_suggestion)
       VALUES (?, ?, ?)
       ON CONFLICT (tenant_id, document_id, checklist_item_id) DO UPDATE SET ai_suggestion = excluded.ai_suggestion`,
      [documentId, e.id, `Rule-based check — review manually: ${e.checklist_item}`],
    );
    suggested++;
  }
  return suggested;
}
