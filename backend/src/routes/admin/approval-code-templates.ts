import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb, withTransaction } from "../../db/pg/index.js";
import { fieldChangesFrom, writeAudit } from "../../services/audit.js";
import {
  interpretTemplate,
  setDefaultTemplate,
  generateAndPersistCode,
  type CodeGenerationContext,
} from "../../services/approvalCode.js";

const router: IRouter = Router();

interface TemplateRow {
  id: number;
  tenant_id: number;
  object_type_id: number;
  name: string;
  template_string: string;
  is_default: number;
  sequence_counter: number;
  created_at: string;
}

const SELECT_COLS =
  "SELECT id, tenant_id, object_type_id, name, template_string, is_default, sequence_counter, created_at FROM approval_code_templates";

// Roadmap #84 — "config changes". The approval code is the artefact an
// inspector is shown as evidence of MLR sign-off, and the format it is minted
// in was configurable without any record of who changed it or to what. Issuing
// a code is already audited (services/approvalCode.ts writes
// approval_code.grant); changing the RULE that generates them was not. Same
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

/** The template fields worth diffing. sequence_counter is state, not config. */
function templateSnapshot(r: TemplateRow): Record<string, unknown> {
  return {
    object_type_id: r.object_type_id,
    name: r.name,
    template_string: r.template_string,
    is_default: r.is_default,
  };
}

function parseRow(r: TemplateRow) {
  return { ...r, is_default: !!r.is_default };
}

router.get("/", async (req: Request, res: Response) => {
  const objectTypeId = req.query.object_type_id;
  let rows: TemplateRow[];
  if (objectTypeId !== undefined) {
    const id = Number(objectTypeId);
    if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_object_type_id" }); return; }
    rows = await req.tenantDb!.all<TemplateRow>(
      `${SELECT_COLS} WHERE object_type_id = ? ORDER BY name`,
      [id],
    );
  } else {
    rows = await req.tenantDb!.all<TemplateRow>(`${SELECT_COLS} ORDER BY name`);
  }
  res.json(rows.map(parseRow));
});

router.get("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const row = await req.tenantDb!.get<TemplateRow>(`${SELECT_COLS} WHERE id = ?`, [id]);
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

  // Validate template by interpreting with a probe context — surfaces
  // unrecognized placeholders as a clean 400 instead of runtime errors later.
  try {
    interpretTemplate(template_string, {
      tenant: { id_prefix: "XXX" },
      sequence: 0,
      now: new Date(),
    });
  } catch (e) {
    res.status(400).json({ error: (e as Error).message }); return;
  }

  const ot = await req.tenantDb!.get<{ id: number }>(
    "SELECT id FROM object_types WHERE id = ?", [object_type_id],
  );
  if (!ot) { res.status(400).json({ error: "object_type not found in tenant" }); return; }

  const conflict = await req.tenantDb!.get<{ id: number }>(
    `${SELECT_COLS} WHERE object_type_id = ? AND name = ?`,
    [object_type_id, name.trim()],
  );
  if (conflict) { res.status(409).json({ error: "name already exists for this object type" }); return; }

  let newId: number;
  try {
    const r = await req.tenantDb!.run(
      "INSERT INTO approval_code_templates (object_type_id, name, template_string, is_default, sequence_counter) VALUES (?, ?, ?, ?, 0)",
      [object_type_id, name.trim(), template_string.trim(), is_default ? 1 : 0],
    );
    newId = Number(r.lastInsertRowid);
  } catch (e) {
    res.status(500).json({ error: (e as Error).message }); return;
  }

  if (is_default) {
    await setDefaultTemplate(rawDb, req.tenantId!, newId);
  }

  const row = (await req.tenantDb!.get<TemplateRow>(`${SELECT_COLS} WHERE id = ?`, [newId]))!;

  await writeAudit(rawDb, {
    ...auditCtx(req),
    action: "approval_code_template.create",
    entityType: "approval_code_template",
    entityId: String(newId),
    entityLabel: row.name,
    targetType: "approval_code_templates",
    targetId: newId,
    after: templateSnapshot(row),
  });

  res.status(201).json(parseRow(row));
});

router.put("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<TemplateRow>(`${SELECT_COLS} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const { name, template_string, is_default = false } = req.body ?? {};
  if (!name || typeof name !== "string" || !name.trim()) {
    res.status(400).json({ error: "name is required" }); return;
  }
  if (!template_string || typeof template_string !== "string" || !template_string.trim()) {
    res.status(400).json({ error: "template_string is required" }); return;
  }
  try {
    interpretTemplate(template_string, {
      tenant: { id_prefix: "XXX" },
      sequence: 0,
      now: new Date(),
    });
  } catch (e) {
    res.status(400).json({ error: (e as Error).message }); return;
  }

  if (name.trim() !== existing.name) {
    const conflict = await req.tenantDb!.get<{ id: number }>(
      `${SELECT_COLS} WHERE object_type_id = ? AND name = ? AND id != ?`,
      [existing.object_type_id, name.trim(), id],
    );
    if (conflict) { res.status(409).json({ error: "name already exists for this object type" }); return; }
  }

  await req.tenantDb!.run(
    "UPDATE approval_code_templates SET name = ?, template_string = ?, is_default = ? WHERE id = ?",
    [name.trim(), template_string.trim(), is_default ? 1 : 0, id],
  );

  if (is_default) {
    await setDefaultTemplate(rawDb, req.tenantId!, id);
  }

  const row = (await req.tenantDb!.get<TemplateRow>(`${SELECT_COLS} WHERE id = ?`, [id]))!;

  // No row when nothing changed — see admin/users.ts's header on no-op updates.
  const { changedFields, fieldChanges } = fieldChangesFrom(templateSnapshot(existing), templateSnapshot(row));
  if (fieldChanges.length > 0) {
    await writeAudit(rawDb, {
      ...auditCtx(req),
      action: "approval_code_template.update",
      entityType: "approval_code_template",
      entityId: String(id),
      entityLabel: row.name,
      targetType: "approval_code_templates",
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
  const existing = await req.tenantDb!.get<TemplateRow>(`${SELECT_COLS} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }
  // Block delete if codes already issued from this template
  const used = await req.tenantDb!.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM approval_codes WHERE template_id = ?", [id],
  );
  if ((used?.n ?? 0) > 0) {
    res.status(409).json({ error: "Cannot delete template — codes have already been issued from it." });
    return;
  }
  await req.tenantDb!.run("DELETE FROM approval_code_templates WHERE id = ?", [id]);

  await writeAudit(rawDb, {
    ...auditCtx(req),
    action: "approval_code_template.delete",
    entityType: "approval_code_template",
    entityId: String(id),
    entityLabel: existing.name,
    targetType: "approval_code_templates",
    targetId: id,
    // The whole row: once it is deleted this entry is the only record of what
    // format the codes already out there were minted in.
    before: templateSnapshot(existing),
  });

  res.json({ ok: true });
});

router.post("/:id/set-default", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<TemplateRow>(`${SELECT_COLS} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }
  await setDefaultTemplate(rawDb, req.tenantId!, id);
  const row = (await req.tenantDb!.get<TemplateRow>(`${SELECT_COLS} WHERE id = ?`, [id]))!;

  if (existing.is_default !== row.is_default) {
    await writeAudit(rawDb, {
      ...auditCtx(req),
      action: "approval_code_template.set_default",
      entityType: "approval_code_template",
      entityId: String(id),
      entityLabel: row.name,
      targetType: "approval_code_templates",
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
 * Preview a code WITHOUT incrementing the sequence counter. Uses the
 * stored template_string by default; if a `template_string` override is
 * provided in the body, uses that (useful for live preview during editing).
 */
router.post("/:id/preview", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const tpl = await req.tenantDb!.get<TemplateRow>(`${SELECT_COLS} WHERE id = ?`, [id]);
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
    res.json({ code: out.code, usedPlaceholders: out.usedPlaceholders, previewSequence: ctx.sequence });
  } catch (e) {
    res.status(400).json({ error: (e as Error).message });
  }
});

/**
 * Test/runtime endpoint: generate AND persist a real code (increments the
 * sequence counter). Used by Step 11's transition engine and by the
 * verification scripts in this step. Tenant-scoped, requires auth.
 */
router.post("/:id/generate", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const tpl = await req.tenantDb!.get<TemplateRow>(`${SELECT_COLS} WHERE id = ?`, [id]);
  if (!tpl) { res.status(404).json({ error: "not_found" }); return; }

  const body = req.body ?? {};
  const sample: Partial<CodeGenerationContext> = body.context ?? {};
  const ctx = {
    tenant: sample.tenant ?? { id_prefix: "HET" },
    molecule: sample.molecule,
    brand: sample.brand,
    country: sample.country,
    audience: sample.audience,
    channel: sample.channel,
    asset_type: sample.asset_type,
    document: sample.document,
    now: sample.now ? new Date(sample.now) : new Date(),
  };

  try {
    const result = await withTransaction((tx) =>
      generateAndPersistCode(
        tx,
        req.tenantId!,
        id,
        ctx,
        {
          documentId: body.documentId ?? null,
          documentVersionId: body.documentVersionId ?? null,
          issuedByUserId: req.session.userId ?? null,
          expiryDate: body.expiryDate ?? null,
        },
      ),
    );
    res.status(201).json(result);
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

export default router;
