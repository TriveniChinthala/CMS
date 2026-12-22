// Tenant-admin configuration for e-signature meanings + intent display labels.
// Mounted at /api/admin/esign-meanings behind requireTenantAdmin.
//
// Intents (approve/reject/acknowledge) are FIXED keys — only display labels
// are editable here; there is deliberately no add/remove for intents.

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index";
import { writeAudit } from "../../services/audit";
import {
  ensureDefaultMeaningRows, listMeanings, getIntentLabels,
  INTENT_KEYS, type IntentKey, type MeaningRow,
} from "../../services/esignMeanings";

const router: IRouter = Router();

const SLUG_RE = /^[a-z][a-z0-9_]{1,63}$/;

function auditCtx(req: Request) {
  return {
    actorId: req.session.userId!,
    actorType: "user" as const,
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
  };
}

// ---------------------------------------------------------------------------
// Meanings
// ---------------------------------------------------------------------------
router.get("/", async (req: Request, res: Response) => {
  const tdb = req.tenantDb!;
  await ensureDefaultMeaningRows(tdb);
  res.json({ meanings: await listMeanings(tdb) });
});

router.post("/", async (req: Request, res: Response) => {
  const tdb = req.tenantDb!;
  const body = req.body ?? {};
  const slug = typeof body.slug === "string" ? body.slug.trim() : "";
  const label = typeof body.label === "string" ? body.label.trim() : "";
  const statement = typeof body.statement_text === "string" ? body.statement_text.trim() : "";
  if (!SLUG_RE.test(slug)) { res.status(400).json({ error: "invalid_slug" }); return; }
  if (!label || label.length > 120) { res.status(400).json({ error: "invalid_label" }); return; }
  if (!statement || statement.length > 500) { res.status(400).json({ error: "invalid_statement" }); return; }
  const dup = await tdb.get<{ id: number }>("SELECT id FROM esignature_meanings WHERE slug = ?", [slug]);
  if (dup) { res.status(409).json({ error: "slug_exists" }); return; }
  const maxSort = await tdb.get<{ m: number | null }>("SELECT MAX(sort_order) AS m FROM esignature_meanings");
  const r = await tdb.run(
    "INSERT INTO esignature_meanings (slug, label, statement_text, sort_order, active) VALUES (?, ?, ?, ?, 1)",
    [slug, label, statement, (maxSort?.m ?? 0) + 1],
  );
  const row = await tdb.get<MeaningRow>(
    "SELECT id, slug, label, statement_text, sort_order, active FROM esignature_meanings WHERE id = ?",
    [r.lastInsertRowid],
  );
  await writeAudit(rawDb, {
    ...auditCtx(req),
    action: "esign_meaning.created",
    targetType: "esignature_meanings",
    targetId: row!.id,
    after: { tenant_id: req.tenantId, slug, label, statement_text: statement },
  });
  res.status(201).json(row);
});

// ---------------------------------------------------------------------------
// Intent display labels — fixed keys, editable labels only.
// ---------------------------------------------------------------------------
router.get("/intent-labels", async (req: Request, res: Response) => {
  const tdb = req.tenantDb!;
  await ensureDefaultMeaningRows(tdb);
  res.json({ labels: await getIntentLabels(tdb) });
});

router.put("/intent-labels", async (req: Request, res: Response) => {
  const tdb = req.tenantDb!;
  const body = req.body ?? {};
  const labels = body.labels;
  if (labels == null || typeof labels !== "object" || Array.isArray(labels)) {
    res.status(400).json({ error: "invalid_labels" }); return;
  }
  const updates: [IntentKey, string][] = [];
  for (const [k, v] of Object.entries(labels as Record<string, unknown>)) {
    if (!(INTENT_KEYS as readonly string[]).includes(k)) {
      res.status(400).json({ error: "unknown_intent_key", key: k }); return;
    }
    const label = typeof v === "string" ? v.trim() : "";
    if (!label || label.length > 40) { res.status(400).json({ error: "invalid_label", key: k }); return; }
    updates.push([k as IntentKey, label]);
  }
  const before = await getIntentLabels(tdb);
  await ensureDefaultMeaningRows(tdb);
  for (const [key, label] of updates) {
    await tdb.run("UPDATE intent_labels SET display_label = ? WHERE intent_key = ?", [label, key]);
  }
  const after = await getIntentLabels(tdb);
  await writeAudit(rawDb, {
    ...auditCtx(req),
    action: "esign_intent_labels.updated",
    targetType: "intent_labels",
    targetId: req.tenantId!,
    before,
    after,
  });
  res.json({ labels: after });
});

router.put("/:id", async (req: Request, res: Response) => {
  const tdb = req.tenantDb!;
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await tdb.get<MeaningRow>(
    "SELECT id, slug, label, statement_text, sort_order, active FROM esignature_meanings WHERE id = ?",
    [id],
  );
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const body = req.body ?? {};
  const label = body.label !== undefined
    ? (typeof body.label === "string" ? body.label.trim() : "")
    : existing.label;
  const statement = body.statement_text !== undefined
    ? (typeof body.statement_text === "string" ? body.statement_text.trim() : "")
    : existing.statement_text;
  const sortOrder = body.sort_order !== undefined ? Number(body.sort_order) : existing.sort_order;
  const active = body.active !== undefined ? (body.active ? 1 : 0) : existing.active;
  if (!label || label.length > 120) { res.status(400).json({ error: "invalid_label" }); return; }
  if (!statement || statement.length > 500) { res.status(400).json({ error: "invalid_statement" }); return; }
  if (!Number.isFinite(sortOrder)) { res.status(400).json({ error: "invalid_sort_order" }); return; }

  await tdb.run(
    "UPDATE esignature_meanings SET label = ?, statement_text = ?, sort_order = ?, active = ? WHERE id = ?",
    [label, statement, sortOrder, active, id],
  );
  const row = await tdb.get<MeaningRow>(
    "SELECT id, slug, label, statement_text, sort_order, active FROM esignature_meanings WHERE id = ?",
    [id],
  );
  await writeAudit(rawDb, {
    ...auditCtx(req),
    action: "esign_meaning.updated",
    targetType: "esignature_meanings",
    targetId: id,
    before: existing,
    after: row,
  });
  res.json(row);
});

// Deleting a meaning cascades away its stage links (ON DELETE CASCADE).
// Historical esignatures store meaning slug + statement text as snapshots
// and are untouched — the append-only e-sig record never references this table.
router.delete("/:id", async (req: Request, res: Response) => {
  const tdb = req.tenantDb!;
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await tdb.get<MeaningRow>(
    "SELECT id, slug, label, statement_text, sort_order, active FROM esignature_meanings WHERE id = ?",
    [id],
  );
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }
  await tdb.run("DELETE FROM esignature_meanings WHERE id = ?", [id]);
  await writeAudit(rawDb, {
    ...auditCtx(req),
    action: "esign_meaning.deleted",
    targetType: "esignature_meanings",
    targetId: id,
    before: existing,
  });
  res.json({ ok: true });
});

export default router;
