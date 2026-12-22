/**
 * Admin CRUD for material_id_templates — Roadmap #71.
 *
 * Deliberately the same route shape as admin/approval-code-templates.ts: the
 * same list/get/create/update/delete/set-default/preview endpoints, the same
 * validation order, the same 400/404/409 vocabulary. The two solve the identical
 * configuration problem for different fields (see migration 080's header), and
 * an admin who has configured one should find nothing new to learn here.
 *
 * Three deliberate differences from that file, each because the thing being
 * configured is different:
 *
 *   * {SEQ} is REQUIRED. An approval-code template may legitimately omit it
 *     (approvalCode.ts falls back to the global counter for those). A Material
 *     ID without a sequence renders the identical string for every document of
 *     the object type, which is not an identifier at all — so it is rejected
 *     here, where the admin can fix it, rather than silently producing a column
 *     full of repeats. See services/materialId.ts's templateHasSequence.
 *
 *   * No /generate endpoint. Material IDs are minted by createDocument, never
 *     on request; approval-code-templates.ts has one because its Step 11
 *     transition engine and verification scripts needed it.
 *
 *   * Delete is blocked once ids have been ISSUED FROM the template, read off
 *     the template's own sequence_counter rather than off a codes table,
 *     because there is no material_ids table — the issued value lives on the
 *     document, and the counter is the record of how many were minted.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb, withTransaction } from "../../db/pg/index.js";
import { fieldChangesFrom, writeAudit } from "../../services/audit.js";
import { getTenantDb } from "../../db/pg/tenantDb.js";
import { interpretTemplate, type CodeGenerationContext } from "../../services/approvalCode.js";
import {
  MATERIAL_ID_TEMPLATE_COLS,
  setDefaultTemplate,
  templateHasSequence,
  type MaterialIdTemplateRow,
} from "../../services/materialId.js";

const router: IRouter = Router();

const SELECT_COLS = `SELECT ${MATERIAL_ID_TEMPLATE_COLS} FROM material_id_templates`;

function parseRow(r: MaterialIdTemplateRow) {
  return { ...r, is_default: !!r.is_default };
}

// Roadmap #84 — "config changes". Audited from the start rather than added
// later, for the same reason approval-code-templates.ts now is: this is the
// rule that mints an identifier which ends up printed on artwork, and "who
// changed the Material ID format, and to what" needs an answer. Same
// conventions as admin/users.ts; see that file's header.
function auditCtx(req: Request) {
  return {
    actorId: req.session.userId ?? null,
    actorType: "user" as const,
    tenantId: req.tenantId ?? null,
    module: "admin",
    ipAddress: req.ip ?? null,
    userAgent: req.get("user-agent") ?? null,
    source: "ui" as const,
  };
}

/** The fields worth diffing. sequence_counter is issuance state, not config. */
function templateSnapshot(r: MaterialIdTemplateRow): Record<string, unknown> {
  return {
    object_type_id: r.object_type_id,
    name: r.name,
    template_string: r.template_string,
    is_default: r.is_default,
  };
}

/**
 * Validate a candidate template by interpreting it against a probe context.
 *
 * Surfaces an unrecognized placeholder as a clean 400 rather than as a runtime
 * throw inside createDocument months later — which, because generation happens
 * in the creation transaction, would present to an author as "the document
 * could not be created" with no hint that a template is at fault.
 *
 * Returns an error message, or null when the template is usable.
 */
function validateTemplateString(templateString: string): string | null {
  try {
    interpretTemplate(templateString, {
      tenant: { id_prefix: "XXX" },
      sequence: 0,
      now: new Date(),
    });
  } catch (e) {
    return (e as Error).message;
  }
  if (!templateHasSequence(templateString)) {
    return "A Material ID template must contain a {SEQ} placeholder — without one, every document would be given the same Material ID.";
  }
  return null;
}

router.get("/", async (req: Request, res: Response) => {
  const objectTypeId = req.query.object_type_id;
  let rows: MaterialIdTemplateRow[];
  if (objectTypeId !== undefined) {
    const id = Number(objectTypeId);
    if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_object_type_id" }); return; }
    rows = await req.tenantDb!.all<MaterialIdTemplateRow>(
      `${SELECT_COLS} WHERE object_type_id = ? ORDER BY name`,
      [id],
    );
  } else {
    rows = await req.tenantDb!.all<MaterialIdTemplateRow>(`${SELECT_COLS} ORDER BY name`);
  }
  res.json(rows.map(parseRow));
});

router.get("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const row = await req.tenantDb!.get<MaterialIdTemplateRow>(`${SELECT_COLS} WHERE id = ?`, [id]);
  if (!row) { res.status(404).json({ error: "not_found" }); return; }
  res.json(parseRow(row));
});

router.post("/", async (req: Request, res: Response) => {
  const { name, object_type_id, template_string, is_default = false } = req.body ?? {};
  if (!name || typeof name !== "string" || !name.trim()) {
    res.status(400).json({ error: "name is required" }); return;
  }
  if (typeof object_type_id !== "number" || !Number.isFinite(object_type_id)) {
    res.status(400).json({ error: "object_type_id is required" }); return;
  }
  if (!template_string || typeof template_string !== "string" || !template_string.trim()) {
    res.status(400).json({ error: "template_string is required" }); return;
  }

  const invalid = validateTemplateString(template_string);
  if (invalid) { res.status(400).json({ error: invalid }); return; }

  const ot = await req.tenantDb!.get<{ id: number }>(
    "SELECT id FROM object_types WHERE id = ?", [object_type_id],
  );
  if (!ot) { res.status(400).json({ error: "object_type not found in tenant" }); return; }

  const conflict = await req.tenantDb!.get<{ id: number }>(
    `${SELECT_COLS} WHERE object_type_id = ? AND name = ?`,
    [object_type_id, name.trim()],
  );
  if (conflict) { res.status(409).json({ error: "name already exists for this object type" }); return; }

  // The insert and the default flip commit together: migration 080's partial
  // unique index makes "two defaults for one object type" illegal, so a
  // create-then-set-default done in two transactions would fail on the index
  // rather than replacing the incumbent. approval_code_templates has no such
  // index and can get away with the two-step; this one cannot, and the
  // transaction is the right fix rather than dropping the constraint.
  const tenantId = req.tenantId!;
  const newId = await withTransaction(async (tx) => {
    const ttx = getTenantDb(tx, tenantId);
    const r = await ttx.run(
      "INSERT INTO material_id_templates (object_type_id, name, template_string, is_default, sequence_counter) VALUES (?, ?, ?, 0, 0)",
      [object_type_id, name.trim(), template_string.trim()],
    );
    const id = Number(r.lastInsertRowid);
    if (is_default) await setDefaultTemplate(ttx, object_type_id, id);
    return id;
  });

  const row = (await req.tenantDb!.get<MaterialIdTemplateRow>(`${SELECT_COLS} WHERE id = ?`, [newId]))!;

  await writeAudit(rawDb, {
    ...auditCtx(req),
    action: "material_id_template.create",
    entityType: "material_id_template",
    entityId: String(newId),
    entityLabel: row.name,
    targetType: "material_id_templates",
    targetId: newId,
    after: templateSnapshot(row),
  });

  res.status(201).json(parseRow(row));
});

router.put("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<MaterialIdTemplateRow>(`${SELECT_COLS} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const { name, template_string, is_default = false } = req.body ?? {};
  if (!name || typeof name !== "string" || !name.trim()) {
    res.status(400).json({ error: "name is required" }); return;
  }
  if (!template_string || typeof template_string !== "string" || !template_string.trim()) {
    res.status(400).json({ error: "template_string is required" }); return;
  }
  const invalid = validateTemplateString(template_string);
  if (invalid) { res.status(400).json({ error: invalid }); return; }

  if (name.trim() !== existing.name) {
    const conflict = await req.tenantDb!.get<{ id: number }>(
      `${SELECT_COLS} WHERE object_type_id = ? AND name = ? AND id != ?`,
      [existing.object_type_id, name.trim(), id],
    );
    if (conflict) { res.status(409).json({ error: "name already exists for this object type" }); return; }
  }

  const tenantId = req.tenantId!;
  await withTransaction(async (tx) => {
    const ttx = getTenantDb(tx, tenantId);
    await ttx.run(
      "UPDATE material_id_templates SET name = ?, template_string = ? WHERE id = ?",
      [name.trim(), template_string.trim(), id],
    );
    // sequence_counter is deliberately NOT editable. It is the record of how
    // many ids this template has already issued; letting an admin wind it back
    // would re-mint identifiers that are already printed on artwork — exactly
    // the failure that produced the duplicate approval code this codebase's
    // per-scope sequencing was written to fix.
    if (is_default) await setDefaultTemplate(ttx, existing.object_type_id, id);
    else await ttx.run("UPDATE material_id_templates SET is_default = 0 WHERE id = ?", [id]);
  });

  const row = (await req.tenantDb!.get<MaterialIdTemplateRow>(`${SELECT_COLS} WHERE id = ?`, [id]))!;

  // No row when nothing changed — see admin/users.ts's header on no-op updates.
  const { changedFields, fieldChanges } = fieldChangesFrom(templateSnapshot(existing), templateSnapshot(row));
  if (fieldChanges.length > 0) {
    await writeAudit(rawDb, {
      ...auditCtx(req),
      action: "material_id_template.update",
      entityType: "material_id_template",
      entityId: String(id),
      entityLabel: row.name,
      targetType: "material_id_templates",
      targetId: id,
      before: templateSnapshot(existing),
      after: templateSnapshot(row),
      changedFields,
      fieldChanges,
    });
  }

  res.json(parseRow(row));
});

router.delete("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<MaterialIdTemplateRow>(`${SELECT_COLS} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  // Blocked once the template has actually issued ids, same rule as
  // approval-code-templates.ts. There is no material_ids table, so "issued"
  // is read off the template's own counter: a non-zero sequence_counter means
  // documents out there carry ids minted from this format, and deleting the
  // template would destroy the only record of what that format was.
  if (existing.sequence_counter > 0) {
    res.status(409).json({
      error: "Cannot delete template — Material IDs have already been issued from it.",
    });
    return;
  }
  await req.tenantDb!.run("DELETE FROM material_id_templates WHERE id = ?", [id]);

  await writeAudit(rawDb, {
    ...auditCtx(req),
    action: "material_id_template.delete",
    entityType: "material_id_template",
    entityId: String(id),
    entityLabel: existing.name,
    targetType: "material_id_templates",
    targetId: id,
    before: templateSnapshot(existing),
  });

  res.json({ ok: true });
});

router.post("/:id/set-default", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<MaterialIdTemplateRow>(`${SELECT_COLS} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const tenantId = req.tenantId!;
  await withTransaction((tx) =>
    setDefaultTemplate(getTenantDb(tx, tenantId), existing.object_type_id, id),
  );

  const row = (await req.tenantDb!.get<MaterialIdTemplateRow>(`${SELECT_COLS} WHERE id = ?`, [id]))!;

  if (existing.is_default !== row.is_default) {
    await writeAudit(rawDb, {
      ...auditCtx(req),
      action: "material_id_template.set_default",
      entityType: "material_id_template",
      entityId: String(id),
      entityLabel: row.name,
      targetType: "material_id_templates",
      targetId: id,
      before: { is_default: existing.is_default },
      after: { is_default: row.is_default },
      changedFields: ["is_default"],
      fieldChanges: [{ field: "is_default", old: existing.is_default, new: row.is_default }],
    });
  }

  res.json(parseRow(row));
});

/**
 * Preview a Material ID WITHOUT consuming a sequence number.
 *
 * Uses the stored template_string by default; a `template_string` in the body
 * overrides it, for live preview while editing. Same contract as
 * approval-code-templates.ts's /preview, including that the previewed sequence
 * is counter + 1 — what the NEXT document would get — rather than a fake value.
 */
router.post("/:id/preview", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const tpl = await req.tenantDb!.get<MaterialIdTemplateRow>(`${SELECT_COLS} WHERE id = ?`, [id]);
  if (!tpl) { res.status(404).json({ error: "not_found" }); return; }

  const body = req.body ?? {};
  const overrideTemplate: string | undefined =
    typeof body.template_string === "string" && body.template_string.trim()
      ? body.template_string
      : undefined;

  const sample: Partial<CodeGenerationContext> = body.sampleContext ?? {};
  const ctx: CodeGenerationContext = {
    tenant: sample.tenant ?? { id_prefix: "HET" },
    molecule: sample.molecule,
    brand: sample.brand,
    country: sample.country,
    audience: sample.audience,
    channel: sample.channel,
    asset_type: sample.asset_type,
    document: sample.document,
    sequence: typeof sample.sequence === "number" ? sample.sequence : tpl.sequence_counter + 1,
    now: sample.now ? new Date(sample.now) : new Date(),
  };

  try {
    const out = interpretTemplate(overrideTemplate ?? tpl.template_string, ctx);
    res.json({
      material_id: out.code,
      usedPlaceholders: out.usedPlaceholders,
      previewSequence: ctx.sequence,
    });
  } catch (e) {
    res.status(400).json({ error: (e as Error).message });
  }
});

export default router;
