import { Router, type IRouter, type Request, type Response } from "express";
import { withTransaction } from "../../db/pg/index";
import { getTenantDb } from "../../db/pg/tenantDb";
import {
  ALL_CONDITION_FIELDS,
  CONDITION_FIELDS,
  CONDITION_OPERATORS,
  validateConditions,
} from "../../services/workflow/condition-evaluator";

const router: IRouter = Router();

/**
 * F7 — the vocabulary the routing-condition editor offers. Served from the
 * evaluator's own constants so the picker can never drift from what the
 * evaluator actually understands.
 */
router.get("/condition-vocabulary", (_req: Request, res: Response) => {
  res.json({
    groups: CONDITION_FIELDS,
    fields: ALL_CONDITION_FIELDS,
    operators: CONDITION_OPERATORS,
  });
});

const ACTION_TYPES = new Set(["forward", "send_back", "withdraw", "re_open", "escalate"]);
// `parallel_reviewer` (migration 048) designates a role as a MANDATORY
// approver at a stage whose parallel_approvers_required > 1. It is a separate
// action on purpose: `transition` means "may act here" and is granted broadly,
// so reusing it would conscript admin/coordinator roles into required
// Medical + Legal + Regulatory sign-off gates.
const PERMISSION_ACTIONS = new Set([
  "view", "transition", "approve", "esign", "add_comment", "parallel_reviewer",
]);

function kebab(s: string): string {
  return s.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function safeJson<T>(s: string | null | undefined, fb: T): T {
  if (s == null || s === "") return fb;
  try { return JSON.parse(s) as T; } catch { return fb; }
}

// ============================================================================
// Designer undo/redo history
//
// Every successful mutating request against /:id/... captures a full snapshot
// of the lifecycle graph (stages + transitions + stage_permissions) taken
// BEFORE the change, pushed onto a per-lifecycle undo stack (new actions clear
// the redo stack). POST /:id/undo and /:id/redo restore snapshots with the
// classic two-stack model via differential UPDATE/INSERT/DELETE (pinned
// document-referenced rows are never wiped). Active vs inactive is irrelevant
// for designer history — only document FK pins block destructive restores.
// ============================================================================

type TDb = NonNullable<Request["tenantDb"]>;

const HISTORY_LIMIT = 50;
// publish/clone/undo/redo/history are not graph edits (or are the history
// mechanism itself) — never snapshot them.
const HISTORY_EXCLUDE = /\/(undo|redo|history|publish|clone)$/;

interface GraphSnapshot {
  stages: Array<Record<string, unknown>>;
  transitions: Array<Record<string, unknown>>;
  permissions: Array<Record<string, unknown>>;
  esign_meanings?: Array<Record<string, unknown>>;
}

async function takeGraphSnapshot(tdb: TDb, lcId: number): Promise<string> {
  const stages = await tdb.all<Record<string, unknown>>(
    "SELECT * FROM stages WHERE lifecycle_id = ? ORDER BY id", [lcId],
  );
  const transitions = await tdb.all<Record<string, unknown>>(
    "SELECT * FROM transitions WHERE lifecycle_id = ? ORDER BY id", [lcId],
  );
  const permissions = await tdb.all<Record<string, unknown>>(
    `SELECT sp.id, sp.tenant_id, sp.stage_id, sp.role_id, sp.action, sp.allowed, sp.created_at
     FROM stage_permissions sp
     JOIN stages s ON s.id = sp.stage_id
     WHERE s.lifecycle_id = ?
     ORDER BY sp.id`,
    [lcId],
  );
  const esignMeanings = await tdb.all<Record<string, unknown>>(
    `SELECT sm.id, sm.tenant_id, sm.stage_id, sm.meaning_id, sm.sort_order
     FROM stage_esignature_meanings sm
     JOIN stages s ON s.id = sm.stage_id
     WHERE s.lifecycle_id = ?
     ORDER BY sm.id`,
    [lcId],
  );
  return JSON.stringify({ stages, transitions, permissions, esign_meanings: esignMeanings });
}

/** Short human summary of restoring `targetJson` over `currentJson` (for undo/redo toasts). */
function diffGraphStages(
  curStages: Map<number, Record<string, unknown>>,
  tgtStages: Map<number, Record<string, unknown>>,
): string[] {
  const parts: string[] = [];
  for (const [id, stage] of tgtStages) {
    if (!curStages.has(id)) parts.push(`restored stage “${String(stage.name ?? id)}”`);
  }
  for (const [id, stage] of curStages) {
    if (!tgtStages.has(id)) parts.push(`removed stage “${String(stage.name ?? id)}”`);
  }
  for (const [id, tgt] of tgtStages) {
    const cur = curStages.get(id);
    if (!cur) continue;
    const curName = String(cur.name ?? "");
    const tgtName = String(tgt.name ?? "");
    if (curName !== tgtName) {
      parts.push(`renamed stage “${curName}” → “${tgtName}”`);
      continue;
    }
    const layoutOnly =
      Number(cur.layout_x) !== Number(tgt.layout_x) ||
      Number(cur.layout_y) !== Number(tgt.layout_y);
    const { layout_x: _cx, layout_y: _cy, created_at: _cc, ...curRest } = cur;
    const { layout_x: _tx, layout_y: _ty, created_at: _tc, ...tgtRest } = tgt;
    if (JSON.stringify(curRest) !== JSON.stringify(tgtRest)) {
      parts.push(`restored settings for stage “${tgtName || id}”`);
    } else if (layoutOnly) {
      parts.push(`moved stage “${tgtName || id}”`);
    }
  }
  return parts;
}

function diffGraphTransitions(
  curTrans: Map<number, Record<string, unknown>>,
  tgtTrans: Map<number, Record<string, unknown>>,
): string[] {
  const parts: string[] = [];
  for (const [id, tr] of tgtTrans) {
    if (!curTrans.has(id)) parts.push(`restored transition “${String(tr.action_label ?? id)}”`);
  }
  for (const [id, tr] of curTrans) {
    if (!tgtTrans.has(id)) parts.push(`removed transition “${String(tr.action_label ?? id)}”`);
  }
  for (const [id, tgt] of tgtTrans) {
    const cur = curTrans.get(id);
    if (!cur) continue;
    if (JSON.stringify(cur) !== JSON.stringify(tgt)) {
      parts.push(`restored transition “${String(tgt.action_label ?? id)}”`);
    }
  }
  return parts;
}

function formatGraphRestoreSummary(parts: string[]): string {
  if (parts.length === 1) return parts[0]!;
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts[0]} and ${parts.length - 1} more changes`;
}

function summarizeGraphRestore(currentJson: string, targetJson: string): string {
  const current = JSON.parse(currentJson) as GraphSnapshot;
  const target = JSON.parse(targetJson) as GraphSnapshot;

  const curStages = new Map(current.stages.map((s) => [Number(s.id), s]));
  const tgtStages = new Map(target.stages.map((s) => [Number(s.id), s]));
  const curTrans = new Map(current.transitions.map((t) => [Number(t.id), t]));
  const tgtTrans = new Map(target.transitions.map((t) => [Number(t.id), t]));

  const parts = [
    ...diffGraphStages(curStages, tgtStages),
    ...diffGraphTransitions(curTrans, tgtTrans),
  ];

  if (parts.length === 0) {
    if (JSON.stringify(current.permissions ?? []) !== JSON.stringify(target.permissions ?? [])) {
      return "restored stage permissions";
    }
    if (JSON.stringify(current.esign_meanings ?? []) !== JSON.stringify(target.esign_meanings ?? [])) {
      return "restored e-signature settings";
    }
    return "workflow updated";
  }
  return formatGraphRestoreSummary(parts);
}

// Re-insert snapshot rows with their ORIGINAL ids so documents / FKs that
// reference restored stages keep working. Postgres IDENTITY columns reject
// explicit ids unless OVERRIDING SYSTEM VALUE is used. node-sql-parser (used
// by tenantDb) does not accept that clause, so we insert via .raw and inject
// tenant_id ourselves.
async function insertSnapshotRow(
  tdb: TDb,
  tenantId: number,
  table: string,
  row: Record<string, unknown>,
): Promise<void> {
  const cols = Object.keys(row).filter((c) => c !== "tenant_id");
  const allCols = [...cols, "tenant_id"];
  await tdb.raw.run(
    `INSERT INTO ${table} (${allCols.join(", ")}) OVERRIDING SYSTEM VALUE VALUES (${allCols.map(() => "?").join(", ")})`,
    [...cols.map((c) => row[c] as string | number | boolean | null), tenantId],
  );
}

async function updateSnapshotRow(
  tdb: TDb,
  table: string,
  row: Record<string, unknown>,
): Promise<void> {
  const id = Number(row.id);
  const cols = Object.keys(row).filter((c) => c !== "tenant_id" && c !== "id");
  if (!Number.isFinite(id) || cols.length === 0) return;
  const setClause = cols.map((c) => `${c} = ?`).join(", ");
  await tdb.run(
    `UPDATE ${table} SET ${setClause} WHERE id = ?`,
    [...cols.map((c) => row[c] as string | number | boolean | null), id],
  );
}

/** Keep identity sequences ahead of any explicitly restored ids. */
async function advanceIdentitySequence(tdb: TDb, table: string): Promise<void> {
  await tdb.raw.run(
    `SELECT setval(
       pg_get_serial_sequence(?, 'id'),
       (SELECT COALESCE(MAX(id), 1) FROM ${table}),
       true
     )`,
    [`public.${table}`],
  );
}

class GraphRestoreConflict extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GraphRestoreConflict";
  }
}

async function isStagePinned(tdb: TDb, stageId: number): Promise<string | null> {
  const docsOnStage = await tdb.get<{ c: number }>(
    "SELECT COUNT(*) AS c FROM documents WHERE current_stage_id = ?", [stageId],
  );
  const onStage = Number(docsOnStage?.c ?? 0);
  if (onStage > 0) {
    return onStage === 1
      ? "1 document is currently on this stage"
      : `${onStage} documents are currently on this stage`;
  }
  const hist = await tdb.get<{ c: number }>(
    `SELECT COUNT(*) AS c FROM document_transitions
      WHERE from_stage_id = ? OR to_stage_id = ?
         OR transition_id IN (
              SELECT id FROM transitions WHERE from_stage_id = ? OR to_stage_id = ?
            )`,
    [stageId, stageId, stageId, stageId],
  );
  const histCount = Number(hist?.c ?? 0);
  if (histCount > 0) {
    return histCount === 1
      ? "it appears in document transition history (1 record)"
      : `it appears in document transition history (${histCount} records)`;
  }
  const tpl = await tdb.get<{ c: number }>(
    "SELECT COUNT(*) AS c FROM approval_code_templates WHERE triggering_stage_id = ?",
    [stageId],
  );
  if (Number(tpl?.c ?? 0) > 0) {
    return "it is linked to an approval code template";
  }
  return null;
}

async function isTransitionPinned(tdb: TDb, transitionId: number): Promise<string | null> {
  const used = await tdb.get<{ c: number }>(
    "SELECT COUNT(*) AS c FROM document_transitions WHERE transition_id = ?", [transitionId],
  );
  const usedCount = Number(used?.c ?? 0);
  if (usedCount > 0) {
    return usedCount === 1
      ? "1 document has already used this transition"
      : `${usedCount} documents have already used this transition`;
  }
  return null;
}

/**
 * Restore a designer snapshot without wipe+reinsert.
 *
 * Active/inactive does not matter here — only document FK pins do. Rows that
 * still exist are UPDATEd in place (so docs sitting on those stages stay
 * valid). Rows removed by the snapshot are deleted only when unpinned; rows
 * added by the snapshot are INSERTed with their original ids.
 */
// Children first — drop rows absent from the snapshot.
async function deleteGraphRowsAbsentFromSnapshot(
  tdb: TDb,
  lcId: number,
  snapStageIds: Set<number>,
  snapTransIds: Set<number>,
  snapPermIds: Set<number>,
  snapEsignIds: Set<number>,
): Promise<void> {
  const currentEsign = await tdb.all<{ id: number }>(
    `SELECT sm.id FROM stage_esignature_meanings sm
     JOIN stages s ON s.id = sm.stage_id
     WHERE s.lifecycle_id = ?`,
    [lcId],
  );
  const currentPerms = await tdb.all<{ id: number }>(
    `SELECT sp.id FROM stage_permissions sp
     JOIN stages s ON s.id = sp.stage_id
     WHERE s.lifecycle_id = ?`,
    [lcId],
  );
  const currentTransitions = await tdb.all<{ id: number }>(
    "SELECT id FROM transitions WHERE lifecycle_id = ?", [lcId],
  );
  const currentStages = await tdb.all<{ id: number; name: string }>(
    "SELECT id, name FROM stages WHERE lifecycle_id = ?", [lcId],
  );

  for (const { id } of currentEsign) {
    if (!snapEsignIds.has(id)) {
      await tdb.run("DELETE FROM stage_esignature_meanings WHERE id = ?", [id]);
    }
  }
  for (const { id } of currentPerms) {
    if (!snapPermIds.has(id)) {
      await tdb.run("DELETE FROM stage_permissions WHERE id = ?", [id]);
    }
  }
  for (const { id } of currentTransitions) {
    if (!snapTransIds.has(id)) {
      const reason = await isTransitionPinned(tdb, id);
      if (reason) {
        throw new GraphRestoreConflict(
          `Cannot undo/redo — transition cannot be removed (${reason}). Clone the workflow to redesign it safely.`,
        );
      }
      await tdb.run("DELETE FROM transitions WHERE id = ? AND lifecycle_id = ?", [id, lcId]);
    }
  }
  for (const stage of currentStages) {
    if (!snapStageIds.has(stage.id)) {
      const reason = await isStagePinned(tdb, stage.id);
      if (reason) {
        throw new GraphRestoreConflict(
          `Cannot undo/redo — stage “${stage.name}” cannot be removed (${reason}). Clone the workflow to redesign it safely.`,
        );
      }
      await tdb.run("DELETE FROM stage_permissions WHERE stage_id = ?", [stage.id]);
      await tdb.run("DELETE FROM stage_esignature_meanings WHERE stage_id = ?", [stage.id]);
      await tdb.run(
        "DELETE FROM transitions WHERE from_stage_id = ? OR to_stage_id = ?",
        [stage.id, stage.id],
      );
      await tdb.run("DELETE FROM stages WHERE id = ? AND lifecycle_id = ?", [stage.id, lcId]);
    }
  }
}

// Upsert parents before children that FK to them.
async function upsertGraphRowsFromSnapshot(
  tdb: TDb,
  tenantId: number,
  lcId: number,
  snapStages: Array<Record<string, unknown>>,
  snapTransitions: Array<Record<string, unknown>>,
  snapPerms: Array<Record<string, unknown>>,
  snapEsign: Array<Record<string, unknown>>,
): Promise<void> {
  const stageIdsNow = new Set(
    (await tdb.all<{ id: number }>("SELECT id FROM stages WHERE lifecycle_id = ?", [lcId]))
      .map((r) => r.id),
  );
  for (const row of snapStages) {
    const id = Number(row.id);
    if (stageIdsNow.has(id)) await updateSnapshotRow(tdb, "stages", row);
    else {
      await insertSnapshotRow(tdb, tenantId, "stages", row);
      stageIdsNow.add(id);
    }
  }

  const transIdsNow = new Set(
    (await tdb.all<{ id: number }>("SELECT id FROM transitions WHERE lifecycle_id = ?", [lcId]))
      .map((r) => r.id),
  );
  for (const row of snapTransitions) {
    const id = Number(row.id);
    if (transIdsNow.has(id)) await updateSnapshotRow(tdb, "transitions", row);
    else {
      await insertSnapshotRow(tdb, tenantId, "transitions", row);
      transIdsNow.add(id);
    }
  }

  const permIdsNow = new Set(
    (await tdb.all<{ id: number }>(
      `SELECT sp.id FROM stage_permissions sp
       JOIN stages s ON s.id = sp.stage_id
       WHERE s.lifecycle_id = ?`,
      [lcId],
    )).map((r) => r.id),
  );
  for (const row of snapPerms) {
    const id = Number(row.id);
    if (permIdsNow.has(id)) await updateSnapshotRow(tdb, "stage_permissions", row);
    else {
      await insertSnapshotRow(tdb, tenantId, "stage_permissions", row);
      permIdsNow.add(id);
    }
  }

  const esignIdsNow = new Set(
    (await tdb.all<{ id: number }>(
      `SELECT sm.id FROM stage_esignature_meanings sm
       JOIN stages s ON s.id = sm.stage_id
       WHERE s.lifecycle_id = ?`,
      [lcId],
    )).map((r) => r.id),
  );
  for (const row of snapEsign) {
    const id = Number(row.id);
    if (esignIdsNow.has(id)) await updateSnapshotRow(tdb, "stage_esignature_meanings", row);
    else {
      await insertSnapshotRow(tdb, tenantId, "stage_esignature_meanings", row);
      esignIdsNow.add(id);
    }
  }
}

async function restoreGraphSnapshot(
  tdb: TDb,
  tenantId: number,
  lcId: number,
  snapshotJson: string,
): Promise<void> {
  const snap = JSON.parse(snapshotJson) as GraphSnapshot;
  const snapStages = snap.stages ?? [];
  const snapTransitions = snap.transitions ?? [];
  const snapPerms = snap.permissions ?? [];
  const snapEsign = snap.esign_meanings ?? [];

  const snapStageIds = new Set(snapStages.map((r) => Number(r.id)));
  const snapTransIds = new Set(snapTransitions.map((r) => Number(r.id)));
  const snapPermIds = new Set(snapPerms.map((r) => Number(r.id)));
  const snapEsignIds = new Set(snapEsign.map((r) => Number(r.id)));

  await deleteGraphRowsAbsentFromSnapshot(tdb, lcId, snapStageIds, snapTransIds, snapPermIds, snapEsignIds);
  await upsertGraphRowsFromSnapshot(tdb, tenantId, lcId, snapStages, snapTransitions, snapPerms, snapEsign);

  for (const table of ["stages", "transitions", "stage_permissions", "stage_esignature_meanings"] as const) {
    await advanceIdentitySequence(tdb, table);
  }
}

/** Documents (or their transition history) that pin stages/transitions in place. */
interface LifecycleUsage {
  documentCount: number;
  transitionHistoryCount: number;
}

async function getLifecycleUsage(tdb: TDb, lcId: number): Promise<LifecycleUsage> {
  const docs = await tdb.get<{ c: number }>(
    "SELECT COUNT(*) AS c FROM documents WHERE lifecycle_id = ?", [lcId],
  );
  const hist = await tdb.get<{ c: number }>(
    `SELECT COUNT(*) AS c
       FROM document_transitions dt
       JOIN transitions t ON t.id = dt.transition_id
      WHERE t.lifecycle_id = ?`,
    [lcId],
  );
  return {
    documentCount: Number(docs?.c ?? 0),
    transitionHistoryCount: Number(hist?.c ?? 0),
  };
}

function isLifecycleInUse(u: LifecycleUsage): boolean {
  return u.documentCount > 0 || u.transitionHistoryCount > 0;
}

function workflowInUseDetail(u: LifecycleUsage, action: string): string {
  const parts: string[] = [];
  if (u.documentCount > 0) {
    parts.push(`${u.documentCount} document${u.documentCount === 1 ? "" : "s"}`);
  }
  if (u.transitionHistoryCount > 0) {
    parts.push(`transition history (${u.transitionHistoryCount} record${u.transitionHistoryCount === 1 ? "" : "s"})`);
  }
  const usedBy = parts.join(" and ");
  return `This workflow is already in use by ${usedBy}. ${action} Clone the workflow to redesign it safely.`;
}

function respondWorkflowInUse(res: Response, u: LifecycleUsage, action: string): void {
  res.status(409).json({
    error: "workflow_in_use",
    detail: workflowInUseDetail(u, action),
    document_count: u.documentCount,
    transition_history_count: u.transitionHistoryCount,
  });
}

function isFkRestrictError(e: unknown): boolean {
  const code = (e as { code?: string } | null)?.code;
  // 23503 = foreign_key_violation, 23001 = restrict_violation
  return code === "23503" || code === "23001";
}

// Snapshot middleware — MUST be registered before the mutating routes below.
router.use(async (req: Request, res: Response, next) => {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) { next(); return; }
  const m = /^\/(\d+)(\/|$)/.exec(req.path);
  if (!m || HISTORY_EXCLUDE.test(req.path)) { next(); return; }
  // Whole-lifecycle delete is not undoable (the lifecycle row itself is gone).
  if (req.method === "DELETE" && /^\/\d+$/.test(req.path)) { next(); return; }
  const lcId = Number(m[1]);
  const tdb = req.tenantDb!;
  const exists = await tdb.get<{ id: number }>("SELECT id FROM lifecycles WHERE id = ?", [lcId]);
  if (!exists) { next(); return; }
  const before = await takeGraphSnapshot(tdb, lcId);
  // Wrap res.json instead of listening for 'finish': the history push happens
  // right before the response is actually sent, so it stays right next to the
  // mutation even though both sides are now async.
  let pushed = false;
  const origJson = res.json.bind(res);
  res.json = ((body: unknown) => {
    if (!pushed && res.statusCode < 400) {
      pushed = true;
      (async () => {
        try {
          const after = await takeGraphSnapshot(tdb, lcId);
          if (after !== before) {
            await tdb.run(
              "DELETE FROM lifecycle_designer_history WHERE lifecycle_id = ? AND kind = 'redo'",
              [lcId],
            );
            await tdb.run(
              "INSERT INTO lifecycle_designer_history (lifecycle_id, kind, snapshot_json) VALUES (?, 'undo', ?)",
              [lcId, before],
            );
            await tdb.run(
              `DELETE FROM lifecycle_designer_history
               WHERE lifecycle_id = ? AND kind = 'undo'
                 AND id NOT IN (SELECT id FROM lifecycle_designer_history
                                WHERE lifecycle_id = ? AND kind = 'undo'
                                ORDER BY id DESC LIMIT ${HISTORY_LIMIT})`,
              [lcId, lcId],
            );
          }
        } catch {
          // history capture is best-effort — never break the actual request
        } finally {
          origJson(body);
        }
      })();
      return res;
    }
    return origJson(body);
  }) as Response["json"];
  next();
});

// ============================================================================
// Lifecycles
// ============================================================================

interface LifecycleRow {
  id: number;
  tenant_id: number;
  /** NULL for a CRM Email workflow (migration 171). */
  object_type_id: number | null;
  /** document (attached to a content type) or crm_email (the Approved Email review). */
  applies_to: "document" | "crm_email";
  name: string;
  slug: string;
  version: number;
  is_active: number;
  applies_to_conditions_json: string | null;
  default_sla_days: number;
  created_at: string;
}

/** Returns true if the authenticated user has the configure_lifecycle_sla permission. */
async function hasSlaPermission(req: Request): Promise<boolean> {
  const userId = (req.session as { userId?: number }).userId;
  if (!userId) return false;
  const row = await req.tenantDb!.get<{ c: number }>(
    `SELECT COUNT(*) AS c
     FROM role_permissions rp
     JOIN user_roles ur ON ur.role_id = rp.role_id
     WHERE ur.user_id = ? AND rp.permission_key = 'configure_lifecycle_sla'`,
    [userId],
  );
  return (row?.c ?? 0) > 0;
}

const LC_SELECT = "SELECT id, tenant_id, object_type_id, applies_to, name, slug, version, is_active, applies_to_conditions_json, default_sla_days, created_at FROM lifecycles";

router.get("/", async (req: Request, res: Response) => {
  const rows = await req.tenantDb!.all<LifecycleRow & { object_type_name: string; stage_count: number; transition_count: number }>(
    `SELECT lc.id, lc.tenant_id, lc.object_type_id, lc.applies_to, lc.name, lc.slug, lc.version, lc.is_active,
            lc.applies_to_conditions_json, lc.default_sla_days, lc.created_at,
            ot.name AS object_type_name,
            (SELECT COUNT(*) FROM stages s WHERE s.lifecycle_id = lc.id) AS stage_count,
            (SELECT COUNT(*) FROM transitions t WHERE t.lifecycle_id = lc.id) AS transition_count
     FROM lifecycles lc
     LEFT JOIN object_types ot ON ot.id = lc.object_type_id
     ORDER BY lc.name, lc.version DESC`,
  );
  const stages = await req.tenantDb!.all<{ id: number; lifecycle_id: number; name: string; slug: string; order_index: number }>(
    `SELECT id, lifecycle_id, name, slug, order_index FROM stages ORDER BY lifecycle_id, order_index, id`,
  );
  const byLc = new Map<number, Array<{ id: number; lifecycle_id: number; name: string; slug: string; order_index: number }>>();
  for (const s of stages) {
    const arr = byLc.get(s.lifecycle_id) ?? [];
    arr.push(s);
    byLc.set(s.lifecycle_id, arr);
  }
  res.json(rows.map((r) => ({ ...r, is_active: !!r.is_active, stages: byLc.get(r.id) ?? [] })));
});

router.get("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const lc = await req.tenantDb!.get<LifecycleRow>(`${LC_SELECT} WHERE id = ?`, [id]);
  if (!lc) { res.status(404).json({ error: "not_found" }); return; }
  const stages = await req.tenantDb!.all<StageRow>(`${STAGE_SELECT} WHERE lifecycle_id = ? ORDER BY order_index, id`, [id]);
  const transitions = await req.tenantDb!.all<TransitionRow>(`${TR_SELECT} WHERE lifecycle_id = ? ORDER BY id`, [id]);
  const permissions = await req.tenantDb!.all<PermRow>(
    `SELECT sp.id, sp.tenant_id, sp.stage_id, sp.role_id, sp.action, sp.allowed, sp.created_at
     FROM stage_permissions sp
     JOIN stages s ON s.id = sp.stage_id
     WHERE s.lifecycle_id = ?`,
    [id],
  );
  res.json({
    ...lc,
    is_active: !!lc.is_active,
    can_configure_sla: await hasSlaPermission(req),
    stages: stages.map(parseStage),
    transitions: transitions.map(parseTransition),
    permissions: permissions.map((p) => ({ ...p, allowed: !!p.allowed })),
  });
});

router.post("/", async (req: Request, res: Response) => {
  const { name, object_type_id, slug, version = 1, applies_to_conditions_json = null } = req.body ?? {};
  if (!name || typeof name !== "string" || !name.trim()) {
    res.status(400).json({ error: "name is required" }); return;
  }
  // Migration 182: Approved Email templates are reviewed by the DOCUMENT workflow of their content type, so a
  // separate "CRM Email" workflow can no longer be created (rows of that kind from migration 171 stay readable).
  if ((req.body ?? {}).applies_to === "crm_email") {
    res.status(400).json({
      error: "crm_email_workflows_retired",
      message: "Email templates are reviewed by the document workflow of their content type. Create or edit that workflow instead.",
    });
    return;
  }
  const appliesTo = "document" as "document" | "crm_email";
  let otId: number | null = null;
  if (appliesTo === "document" || (object_type_id != null && object_type_id !== "")) {
    otId = Number(object_type_id);
    if (!Number.isFinite(otId)) { res.status(400).json({ error: "object_type_id is required" }); return; }
    const ot = await req.tenantDb!.get<{ id: number }>("SELECT id FROM object_types WHERE id = ?", [otId]);
    if (!ot) { res.status(400).json({ error: "object_type_id does not exist for this tenant" }); return; }
  }

  const finalSlug = (typeof slug === "string" && slug.trim()) ? kebab(slug) : kebab(name);
  if (!finalSlug) { res.status(400).json({ error: "slug could not be generated" }); return; }
  const v = Math.max(1, Number(version) || 1);

  const conflict = appliesTo === "crm_email"
    ? await req.tenantDb!.get<{ id: number }>(`${LC_SELECT} WHERE applies_to = 'crm_email' AND slug = ? AND version = ?`, [finalSlug, v])
    : await req.tenantDb!.get<{ id: number }>(`${LC_SELECT} WHERE object_type_id = ? AND slug = ? AND version = ?`, [otId, finalSlug, v]);
  if (conflict) { res.status(409).json({ error: "lifecycle with this slug+version already exists" }); return; }

  const result = await req.tenantDb!.run(
    "INSERT INTO lifecycles (object_type_id, applies_to, name, slug, version, is_active, applies_to_conditions_json, default_sla_days) VALUES (?, ?, ?, ?, ?, 0, ?, 3)",
    [otId, appliesTo, name.trim(), finalSlug, v, applies_to_conditions_json == null ? null : String(applies_to_conditions_json)],
  );
  const row = await req.tenantDb!.get<LifecycleRow>(`${LC_SELECT} WHERE id = ?`, [result.lastInsertRowid]);
  res.status(201).json({ ...row!, is_active: !!row!.is_active });
});

router.put("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<LifecycleRow>(`${LC_SELECT} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const body = req.body ?? {};
  const { name, slug, applies_to_conditions_json = existing.applies_to_conditions_json } = body;
  if (!name || typeof name !== "string" || !name.trim()) {
    res.status(400).json({ error: "name is required" }); return;
  }
  // default_sla_days must be changed via PATCH /:id/sla (requires configure_lifecycle_sla).
  // Return 403 rather than silently ignoring so callers know the field is protected.
  if (body.default_sla_days !== undefined && !(await hasSlaPermission(req))) {
    res.status(403).json({ error: "configure_lifecycle_sla permission required to change default_sla_days" }); return;
  }
  // F7 — applies_to_conditions_json is now evaluated at document creation, so
  // it is validated here for the same reason a transition's conditions are.
  if (applies_to_conditions_json != null && String(applies_to_conditions_json).trim() !== "") {
    const check = validateConditions(applies_to_conditions_json);
    if (!check.ok) {
      res.status(400).json({ error: "invalid_applies_to_conditions_json", detail: check.error });
      return;
    }
  }
  const newSlug = (typeof slug === "string" && slug.trim()) ? kebab(slug) : existing.slug;
  if (newSlug !== existing.slug) {
    const conflict = await req.tenantDb!.get<{ id: number }>(
      `${LC_SELECT} WHERE object_type_id = ? AND slug = ? AND version = ? AND id != ?`,
      [existing.object_type_id, newSlug, existing.version, id],
    );
    if (conflict) { res.status(409).json({ error: "lifecycle with this slug+version already exists" }); return; }
  }

  await req.tenantDb!.run(
    "UPDATE lifecycles SET name = ?, slug = ?, applies_to_conditions_json = ? WHERE id = ?",
    [name.trim(), newSlug, applies_to_conditions_json == null ? null : String(applies_to_conditions_json), id],
  );
  const row = await req.tenantDb!.get<LifecycleRow>(`${LC_SELECT} WHERE id = ?`, [id]);
  res.json({ ...row!, is_active: !!row!.is_active });
});

router.delete("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<LifecycleRow>(`${LC_SELECT} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  if (existing.is_active) {
    res.status(409).json({
      error: "workflow_active",
      detail: "Cannot delete an active workflow. Deactivate it first.",
    });
    return;
  }
  const usage = await getLifecycleUsage(req.tenantDb!, id);
  if (isLifecycleInUse(usage)) {
    respondWorkflowInUse(res, usage, "It cannot be deleted while documents still reference it.");
    return;
  }

  // Explicit child cleanup first, same as before (now inside a real tx).
  try {
    await withTransaction(async (tx) => {
      const tdb = getTenantDb(tx, req.tenantId!);
      await tdb.run(
        `DELETE FROM stage_permissions WHERE stage_id IN (SELECT id FROM stages WHERE lifecycle_id = ?)`,
        [id],
      );
      await tdb.run(
        `DELETE FROM stage_esignature_meanings WHERE stage_id IN (SELECT id FROM stages WHERE lifecycle_id = ?)`,
        [id],
      );
      await tdb.run("DELETE FROM transitions WHERE lifecycle_id = ?", [id]);
      await tdb.run("DELETE FROM stages WHERE lifecycle_id = ?", [id]);
      await tdb.run("DELETE FROM lifecycles WHERE id = ?", [id]);
    });
  } catch (e) {
    if (isFkRestrictError(e)) {
      respondWorkflowInUse(
        res,
        await getLifecycleUsage(req.tenantDb!, id),
        "It cannot be deleted while documents still reference it.",
      );
      return;
    }
    throw e;
  }
  res.json({ ok: true });
});

/** Migration 182: the CRM Email workflow kind is retired; such a workflow can no longer be activated. */
function refuseRetiredCrmWorkflow(res: Response, lc: LifecycleRow): boolean {
  if (lc.applies_to !== "crm_email") return false;
  res.status(422).json({
    error: "crm_email_workflows_retired",
    message: "CRM Email workflows are retired: email templates are reviewed by the document workflow of their content type.",
  });
  return true;
}

router.post("/:id/publish", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const lc = await req.tenantDb!.get<LifecycleRow>(`${LC_SELECT} WHERE id = ?`, [id]);
  if (!lc) { res.status(404).json({ error: "not_found" }); return; }
  // Migration 172: activation is refused while the graph could not run (no linear route, a stage without a staffed role).
  if (refuseRetiredCrmWorkflow(res, lc)) return;

  await withTransaction(async (tx) => {
    const tdb = getTenantDb(tx, req.tenantId!);
    // One active workflow per kind scope: per content type for documents, one per tenant for CRM Email
    // (object_type_id is NULL there, which the old clause could never match).
    if (lc.applies_to === "crm_email") {
      // Migration 174: scoped per content type — the general workflow and each type's own coexist.
      if (lc.object_type_id == null) {
        await tdb.run("UPDATE lifecycles SET is_active = 0 WHERE applies_to = 'crm_email' AND object_type_id IS NULL AND id != ?", [id]);
      } else {
        await tdb.run("UPDATE lifecycles SET is_active = 0 WHERE applies_to = 'crm_email' AND object_type_id = ? AND id != ?", [lc.object_type_id, id]);
      }
    } else {
      await tdb.run("UPDATE lifecycles SET is_active = 0 WHERE object_type_id = ? AND id != ?", [lc.object_type_id, id]);
    }
    await tdb.run("UPDATE lifecycles SET is_active = 1 WHERE id = ?", [id]);
  });

  const row = await req.tenantDb!.get<LifecycleRow>(`${LC_SELECT} WHERE id = ?`, [id]);
  res.json({ ...row!, is_active: !!row!.is_active });
});

// PATCH /:id/status — activate or deactivate a lifecycle
router.patch("/:id/status", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const lc = await req.tenantDb!.get<LifecycleRow>(`${LC_SELECT} WHERE id = ?`, [id]);
  if (!lc) { res.status(404).json({ error: "not_found" }); return; }

  const { status } = req.body ?? {};
  if (status !== "active" && status !== "inactive") {
    res.status(400).json({ error: "status must be 'active' or 'inactive'" }); return;
  }

  if (status === "active") {
    if (refuseRetiredCrmWorkflow(res, lc)) return;
    const conflict = lc.applies_to === "crm_email"
      ? lc.object_type_id == null
        ? await req.tenantDb!.get<{ id: number; name: string }>(`${LC_SELECT} WHERE applies_to = 'crm_email' AND object_type_id IS NULL AND is_active = 1 AND id != ?`, [id])
        : await req.tenantDb!.get<{ id: number; name: string }>(`${LC_SELECT} WHERE applies_to = 'crm_email' AND object_type_id = ? AND is_active = 1 AND id != ?`, [lc.object_type_id, id])
      : await req.tenantDb!.get<{ id: number; name: string }>(`${LC_SELECT} WHERE object_type_id = ? AND is_active = 1 AND id != ?`, [lc.object_type_id, id]);
    if (conflict) {
      res.status(409).json({
        error: `Another workflow (${conflict.name}) is already active for this Content Type. Please deactivate it first.`,
        conflicting_name: conflict.name,
      });
      return;
    }
    await req.tenantDb!.run("UPDATE lifecycles SET is_active = 1 WHERE id = ?", [id]);
  } else {
    await req.tenantDb!.run("UPDATE lifecycles SET is_active = 0 WHERE id = ?", [id]);
  }

  const row = await req.tenantDb!.get<LifecycleRow>(`${LC_SELECT} WHERE id = ?`, [id]);
  res.json({ ...row!, is_active: !!row!.is_active });
});

// PATCH /:id/sla — update default_sla_days on a lifecycle
// Requires configure_lifecycle_sla permission (checked in addition to tenant admin router guard).
router.patch("/:id/sla", async (req: Request, res: Response) => {
  if (!(await hasSlaPermission(req))) {
    res.status(403).json({ error: "configure_lifecycle_sla permission required" }); return;
  }
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const lc = await req.tenantDb!.get<LifecycleRow>(`${LC_SELECT} WHERE id = ?`, [id]);
  if (!lc) { res.status(404).json({ error: "not_found" }); return; }

  const { default_sla_days } = req.body ?? {};
  if (default_sla_days === null || default_sla_days === undefined || default_sla_days === "") {
    res.status(400).json({ error: "default_sla_days is required (integer 1–30)" }); return;
  }
  const slaDays = Number(default_sla_days);
  if (!Number.isFinite(slaDays) || !Number.isInteger(slaDays) || slaDays < 1 || slaDays > 30) {
    res.status(400).json({ error: "default_sla_days must be an integer between 1 and 30" }); return;
  }

  await req.tenantDb!.run("UPDATE lifecycles SET default_sla_days = ? WHERE id = ?", [slaDays, id]);
  const row = await req.tenantDb!.get<LifecycleRow>(`${LC_SELECT} WHERE id = ?`, [id]);
  res.json({ ...row!, is_active: !!row!.is_active });
});

// PATCH /:id/stages/:stageId/sla — update sla_days/sla_warning_pct on a single stage
// Requires configure_lifecycle_sla permission.
router.patch("/:id/stages/:stageId/sla", async (req: Request, res: Response) => {
  if (!(await hasSlaPermission(req))) {
    respondStageError(
      res,
      403,
      "sla_permission_required",
      "You do not have permission to change SLA settings on this stage. Ask an admin for the “Configure lifecycle SLA” permission.",
    );
    return;
  }
  const lcId = Number(req.params.id);
  const stageId = Number(req.params.stageId);
  if (!Number.isFinite(lcId) || !Number.isFinite(stageId)) {
    respondStageError(res, 400, "invalid_id", "Invalid stage. Refresh the page and try again.");
    return;
  }
  const stage = await req.tenantDb!.get<StageRow>(`${STAGE_SELECT} WHERE id = ? AND lifecycle_id = ?`, [stageId, lcId]);
  if (!stage) {
    respondStageError(res, 404, "stage_not_found", "This stage was not found. It may have been deleted — refresh and try again.");
    return;
  }

  const { sla_days, sla_warning_pct } = req.body ?? {};
  const days = (sla_days === null || sla_days === undefined || sla_days === "")
    ? null : Number(sla_days);
  const pct = (sla_warning_pct === null || sla_warning_pct === undefined || sla_warning_pct === "")
    ? null : Number(sla_warning_pct);
  if (days !== null && (!Number.isFinite(days) || !Number.isInteger(days) || days < 1 || days > 30)) {
    respondStageError(res, 400, "invalid_sla_days", "SLA days must be a whole number between 1 and 30.");
    return;
  }
  if (pct !== null && (!Number.isFinite(pct) || pct < 1 || pct > 100)) {
    respondStageError(res, 400, "invalid_sla_warning_pct", "SLA warning percent must be between 1 and 100.");
    return;
  }

  await req.tenantDb!.run(
    "UPDATE stages SET sla_days = ?, sla_warning_pct = ? WHERE id = ?",
    [days, pct, stageId],
  );
  const updated = await req.tenantDb!.get<StageRow>(`${STAGE_SELECT} WHERE id = ?`, [stageId]);
  res.json(updated ? parseStage(updated) : { ok: true });
});

// POST /:id/clone — deep-copy a lifecycle (stages + transitions + permissions)
router.post("/:id/clone", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const src = await req.tenantDb!.get<LifecycleRow>(`${LC_SELECT} WHERE id = ?`, [id]);
  if (!src) { res.status(404).json({ error: "not_found" }); return; }

  const { name, object_type_id } = req.body ?? {};
  const newName = (typeof name === "string" && name.trim()) ? name.trim() : `${src.name} (Copy)`;
  // A clone keeps its kind (migration 171). A document clone needs a content type; a CRM Email
  // clone keeps the source's (migration 174: possibly none) unless the body names another.
  let newOtId: number | null = null;
  if (src.applies_to !== "crm_email" || object_type_id != null || src.object_type_id != null) {
    newOtId = object_type_id != null ? Number(object_type_id) : src.object_type_id;
    if (!Number.isFinite(newOtId)) { res.status(400).json({ error: "invalid object_type_id" }); return; }
    const ot = await req.tenantDb!.get<{ id: number }>("SELECT id FROM object_types WHERE id = ?", [newOtId]);
    if (!ot) { res.status(400).json({ error: "object_type_id does not exist" }); return; }
  }

  // Generate a unique slug
  let baseSlug = kebab(newName);
  if (!baseSlug) baseSlug = "lifecycle-copy";
  let finalSlug = baseSlug;
  let attempt = 0;
  while (
    src.applies_to === "crm_email"
      ? await req.tenantDb!.get<{ id: number }>(`${LC_SELECT} WHERE applies_to = 'crm_email' AND slug = ? AND version = 1`, [finalSlug])
      : await req.tenantDb!.get<{ id: number }>(`${LC_SELECT} WHERE object_type_id = ? AND slug = ? AND version = 1`, [newOtId, finalSlug])
  ) {
    attempt++;
    finalSlug = `${baseSlug}-${attempt}`;
  }

  const srcStages = await req.tenantDb!.all<StageRow>(`${STAGE_SELECT} WHERE lifecycle_id = ? ORDER BY order_index, id`, [id]);
  const srcTransitions = await req.tenantDb!.all<TransitionRow>(`${TR_SELECT} WHERE lifecycle_id = ? ORDER BY id`, [id]);
  const srcPerms = await req.tenantDb!.all<PermRow>(
    `SELECT sp.id, sp.tenant_id, sp.stage_id, sp.role_id, sp.action, sp.allowed, sp.created_at
     FROM stage_permissions sp JOIN stages s ON s.id = sp.stage_id WHERE s.lifecycle_id = ?`,
    [id],
  );

  const newLcId = await withTransaction(async (tx) => {
    const tdb = getTenantDb(tx, req.tenantId!);
    const lcResult = await tdb.run(
      "INSERT INTO lifecycles (object_type_id, applies_to, name, slug, version, is_active, applies_to_conditions_json) VALUES (?, ?, ?, ?, 1, 0, ?)",
      [newOtId, src.applies_to, newName, finalSlug, src.applies_to_conditions_json ?? null],
    );
    const lcId = Number(lcResult.lastInsertRowid);

    // Map old stage id → new stage id
    const stageIdMap = new Map<number, number>();
    for (const s of srcStages) {
      const sr = await tdb.run(
        `INSERT INTO stages (lifecycle_id, name, slug, order_index, color, icon, owner_role_id, sla_days, sla_warning_pct,
          is_medical_review, is_legal_review, is_regulatory_review, issues_approval_code, requires_esignature,
          esign_meaning_required, requires_isi_pi_link, requires_product_registration, requires_mlr_checklist_complete,
          applies_watermark, parallel_approvers_required, triggers_re_review, re_review_months,
          entry_actions_json, exit_actions_json, required_fields_json, required_attachments_json, layout_x, layout_y)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [lcId, s.name, s.slug, s.order_index, s.color, s.icon, s.owner_role_id, s.sla_days, s.sla_warning_pct,
         s.is_medical_review, s.is_legal_review, s.is_regulatory_review, s.issues_approval_code, s.requires_esignature,
         s.esign_meaning_required, s.requires_isi_pi_link, s.requires_product_registration, s.requires_mlr_checklist_complete,
         s.applies_watermark, s.parallel_approvers_required, s.triggers_re_review, s.re_review_months,
         s.entry_actions_json, s.exit_actions_json, s.required_fields_json, s.required_attachments_json, s.layout_x, s.layout_y],
      );
      stageIdMap.set(s.id, Number(sr.lastInsertRowid));
    }

    // Clone transitions using mapped stage ids
    for (const t of srcTransitions) {
      const newFrom = stageIdMap.get(t.from_stage_id);
      const newTo = stageIdMap.get(t.to_stage_id);
      if (newFrom == null || newTo == null) continue;
      await tdb.run(
        "INSERT INTO transitions (lifecycle_id, from_stage_id, to_stage_id, action_label, action_type, required_role_id, require_comment, require_esignature, conditions_json) VALUES (?,?,?,?,?,?,?,?,?)",
        [lcId, newFrom, newTo, t.action_label, t.action_type, t.required_role_id, t.require_comment, t.require_esignature, t.conditions_json],
      );
    }

    // Clone permissions using mapped stage ids
    for (const p of srcPerms) {
      const newStageId = stageIdMap.get(p.stage_id);
      if (newStageId == null) continue;
      await tdb.run(
        "INSERT INTO stage_permissions (stage_id, role_id, action, allowed) VALUES (?,?,?,?)",
        [newStageId, p.role_id, p.action, p.allowed],
      );
    }
    return lcId;
  });

  const newLc = await req.tenantDb!.get<LifecycleRow>(`${LC_SELECT} WHERE id = ?`, [newLcId]);
  res.status(201).json({ ...newLc!, is_active: false, id: newLcId });
});

// ============================================================================
// Stages
// ============================================================================

interface StageRow {
  id: number;
  tenant_id: number;
  lifecycle_id: number;
  name: string;
  slug: string;
  order_index: number;
  color: string | null;
  icon: string | null;
  owner_role_id: number | null;
  sla_days: number | null;
  sla_warning_pct: number | null;
  is_medical_review: number;
  is_legal_review: number;
  is_regulatory_review: number;
  issues_approval_code: number;
  requires_esignature: number;
  esign_meaning_required: number;
  // Roadmap #28 (migration 074): opt-in ISI/PI linkage gate for this stage.
  requires_isi_pi_link: number;
  // Roadmap #85 (migration 081): opt-in product-registration gate. Marks this
  // stage as distribution-eligible, so entering it requires the document's
  // brand to be registered in every market the document names.
  requires_product_registration: number;
  // CMS-289 (migration 167): MLR compliance gate on leaving this stage.
  requires_mlr_checklist_complete: number;
  applies_watermark: number;
  parallel_approvers_required: number;
  triggers_re_review: number;
  re_review_months: number;
  entry_actions_json: string | null;
  exit_actions_json: string | null;
  required_fields_json: string | null;
  required_attachments_json: string | null;
  layout_x: number;
  layout_y: number;
  document_state_id: number | null;
  created_at: string;
}

const STAGE_SELECT = `SELECT id, tenant_id, lifecycle_id, name, slug, order_index, color, icon,
                             owner_role_id, sla_days, sla_warning_pct,
                             is_medical_review, is_legal_review, is_regulatory_review,
                             issues_approval_code, requires_esignature, esign_meaning_required,
                             requires_isi_pi_link, requires_product_registration,
                             requires_mlr_checklist_complete,
                             applies_watermark, parallel_approvers_required,
                             triggers_re_review, re_review_months,
                             entry_actions_json, exit_actions_json,
                             required_fields_json, required_attachments_json,
                             layout_x, layout_y,
                             document_state_id,
                             created_at
                      FROM stages`;

const BOOL_FLAGS = [
  "is_medical_review", "is_legal_review", "is_regulatory_review",
  "issues_approval_code", "requires_esignature", "esign_meaning_required",
  "applies_watermark", "triggers_re_review",
  // Roadmap #28. Listed here rather than handled separately so stage create,
  // patch and read all pick it up through the existing machinery.
  "requires_isi_pi_link",
  // Roadmap #85, same reasoning — one more entry in the same list rather than
  // a special case anywhere.
  "requires_product_registration",
  // CMS-289, same list.
  "requires_mlr_checklist_complete",
] as const;

function parseStage(s: StageRow) {
  const out: Record<string, unknown> = { ...s };
  for (const k of BOOL_FLAGS) out[k] = !!s[k];
  out.entry_actions_json = safeJson(s.entry_actions_json, null);
  out.exit_actions_json = safeJson(s.exit_actions_json, null);
  out.required_fields_json = safeJson(s.required_fields_json, null);
  out.required_attachments_json = safeJson(s.required_attachments_json, null);
  return out;
}

async function lifecycleOr404(req: Request, res: Response): Promise<number | null> {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return null; }
  const lc = await req.tenantDb!.get<{ id: number }>("SELECT id FROM lifecycles WHERE id = ?", [id]);
  if (!lc) { res.status(404).json({ error: "lifecycle_not_found" }); return null; }
  return id;
}

router.get("/:id/stages", async (req: Request, res: Response) => {
  const lcId = await lifecycleOr404(req, res); if (lcId == null) return;
  const rows = await req.tenantDb!.all<StageRow>(
    `${STAGE_SELECT} WHERE lifecycle_id = ? ORDER BY order_index, id`, [lcId],
  );
  res.json(rows.map(parseStage));
});

// An approval code must always be bound to an e-signature: a stage that
// issues approval codes must itself require an e-signature so every entry
// into it captures a signature (performTransition hard-rejects otherwise).
function respondStageError(
  res: Response,
  status: number,
  code: string,
  detail: string,
): void {
  res.status(status).json({ error: code, detail });
}

function validateApprovalCodeEsigBinding(body: Record<string, unknown>, res: Response): boolean {
  if (body.issues_approval_code && !body.requires_esignature) {
    respondStageError(
      res,
      400,
      "approval_code_requires_esignature",
      "A stage that issues approval codes must also require an e-signature. Turn on “Requires e-signature” and try again.",
    );
    return false;
  }
  return true;
}

/** Stage flags are yes/no: true/false, 1/0, or left out. Anything else is a
 *  client bug, refused rather than coerced by truthiness (CMS-277). */
function validateStageFlags(body: Record<string, unknown>, res: Response): boolean {
  const bad = BOOL_FLAGS.find((k) => body[k] != null && ![true, false, 0, 1].includes(body[k] as never));
  if (!bad) return true;
  respondStageError(res, 400, "invalid_flag", `${bad} must be true or false.`);
  return false;
}

function stageBodyToColsValues(body: Record<string, unknown>, ownerRoleId: number | null): { cols: string[]; vals: unknown[] } {
  const cols: string[] = [];
  const vals: unknown[] = [];
  const push = (c: string, v: unknown) => { cols.push(c); vals.push(v); };
  push("color", typeof body.color === "string" ? body.color : "#64748B");
  push("icon", typeof body.icon === "string" ? body.icon : "Circle");
  push("owner_role_id", ownerRoleId);
  push("sla_days", body.sla_days == null || body.sla_days === "" ? null : Number(body.sla_days));
  push("sla_warning_pct", body.sla_warning_pct == null || body.sla_warning_pct === "" ? 80 : Number(body.sla_warning_pct));
  for (const k of BOOL_FLAGS) push(k, body[k] ? 1 : 0);
  push("parallel_approvers_required", body.parallel_approvers_required == null ? 1 : Number(body.parallel_approvers_required));
  push("re_review_months", body.re_review_months == null ? 24 : Number(body.re_review_months));
  push("entry_actions_json", body.entry_actions_json == null ? null : JSON.stringify(body.entry_actions_json));
  push("exit_actions_json", body.exit_actions_json == null ? null : JSON.stringify(body.exit_actions_json));
  push("required_fields_json", body.required_fields_json == null ? null : JSON.stringify(body.required_fields_json));
  push("required_attachments_json", body.required_attachments_json == null ? null : JSON.stringify(body.required_attachments_json));
  push("document_state_id", body.document_state_id == null || body.document_state_id === "" ? null : Number(body.document_state_id));
  return { cols, vals };
}

router.post("/:id/stages", async (req: Request, res: Response) => {
  const lcId = await lifecycleOr404(req, res); if (lcId == null) return;
  const body = req.body ?? {};

  // Guard: sla_days requires configure_lifecycle_sla permission.
  if ((body.sla_days != null && body.sla_days !== "") && !(await hasSlaPermission(req))) {
    respondStageError(
      res,
      403,
      "sla_permission_required",
      "You do not have permission to set SLA days on a stage. Ask an admin for the “Configure lifecycle SLA” permission.",
    );
    return;
  }

  if (!validateApprovalCodeEsigBinding(body, res)) return;
  if (!validateStageFlags(body, res)) return;

  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name) {
    respondStageError(res, 400, "name_required", "Please enter a stage name.");
    return;
  }
  const finalSlug = (typeof body.slug === "string" && body.slug.trim()) ? kebab(body.slug) : kebab(name);
  if (!finalSlug) {
    respondStageError(
      res,
      400,
      "slug_invalid",
      "Could not create a slug from the stage name. Use letters or numbers in the name.",
    );
    return;
  }

  const conflict = await req.tenantDb!.get<{ id: number }>(
    `${STAGE_SELECT} WHERE lifecycle_id = ? AND slug = ?`, [lcId, finalSlug],
  );
  if (conflict) {
    respondStageError(
      res,
      409,
      "slug_conflict",
      `A stage with the slug “${finalSlug}” already exists in this workflow. Choose a different name or slug.`,
    );
    return;
  }

  // Validate owner_role_id belongs to tenant if provided
  let ownerRoleId: number | null = null;
  if (body.owner_role_id != null && body.owner_role_id !== "") {
    ownerRoleId = Number(body.owner_role_id);
    if (!Number.isFinite(ownerRoleId)) {
      respondStageError(res, 400, "invalid_owner_role", "Please select a valid owner role.");
      return;
    }
    const role = await req.tenantDb!.get<{ id: number }>("SELECT id FROM roles WHERE id = ?", [ownerRoleId]);
    if (!role) {
      respondStageError(res, 400, "owner_role_not_found", "The selected owner role was not found. Pick another role.");
      return;
    }
  }

  // Validate document_state_id belongs to tenant if provided
  if (body.document_state_id != null && body.document_state_id !== "") {
    const dsId = Number(body.document_state_id);
    if (!Number.isFinite(dsId)) {
      respondStageError(res, 400, "invalid_document_state", "Please select a valid document state.");
      return;
    }
    const ds = await req.tenantDb!.get<{ id: number }>("SELECT id FROM document_states WHERE id = ?", [dsId]);
    if (!ds) {
      respondStageError(res, 400, "document_state_not_found", "The selected document state was not found. Pick another state.");
      return;
    }
  }

  // Determine next order_index if not provided
  let orderIndex: number;
  if (body.order_index != null && body.order_index !== "") {
    orderIndex = Number(body.order_index);
  } else {
    const maxRow = await req.tenantDb!.get<{ m: number | null }>(
      "SELECT MAX(order_index) AS m FROM stages WHERE lifecycle_id = ?", [lcId],
    );
    orderIndex = (maxRow?.m ?? -1) + 1;
  }

  // Inherit lifecycle default_sla_days when sla_days is not explicitly provided.
  const bodyForCols = { ...body } as Record<string, unknown>;
  if (bodyForCols.sla_days == null || bodyForCols.sla_days === "") {
    const lc = await req.tenantDb!.get<{ default_sla_days: number | null }>(
      "SELECT default_sla_days FROM lifecycles WHERE id = ?", [lcId],
    );
    if (lc?.default_sla_days != null) {
      bodyForCols.sla_days = lc.default_sla_days;
    }
  }

  const { cols, vals } = stageBodyToColsValues(bodyForCols, ownerRoleId);
  const allCols = ["lifecycle_id", "name", "slug", "order_index", ...cols];
  const allVals = [lcId, name, finalSlug, orderIndex, ...vals];
  const placeholders = allCols.map(() => "?").join(", ");
  const result = await req.tenantDb!.run(
    `INSERT INTO stages (${allCols.join(", ")}) VALUES (${placeholders})`,
    allVals,
  );
  const row = await req.tenantDb!.get<StageRow>(`${STAGE_SELECT} WHERE id = ?`, [result.lastInsertRowid]);
  res.status(201).json(parseStage(row!));
});

// Reorder must come before /:stageId
router.put("/:id/stages/reorder", async (req: Request, res: Response) => {
  const lcId = await lifecycleOr404(req, res); if (lcId == null) return;
  const body = req.body;
  if (!Array.isArray(body)) { res.status(400).json({ error: "body must be an array" }); return; }
  for (const it of body) {
    if (!it || typeof it.id !== "number" || typeof it.order_index !== "number") {
      res.status(400).json({ error: "each item must have numeric id and order_index" }); return;
    }
    const s = await req.tenantDb!.get<{ id: number }>(
      "SELECT id FROM stages WHERE id = ? AND lifecycle_id = ?", [it.id, lcId],
    );
    if (!s) { res.status(400).json({ error: `stage ${it.id} not in this lifecycle` }); return; }
  }
  await withTransaction(async (tx) => {
    const tdb = getTenantDb(tx, req.tenantId!);
    for (const it of body as Array<{ id: number; order_index: number }>) {
      await tdb.run(
        "UPDATE stages SET order_index = ? WHERE id = ? AND lifecycle_id = ?",
        [it.order_index, it.id, lcId],
      );
    }
  });
  const rows = await req.tenantDb!.all<StageRow>(
    `${STAGE_SELECT} WHERE lifecycle_id = ? ORDER BY order_index, id`, [lcId],
  );
  res.json(rows.map(parseStage));
});

// Bulk layout update — used by the visual designer to persist node positions.
// Body: [{ id, layout_x, layout_y }, ...]. All ids must belong to this
// lifecycle (and therefore this tenant, via tenantDb). Coordinates only —
// no other stage columns are touched.
router.put("/:id/layout", async (req: Request, res: Response) => {
  const lcId = await lifecycleOr404(req, res); if (lcId == null) return;
  const body = req.body;
  if (!Array.isArray(body)) { res.status(400).json({ error: "body must be an array" }); return; }
  for (const it of body) {
    if (!it || typeof it.id !== "number" ||
        typeof it.layout_x !== "number" || typeof it.layout_y !== "number" ||
        !Number.isFinite(it.layout_x) || !Number.isFinite(it.layout_y)) {
      res.status(400).json({ error: "each item must have numeric id, layout_x, layout_y" }); return;
    }
    const s = await req.tenantDb!.get<{ id: number }>(
      "SELECT id FROM stages WHERE id = ? AND lifecycle_id = ?", [it.id, lcId],
    );
    if (!s) { res.status(400).json({ error: `stage ${it.id} not in this lifecycle` }); return; }
  }
  await withTransaction(async (tx) => {
    const tdb = getTenantDb(tx, req.tenantId!);
    for (const it of body as Array<{ id: number; layout_x: number; layout_y: number }>) {
      await tdb.run(
        "UPDATE stages SET layout_x = ?, layout_y = ? WHERE id = ? AND lifecycle_id = ?",
        [it.layout_x, it.layout_y, it.id, lcId],
      );
    }
  });
  res.json({ ok: true, count: body.length });
});

router.put("/:id/stages/:stageId", async (req: Request, res: Response) => {
  const lcId = await lifecycleOr404(req, res); if (lcId == null) return;
  const stageId = Number(req.params.stageId);
  if (!Number.isFinite(stageId)) {
    respondStageError(res, 400, "invalid_stage_id", "Invalid stage. Refresh the page and try again.");
    return;
  }
  const existing = await req.tenantDb!.get<StageRow>(
    `${STAGE_SELECT} WHERE id = ? AND lifecycle_id = ?`, [stageId, lcId],
  );
  if (!existing) {
    respondStageError(res, 404, "stage_not_found", "This stage was not found. It may have been deleted — refresh and try again.");
    return;
  }

  const body = req.body ?? {};

  // Guard: sla_days / sla_warning_pct may only be changed via the dedicated
  // PATCH /:id/stages/:stageId/sla endpoint which enforces configure_lifecycle_sla.
  // Return 403 if a non-permitted user includes them so callers know they are protected.
  if ((body.sla_days !== undefined || body.sla_warning_pct !== undefined) && !(await hasSlaPermission(req))) {
    respondStageError(
      res,
      403,
      "sla_permission_required",
      "You do not have permission to change SLA settings on this stage. Ask an admin for the “Configure lifecycle SLA” permission.",
    );
    return;
  }
  const bodyForCols = { ...body } as Record<string, unknown>;
  // Preserve existing SLA values when the caller omits them — SLA changes go
  // through PATCH /:id/stages/:stageId/sla, and the PUT must not wipe them.
  if (body.sla_days === undefined) bodyForCols.sla_days = existing.sla_days;
  if (body.sla_warning_pct === undefined) bodyForCols.sla_warning_pct = existing.sla_warning_pct;
  // Same for a flag the caller leaves out: a save that does not mention the
  // ISI/PI or product-registration gate must not switch it off (CMS-277).
  for (const k of BOOL_FLAGS) if (body[k] === undefined) bodyForCols[k] = existing[k];

  if (!validateApprovalCodeEsigBinding(bodyForCols, res)) return;
  if (!validateStageFlags(body, res)) return;

  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name) {
    respondStageError(res, 400, "name_required", "Please enter a stage name.");
    return;
  }
  const newSlug = (typeof body.slug === "string" && body.slug.trim()) ? kebab(body.slug) : existing.slug;
  if (newSlug !== existing.slug) {
    // Slug is a stable identity. If documents already use this stage, changing
    // it risks breaking references — ask the user to clone instead.
    const pinReason = await isStagePinned(req.tenantDb!, stageId);
    if (pinReason) {
      respondStageError(
        res,
        409,
        "stage_in_use",
        `Cannot change the slug for “${existing.name}” — ${pinReason}. You can still update the display name and other settings, or clone the workflow to redesign it.`,
      );
      return;
    }
    const conflict = await req.tenantDb!.get<{ id: number }>(
      `${STAGE_SELECT} WHERE lifecycle_id = ? AND slug = ? AND id != ?`, [lcId, newSlug, stageId],
    );
    if (conflict) {
      respondStageError(
        res,
        409,
        "slug_conflict",
        `A stage with the slug “${newSlug}” already exists in this workflow. Choose a different slug.`,
      );
      return;
    }
  }

  let ownerRoleId: number | null = null;
  if (body.owner_role_id != null && body.owner_role_id !== "") {
    ownerRoleId = Number(body.owner_role_id);
    if (!Number.isFinite(ownerRoleId)) {
      respondStageError(res, 400, "invalid_owner_role", "Please select a valid owner role.");
      return;
    }
    const role = await req.tenantDb!.get<{ id: number }>("SELECT id FROM roles WHERE id = ?", [ownerRoleId]);
    if (!role) {
      respondStageError(res, 400, "owner_role_not_found", "The selected owner role was not found. Pick another role.");
      return;
    }
  }

  // Validate document_state_id belongs to tenant if provided
  if (body.document_state_id != null && body.document_state_id !== "") {
    const dsId = Number(body.document_state_id);
    if (!Number.isFinite(dsId)) {
      respondStageError(res, 400, "invalid_document_state", "Please select a valid document state.");
      return;
    }
    const ds = await req.tenantDb!.get<{ id: number }>("SELECT id FROM document_states WHERE id = ?", [dsId]);
    if (!ds) {
      respondStageError(res, 400, "document_state_not_found", "The selected document state was not found. Pick another state.");
      return;
    }
  }

  const { cols, vals } = stageBodyToColsValues(bodyForCols, ownerRoleId);
  const setClause = ["name = ?", "slug = ?", ...cols.map((c) => `${c} = ?`)].join(", ");
  await req.tenantDb!.run(
    `UPDATE stages SET ${setClause} WHERE id = ? AND lifecycle_id = ?`,
    [name, newSlug, ...vals, stageId, lcId],
  );
  const row = await req.tenantDb!.get<StageRow>(`${STAGE_SELECT} WHERE id = ?`, [stageId]);
  res.json(parseStage(row!));
});

router.delete("/:id/stages/:stageId", async (req: Request, res: Response) => {
  const lcId = await lifecycleOr404(req, res); if (lcId == null) return;
  const stageId = Number(req.params.stageId);
  if (!Number.isFinite(stageId)) { res.status(400).json({ error: "invalid stage id" }); return; }
  const existing = await req.tenantDb!.get<{ id: number; name: string }>(
    `${STAGE_SELECT} WHERE id = ? AND lifecycle_id = ?`, [stageId, lcId],
  );
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  // Active/inactive does not gate stage delete — only document pins do.
  const pinReason = await isStagePinned(req.tenantDb!, stageId);
  if (pinReason) {
    respondStageError(
      res,
      409,
      "stage_in_use",
      `Cannot delete “${existing.name}” — ${pinReason}. Clone the workflow to redesign it safely.`,
    );
    return;
  }

  try {
    await withTransaction(async (tx) => {
      const tdb = getTenantDb(tx, req.tenantId!);
      await tdb.run("DELETE FROM stage_permissions WHERE stage_id = ?", [stageId]);
      await tdb.run("DELETE FROM stage_esignature_meanings WHERE stage_id = ?", [stageId]);
      await tdb.run("DELETE FROM transitions WHERE from_stage_id = ? OR to_stage_id = ?", [stageId, stageId]);
      await tdb.run("DELETE FROM stages WHERE id = ? AND lifecycle_id = ?", [stageId, lcId]);
    });
  } catch (e) {
    if (isFkRestrictError(e)) {
      respondStageError(
        res,
        409,
        "stage_in_use",
        `Cannot delete “${existing.name}” — it is still linked to documents. Clone the workflow to redesign it safely.`,
      );
      return;
    }
    throw e;
  }
  res.json({ ok: true });
});

// ============================================================================
// Transitions
// ============================================================================

interface TransitionRow {
  id: number;
  tenant_id: number;
  lifecycle_id: number;
  from_stage_id: number;
  to_stage_id: number;
  action_label: string;
  action_type: string;
  required_role_id: number | null;
  require_comment: number;
  require_esignature: number;
  conditions_json: string | null;
  created_at: string;
}

const TR_SELECT = `SELECT id, tenant_id, lifecycle_id, from_stage_id, to_stage_id,
                          action_label, action_type, required_role_id,
                          require_comment, require_esignature, conditions_json, created_at
                   FROM transitions`;

function parseTransition(t: TransitionRow) {
  return {
    ...t,
    require_comment: !!t.require_comment,
    require_esignature: !!t.require_esignature,
    conditions_json: safeJson(t.conditions_json, null),
  };
}

router.get("/:id/transitions", async (req: Request, res: Response) => {
  const lcId = await lifecycleOr404(req, res); if (lcId == null) return;
  const rows = await req.tenantDb!.all<TransitionRow>(
    `${TR_SELECT} WHERE lifecycle_id = ? ORDER BY id`, [lcId],
  );
  res.json(rows.map(parseTransition));
});

async function validateTransitionBody(req: Request, res: Response, lcId: number): Promise<{ from: number; to: number; label: string; type: string; requiredRoleId: number | null; reqComment: number; reqEsig: number; conditions: string | null } | null> {
  const body = req.body ?? {};
  const from = Number(body.from_stage_id);
  const to = Number(body.to_stage_id);
  const label = typeof body.action_label === "string" ? body.action_label.trim() : "";
  const type = typeof body.action_type === "string" ? body.action_type : "forward";

  if (!Number.isFinite(from) || !Number.isFinite(to)) {
    res.status(400).json({ error: "from_stage_id and to_stage_id are required" }); return null;
  }
  if (!label) { res.status(400).json({ error: "action_label is required" }); return null; }
  if (!ACTION_TYPES.has(type)) {
    res.status(400).json({ error: `action_type must be one of: ${[...ACTION_TYPES].join(", ")}` }); return null;
  }
  for (const sid of [from, to]) {
    const s = await req.tenantDb!.get<{ id: number }>(
      "SELECT id FROM stages WHERE id = ? AND lifecycle_id = ?", [sid, lcId],
    );
    if (!s) { res.status(400).json({ error: `stage ${sid} not in this lifecycle` }); return null; }
  }

  // CMS-140: Withdraw is only meaningful once a document has actually been
  // approved — never from Draft, never mid-review. Gate at save time so a
  // misconfigured workflow can't offer "Withdraw" before that point.
  if (type === "withdraw") {
    const fromState = await req.tenantDb!.get<{ slug: string | null }>(
      `SELECT ds.slug FROM stages s
         LEFT JOIN document_states ds ON ds.id = s.document_state_id
        WHERE s.id = ? AND s.lifecycle_id = ?`,
      [from, lcId],
    );
    if (fromState?.slug !== "approved") {
      res.status(400).json({
        error: "withdraw_requires_approved_stage",
        detail: "A Withdraw action can only be configured on a stage mapped to the Approved document state.",
      });
      return null;
    }
  }

  let requiredRoleId: number | null = null;
  if (body.required_role_id != null && body.required_role_id !== "") {
    requiredRoleId = Number(body.required_role_id);
    if (!Number.isFinite(requiredRoleId)) { res.status(400).json({ error: "invalid required_role_id" }); return null; }
    const role = await req.tenantDb!.get<{ id: number }>("SELECT id FROM roles WHERE id = ?", [requiredRoleId]);
    if (!role) { res.status(400).json({ error: "required_role_id does not exist" }); return null; }
  }

  const reqEsig = body.require_esignature ? 1 : 0;

  // Approval-code ↔ e-signature binding: a transition entering a stage that
  // issues approval codes must capture an e-signature — either the transition
  // itself requires one, or the destination stage does (stage-level flag is
  // enforced at runtime for every entry). performTransition hard-rejects
  // misconfigured entries; this keeps such workflows from being saved at all.
  const toStageFlags = await req.tenantDb!.get<{ issues_approval_code: number; requires_esignature: number }>(
    "SELECT issues_approval_code, requires_esignature FROM stages WHERE id = ? AND lifecycle_id = ?",
    [to, lcId],
  );
  if (toStageFlags && toStageFlags.issues_approval_code === 1 &&
      toStageFlags.requires_esignature !== 1 && reqEsig !== 1) {
    res.status(400).json({
      error: "approval_code_requires_esignature",
      detail: "This transition enters a stage that issues approval codes, so it must require an e-signature (or turn on e-signature on that stage).",
    });
    return null;
  }

  // F7 — conditions_json is now READ at runtime (services/workflow/
  // condition-evaluator.ts), so it is validated before it is stored. An
  // unparseable or unknown-field condition evaluates to "does not apply",
  // which would silently hide a route; refusing the save is how the workflow
  // author finds out.
  const conditionsCheck = validateConditions(body.conditions_json);
  if (!conditionsCheck.ok) {
    res.status(400).json({ error: "invalid_conditions_json", detail: conditionsCheck.error });
    return null;
  }

  return {
    from, to, label, type, requiredRoleId,
    reqComment: body.require_comment ? 1 : 0,
    reqEsig,
    conditions: body.conditions_json == null ? null : JSON.stringify(body.conditions_json),
  };
}

router.post("/:id/transitions", async (req: Request, res: Response) => {
  const lcId = await lifecycleOr404(req, res); if (lcId == null) return;
  const v = await validateTransitionBody(req, res, lcId); if (!v) return;

  const result = await req.tenantDb!.run(
    "INSERT INTO transitions (lifecycle_id, from_stage_id, to_stage_id, action_label, action_type, required_role_id, require_comment, require_esignature, conditions_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [lcId, v.from, v.to, v.label, v.type, v.requiredRoleId, v.reqComment, v.reqEsig, v.conditions],
  );
  const row = await req.tenantDb!.get<TransitionRow>(`${TR_SELECT} WHERE id = ?`, [result.lastInsertRowid]);
  res.status(201).json(parseTransition(row!));
});

router.put("/:id/transitions/:transitionId", async (req: Request, res: Response) => {
  const lcId = await lifecycleOr404(req, res); if (lcId == null) return;
  const tId = Number(req.params.transitionId);
  if (!Number.isFinite(tId)) { res.status(400).json({ error: "invalid transition id" }); return; }
  const existing = await req.tenantDb!.get<TransitionRow>(
    `${TR_SELECT} WHERE id = ? AND lifecycle_id = ?`, [tId, lcId],
  );
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  // F7 — an absent conditions_json means "leave the routing conditions alone",
  // not "clear them". Before this, the transition edit dialog (which does not
  // send the field at all) silently wiped any conditions the workflow author
  // had configured every time somebody renamed an action.
  const putBody = (req.body ?? {}) as Record<string, unknown>;
  if (!("conditions_json" in putBody)) {
    putBody.conditions_json = safeJson(existing.conditions_json, null);
    req.body = putBody;
  }

  const v = await validateTransitionBody(req, res, lcId); if (!v) return;

  await req.tenantDb!.run(
    "UPDATE transitions SET from_stage_id = ?, to_stage_id = ?, action_label = ?, action_type = ?, required_role_id = ?, require_comment = ?, require_esignature = ?, conditions_json = ? WHERE id = ? AND lifecycle_id = ?",
    [v.from, v.to, v.label, v.type, v.requiredRoleId, v.reqComment, v.reqEsig, v.conditions, tId, lcId],
  );
  const row = await req.tenantDb!.get<TransitionRow>(`${TR_SELECT} WHERE id = ?`, [tId]);
  res.json(parseTransition(row!));
});

router.delete("/:id/transitions/:transitionId", async (req: Request, res: Response) => {
  const lcId = await lifecycleOr404(req, res); if (lcId == null) return;
  const tId = Number(req.params.transitionId);
  if (!Number.isFinite(tId)) { res.status(400).json({ error: "invalid transition id" }); return; }
  const existing = await req.tenantDb!.get<{ id: number; action_label: string }>(
    `${TR_SELECT} WHERE id = ? AND lifecycle_id = ?`, [tId, lcId],
  );
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const pinReason = await isTransitionPinned(req.tenantDb!, tId);
  if (pinReason) {
    res.status(409).json({
      error: "transition_in_use",
      detail: `Cannot delete “${existing.action_label}” — ${pinReason}. Clone the workflow to redesign it safely.`,
    });
    return;
  }

  try {
    await req.tenantDb!.run("DELETE FROM transitions WHERE id = ? AND lifecycle_id = ?", [tId, lcId]);
  } catch (e) {
    if (isFkRestrictError(e)) {
      res.status(409).json({
        error: "transition_in_use",
        detail: `Cannot delete “${existing.action_label}” — it is still linked to documents. Clone the workflow to redesign it safely.`,
      });
      return;
    }
    throw e;
  }
  res.json({ ok: true });
});

// ============================================================================
// Stage permissions (Role × Stage × Action matrix)
// ============================================================================

interface PermRow {
  id: number;
  tenant_id: number;
  stage_id: number;
  role_id: number;
  action: string;
  allowed: number;
  created_at: string;
}

router.get("/:id/permissions", async (req: Request, res: Response) => {
  const lcId = await lifecycleOr404(req, res); if (lcId == null) return;
  const rows = await req.tenantDb!.all<PermRow>(
    `SELECT sp.id, sp.tenant_id, sp.stage_id, sp.role_id, sp.action, sp.allowed, sp.created_at
     FROM stage_permissions sp
     JOIN stages s ON s.id = sp.stage_id
     WHERE s.lifecycle_id = ?`,
    [lcId],
  );
  res.json(rows.map((p) => ({ ...p, allowed: !!p.allowed })));
});

router.post("/:id/permissions/bulk", async (req: Request, res: Response) => {
  const lcId = await lifecycleOr404(req, res); if (lcId == null) return;
  const body = req.body;
  if (!Array.isArray(body)) { res.status(400).json({ error: "body must be an array" }); return; }

  // Validate each row first
  for (const it of body) {
    if (!it || typeof it !== "object") { res.status(400).json({ error: "invalid item" }); return; }
    const sid = Number((it as Record<string, unknown>).stage_id);
    const rid = Number((it as Record<string, unknown>).role_id);
    const action = (it as Record<string, unknown>).action;
    if (!Number.isFinite(sid) || !Number.isFinite(rid)) { res.status(400).json({ error: "stage_id and role_id required" }); return; }
    if (typeof action !== "string" || !PERMISSION_ACTIONS.has(action)) {
      res.status(400).json({ error: `action must be one of: ${[...PERMISSION_ACTIONS].join(", ")}` }); return;
    }
    const s = await req.tenantDb!.get<{ id: number }>(
      "SELECT id FROM stages WHERE id = ? AND lifecycle_id = ?", [sid, lcId],
    );
    if (!s) { res.status(400).json({ error: `stage ${sid} not in this lifecycle` }); return; }
    const r = await req.tenantDb!.get<{ id: number }>("SELECT id FROM roles WHERE id = ?", [rid]);
    if (!r) { res.status(400).json({ error: `role ${rid} not found` }); return; }
  }

  // Sparse-on-disk semantics: allowed=true → INSERT/UPDATE row (allowed=1);
  // allowed=false → DELETE row (absence == not granted). Re-granting after
  // revoke is the same flow as initial grant.
  await withTransaction(async (tx) => {
    const tdb = getTenantDb(tx, req.tenantId!);
    for (const it of body as Array<{ stage_id: number; role_id: number; action: string; allowed?: number | boolean }>) {
      const allowed = !(it.allowed === false || it.allowed === 0);
      if (allowed) {
        const existing = await tdb.get<{ id: number }>(
          "SELECT id FROM stage_permissions WHERE stage_id = ? AND role_id = ? AND action = ?",
          [it.stage_id, it.role_id, it.action],
        );
        if (existing) {
          await tdb.run(
            "UPDATE stage_permissions SET allowed = 1 WHERE id = ?",
            [existing.id],
          );
        } else {
          await tdb.run(
            "INSERT INTO stage_permissions (stage_id, role_id, action, allowed) VALUES (?, ?, ?, 1)",
            [it.stage_id, it.role_id, it.action],
          );
        }
      } else {
        await tdb.run(
          "DELETE FROM stage_permissions WHERE stage_id = ? AND role_id = ? AND action = ?",
          [it.stage_id, it.role_id, it.action],
        );
      }
    }
  });

  const rows = await req.tenantDb!.all<PermRow>(
    `SELECT sp.id, sp.tenant_id, sp.stage_id, sp.role_id, sp.action, sp.allowed, sp.created_at
     FROM stage_permissions sp
     JOIN stages s ON s.id = sp.stage_id
     WHERE s.lifecycle_id = ?`,
    [lcId],
  );
  res.json(rows.map((p) => ({ ...p, allowed: !!p.allowed })));
});

// ============================================================================
// Undo / Redo endpoints
// ============================================================================

router.get("/:id/history", async (req: Request, res: Response) => {
  const lcId = Number(req.params.id);
  if (!Number.isFinite(lcId)) { res.status(400).json({ error: "invalid_id" }); return; }
  const counts = await req.tenantDb!.all<{ kind: string; c: number }>(
    "SELECT kind, COUNT(*) AS c FROM lifecycle_designer_history WHERE lifecycle_id = ? GROUP BY kind",
    [lcId],
  );
  const byKind = new Map(counts.map((r) => [r.kind, r.c]));
  res.json({ can_undo: (byKind.get("undo") ?? 0) > 0, can_redo: (byKind.get("redo") ?? 0) > 0 });
});

router.post("/:id/undo", async (req: Request, res: Response) => {
  const lcId = Number(req.params.id);
  if (!Number.isFinite(lcId)) { res.status(400).json({ error: "invalid_id" }); return; }
  const lc = await req.tenantDb!.get<{ id: number }>("SELECT id FROM lifecycles WHERE id = ?", [lcId]);
  if (!lc) { res.status(404).json({ error: "not_found" }); return; }
  const entry = await req.tenantDb!.get<{ id: number; snapshot_json: string }>(
    "SELECT id, snapshot_json FROM lifecycle_designer_history WHERE lifecycle_id = ? AND kind = 'undo' ORDER BY id DESC LIMIT 1",
    [lcId],
  );
  if (!entry) {
    res.status(409).json({ error: "nothing_to_undo", detail: "Nothing left to undo." });
    return;
  }

  // Active vs inactive does not matter. Restore is differential: pinned
  // stages/transitions (used by documents) are left in place; only unpinned
  // rows may be removed. If the snapshot requires removing a pinned row, 409.
  let summary = "workflow updated";
  try {
    await withTransaction(async (tx) => {
      const tdb = getTenantDb(tx, req.tenantId!);
      const current = await takeGraphSnapshot(tdb, lcId);
      summary = summarizeGraphRestore(current, entry.snapshot_json);
      await restoreGraphSnapshot(tdb, req.tenantId!, lcId, entry.snapshot_json);
      await tdb.run(
        "INSERT INTO lifecycle_designer_history (lifecycle_id, kind, snapshot_json) VALUES (?, 'redo', ?)",
        [lcId, current],
      );
      await tdb.run("DELETE FROM lifecycle_designer_history WHERE id = ?", [entry.id]);
    });
  } catch (e) {
    if (e instanceof GraphRestoreConflict) {
      res.status(409).json({ error: "workflow_in_use", detail: e.message });
      return;
    }
    if (isFkRestrictError(e)) {
      respondWorkflowInUse(
        res,
        await getLifecycleUsage(req.tenantDb!, lcId),
        "Undo cannot change stages or transitions that documents have already used.",
      );
      return;
    }
    throw e;
  }
  res.json({ ok: true, summary });
});

router.post("/:id/redo", async (req: Request, res: Response) => {
  const lcId = Number(req.params.id);
  if (!Number.isFinite(lcId)) { res.status(400).json({ error: "invalid_id" }); return; }
  const lc = await req.tenantDb!.get<{ id: number }>("SELECT id FROM lifecycles WHERE id = ?", [lcId]);
  if (!lc) { res.status(404).json({ error: "not_found" }); return; }
  const entry = await req.tenantDb!.get<{ id: number; snapshot_json: string }>(
    "SELECT id, snapshot_json FROM lifecycle_designer_history WHERE lifecycle_id = ? AND kind = 'redo' ORDER BY id DESC LIMIT 1",
    [lcId],
  );
  if (!entry) {
    res.status(409).json({ error: "nothing_to_redo", detail: "Nothing left to redo." });
    return;
  }

  let summary = "workflow updated";
  try {
    await withTransaction(async (tx) => {
      const tdb = getTenantDb(tx, req.tenantId!);
      const current = await takeGraphSnapshot(tdb, lcId);
      summary = summarizeGraphRestore(current, entry.snapshot_json);
      await restoreGraphSnapshot(tdb, req.tenantId!, lcId, entry.snapshot_json);
      await tdb.run(
        "INSERT INTO lifecycle_designer_history (lifecycle_id, kind, snapshot_json) VALUES (?, 'undo', ?)",
        [lcId, current],
      );
      await tdb.run("DELETE FROM lifecycle_designer_history WHERE id = ?", [entry.id]);
    });
  } catch (e) {
    if (e instanceof GraphRestoreConflict) {
      res.status(409).json({ error: "workflow_in_use", detail: e.message });
      return;
    }
    if (isFkRestrictError(e)) {
      respondWorkflowInUse(
        res,
        await getLifecycleUsage(req.tenantDb!, lcId),
        "Redo cannot change stages or transitions that documents have already used.",
      );
      return;
    }
    throw e;
  }
  res.json({ ok: true, summary });
});

// ============================================================================
// Stage e-signature meanings — which configured meanings appear when signing
// INTO a stage. Empty list = fall back to the legacy review-flag defaults.
// ============================================================================

router.get("/:id/stages/:stageId/esign-meanings", async (req: Request, res: Response) => {
  const lcId = await lifecycleOr404(req, res); if (lcId == null) return;
  const stageId = Number(req.params.stageId);
  if (!Number.isFinite(stageId)) { res.status(400).json({ error: "invalid stage id" }); return; }
  const stage = await req.tenantDb!.get<{ id: number }>(
    "SELECT id FROM stages WHERE id = ? AND lifecycle_id = ?", [stageId, lcId],
  );
  if (!stage) { res.status(404).json({ error: "not_found" }); return; }
  const rows = await req.tenantDb!.all<{ meaning_id: number; sort_order: number }>(
    "SELECT meaning_id, sort_order FROM stage_esignature_meanings WHERE stage_id = ? ORDER BY sort_order, id",
    [stageId],
  );
  res.json({ meaning_ids: rows.map((r) => r.meaning_id) });
});

// Replace-style: body { meaning_ids: number[] } (order = display order).
// Empty array clears the stage's explicit config (fallback resumes).
router.put("/:id/stages/:stageId/esign-meanings", async (req: Request, res: Response) => {
  const lcId = await lifecycleOr404(req, res); if (lcId == null) return;
  const stageId = Number(req.params.stageId);
  if (!Number.isFinite(stageId)) { res.status(400).json({ error: "invalid stage id" }); return; }
  const stage = await req.tenantDb!.get<{ id: number }>(
    "SELECT id FROM stages WHERE id = ? AND lifecycle_id = ?", [stageId, lcId],
  );
  if (!stage) { res.status(404).json({ error: "not_found" }); return; }

  const raw = (req.body ?? {}).meaning_ids;
  if (!Array.isArray(raw) || raw.length > 50) {
    res.status(400).json({ error: "meaning_ids must be an array (max 50)" }); return;
  }
  const ids: number[] = [];
  for (const v of raw) {
    const n = Number(v);
    if (!Number.isFinite(n)) { res.status(400).json({ error: "invalid meaning id" }); return; }
    if (!ids.includes(n)) ids.push(n);
  }
  for (const mid of ids) {
    const m = await req.tenantDb!.get<{ id: number }>(
      "SELECT id FROM esignature_meanings WHERE id = ?", [mid],
    );
    if (!m) { res.status(400).json({ error: "unknown_meaning_id", meaning_id: mid }); return; }
  }
  await withTransaction(async (tx) => {
    const tdb = getTenantDb(tx, req.tenantId!);
    await tdb.run("DELETE FROM stage_esignature_meanings WHERE stage_id = ?", [stageId]);
    for (let i = 0; i < ids.length; i++) {
      await tdb.run(
        "INSERT INTO stage_esignature_meanings (stage_id, meaning_id, sort_order) VALUES (?, ?, ?)",
        [stageId, ids[i], i],
      );
    }
  });
  res.json({ meaning_ids: ids });
});

export default router;
