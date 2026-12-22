/**
 * Controlled vocabularies admin CRUD — Roadmap #23.
 *
 * Mounted at /api/admin/controlled-vocabularies (see admin/index.ts).
 *
 * READS are open to any authenticated tenant user, WRITES are tenant-admin
 * only. That split is not the default for this directory, so it is worth
 * saying why: the field-definition editor has to list vocabularies so an admin
 * can point a field at one, but so does anything that wants to render a
 * vocabulary's labels — and a vocabulary is a list of terminology, not a
 * credential or a permission. Governing WHICH terms exist is the admin act,
 * and that is what the gate protects.
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../db/pg/index.js";
import { requireTenantAdmin } from "../../middleware/requireTenantAdmin.js";
import { writeAudit } from "../../services/audit.js";
import {
  VocabularyError,
  addValue,
  createVocabulary,
  deleteVocabulary,
  getVocabulary,
  listValues,
  listVocabularies,
  listVocabularyCapableFields,
  renameVocabulary,
  setFieldVocabulary,
  updateValue,
} from "../../services/controlledVocabulary.js";

const router: IRouter = Router();

function parseId(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Map a VocabularyError onto an HTTP status, as documentBinders.ts does. */
function sendVocabError(res: Response, e: VocabularyError): void {
  const status =
    e.code === "vocabulary_not_found" || e.code === "value_not_found"
      ? 404
      : e.code === "name_taken" || e.code === "slug_taken" || e.code === "value_taken"
        ? 409
        : 400;
  res.status(status).json({ error: e.code, message: e.message });
}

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

// ---------------------------------------------------------------------------
// Reads — any authenticated tenant user.
// ---------------------------------------------------------------------------

router.get("/", async (req: Request, res: Response) => {
  res.json({ vocabularies: await listVocabularies(req.tenantDb!) });
});

/**
 * Every select-type field in the tenant with its current vocabulary link.
 *
 * Mounted BEFORE /:id so "fields" is not parsed as an id.
 */
router.get("/fields", async (req: Request, res: Response) => {
  res.json({ fields: await listVocabularyCapableFields(req.tenantDb!) });
});

router.get("/:id", async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const vocab = await getVocabulary(req.tenantDb!, id);
  if (!vocab) { res.status(404).json({ error: "vocabulary_not_found" }); return; }
  // `?active_only=1` gives the form-facing list; the default gives the admin
  // view, which must show retired values so they can be reactivated.
  const activeOnly = req.query.active_only === "1" || req.query.active_only === "true";
  res.json({ vocabulary: vocab, values: await listValues(req.tenantDb!, id, { activeOnly }) });
});

// ---------------------------------------------------------------------------
// Writes — tenant admin only.
// ---------------------------------------------------------------------------

/**
 * Attach a field to a vocabulary, or detach it with null.
 *
 * Lives here rather than in admin/object-types.ts's field CRUD because that
 * editor writes config_json from typed controls with no surface for an
 * arbitrary key, and because "which fields should use this list?" is the more
 * natural direction for an admin governing terminology.
 */
router.patch("/fields/:fieldId", requireTenantAdmin, async (req: Request, res: Response) => {
  const fieldId = parseId(req.params.fieldId);
  if (fieldId === null) { res.status(400).json({ error: "invalid_id" }); return; }

  const raw = (req.body ?? {}).vocabulary_id as unknown;
  let vocabularyId: number | null;
  if (raw === null) {
    vocabularyId = null;
  } else {
    const parsed = parseId(raw);
    if (parsed === null) {
      res.status(400).json({ error: "vocabulary_id must be a positive integer or null" });
      return;
    }
    vocabularyId = parsed;
  }

  try {
    const field = await setFieldVocabulary(req.tenantDb!, fieldId, vocabularyId);
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: vocabularyId === null
        ? "controlled_vocabulary.field.detach"
        : "controlled_vocabulary.field.attach",
      entityType: "field_definition",
      entityId: String(fieldId),
      entityLabel: field ? `${field.object_type_name} — ${field.name}` : String(fieldId),
      targetType: "field_definition",
      targetId: fieldId,
      after: { field_id: fieldId, vocabulary_id: vocabularyId },
      fieldChanges: [{
        field: "vocabulary_id",
        old: null,
        new: vocabularyId === null ? null : String(vocabularyId),
      }],
    }).catch(() => undefined);
    res.json({ field });
  } catch (e) {
    if (e instanceof VocabularyError) { sendVocabError(res, e); return; }
    throw e;
  }
});

router.post("/", requireTenantAdmin, async (req: Request, res: Response) => {
  const { name, slug } = (req.body ?? {}) as { name?: unknown; slug?: unknown };
  try {
    const vocab = await createVocabulary(req.tenantDb!, {
      name: typeof name === "string" ? name : "",
      slug: typeof slug === "string" ? slug : undefined,
    });
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "controlled_vocabulary.create",
      entityType: "controlled_vocabulary",
      entityId: String(vocab.id),
      entityLabel: vocab.name,
      targetType: "controlled_vocabulary",
      targetId: vocab.id,
      after: { id: vocab.id, name: vocab.name, slug: vocab.slug },
    }).catch(() => undefined);
    res.status(201).json({ vocabulary: vocab });
  } catch (e) {
    if (e instanceof VocabularyError) { sendVocabError(res, e); return; }
    throw e;
  }
});

router.patch("/:id", requireTenantAdmin, async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const { name } = (req.body ?? {}) as { name?: unknown };
  if (typeof name !== "string") {
    res.status(400).json({ error: "name is required" }); return;
  }
  const before = await getVocabulary(req.tenantDb!, id);
  try {
    const vocab = await renameVocabulary(req.tenantDb!, id, name);
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "controlled_vocabulary.rename",
      entityType: "controlled_vocabulary",
      entityId: String(id),
      entityLabel: vocab.name,
      targetType: "controlled_vocabulary",
      targetId: id,
      before: before ? { name: before.name } : undefined,
      after: { name: vocab.name },
      fieldChanges: [{ field: "name", old: before?.name ?? null, new: vocab.name }],
    }).catch(() => undefined);
    res.json({ vocabulary: vocab });
  } catch (e) {
    if (e instanceof VocabularyError) { sendVocabError(res, e); return; }
    throw e;
  }
});

router.delete("/:id", requireTenantAdmin, async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const before = await getVocabulary(req.tenantDb!, id);
  try {
    await deleteVocabulary(req.tenantDb!, id);
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "controlled_vocabulary.delete",
      entityType: "controlled_vocabulary",
      entityId: String(id),
      entityLabel: before?.name ?? String(id),
      targetType: "controlled_vocabulary",
      targetId: id,
      before: before ? { id, name: before.name, slug: before.slug } : undefined,
    }).catch(() => undefined);
    res.status(204).end();
  } catch (e) {
    if (e instanceof VocabularyError) { sendVocabError(res, e); return; }
    throw e;
  }
});

// ---------------------------------------------------------------------------
// Values.
// ---------------------------------------------------------------------------

router.post("/:id/values", requireTenantAdmin, async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  if (id === null) { res.status(400).json({ error: "invalid_id" }); return; }
  const { value, label, order_index } = (req.body ?? {}) as {
    value?: unknown; label?: unknown; order_index?: unknown;
  };
  try {
    const row = await addValue(req.tenantDb!, id, {
      value: typeof value === "string" ? value : "",
      label: typeof label === "string" ? label : undefined,
      order_index: typeof order_index === "number" ? order_index : undefined,
    });
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: "controlled_vocabulary.value.add",
      entityType: "controlled_vocabulary_value",
      entityId: String(row.id),
      entityLabel: `${row.value} — ${row.label}`,
      targetType: "controlled_vocabulary",
      targetId: id,
      after: { id: row.id, value: row.value, label: row.label },
    }).catch(() => undefined);
    res.status(201).json({ value: row });
  } catch (e) {
    if (e instanceof VocabularyError) { sendVocabError(res, e); return; }
    throw e;
  }
});

/**
 * PATCH a value's label, order or active flag.
 *
 * `value` is deliberately not accepted: it is the string already stored in
 * every document's data_json that selected it. See updateValue's comment.
 */
router.patch("/:id/values/:valueId", requireTenantAdmin, async (req: Request, res: Response) => {
  const id = parseId(req.params.id);
  const valueId = parseId(req.params.valueId);
  if (id === null || valueId === null) { res.status(400).json({ error: "invalid_id" }); return; }

  const body = (req.body ?? {}) as {
    label?: unknown; order_index?: unknown; is_active?: unknown;
  };
  if (body.is_active !== undefined && typeof body.is_active !== "boolean") {
    res.status(400).json({ error: "is_active must be a boolean" }); return;
  }
  if (body.label !== undefined && typeof body.label !== "string") {
    res.status(400).json({ error: "label must be a string" }); return;
  }

  try {
    const row = await updateValue(req.tenantDb!, id, valueId, {
      label: typeof body.label === "string" ? body.label : undefined,
      order_index: typeof body.order_index === "number" ? body.order_index : undefined,
      is_active: typeof body.is_active === "boolean" ? body.is_active : undefined,
    });
    void writeAudit(rawDb, {
      ...auditCtx(req),
      action: row.is_active === 1
        ? "controlled_vocabulary.value.update"
        : "controlled_vocabulary.value.deactivate",
      entityType: "controlled_vocabulary_value",
      entityId: String(row.id),
      entityLabel: `${row.value} — ${row.label}`,
      targetType: "controlled_vocabulary",
      targetId: id,
      after: { id: row.id, value: row.value, label: row.label, is_active: row.is_active },
    }).catch(() => undefined);
    res.json({ value: row });
  } catch (e) {
    if (e instanceof VocabularyError) { sendVocabError(res, e); return; }
    throw e;
  }
});

export default router;
