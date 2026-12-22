import { Router, type IRouter, type Request, type Response } from "express";
import { withTransaction } from "../../db/pg/index";
import { getTenantDb } from "../../db/pg/tenantDb";
import { PRODUCTS_DISABLED_MESSAGE, fieldTypeAllowed, isProductsEnabledFor } from "../../services/productsFeature";

const router: IRouter = Router();

const FIELD_TYPES = new Set([
  "text", "long_text", "number", "date", "single_select", "multi_select",
  "user_picker", "role_picker",
  "brand_picker", "molecule_picker",
  "therapy_area_picker", "therapy_area_multi_picker",
  "country_picker", "country_multi_picker",
  "language_picker", "sku_picker",
  // A product row of the document's brand (Reference Data > Products). Only on content types an administrator adds it to.
  "product_picker",
  "audience_picker", "channel_picker",
  "claim_reference", "pi_section_picker", "file_upload",
  "lookup",
]);

function kebab(s: string): string {
  return s.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/**
 * The classification of a material type: "promotional", "non_promotional", or none. The documents created under it
 * take it as their content type, so an admin sets it deliberately. undefined = not sent (an update keeps what it has).
 */
function parseContentTypeFlag(raw: unknown): { ok: true; value: string | null | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null || raw === "") return { ok: true, value: null };
  if (raw === "promotional" || raw === "non_promotional") return { ok: true, value: raw };
  return { ok: false };
}

function safeJsonParse<T>(s: string | null | undefined, fb: T): T {
  try { return JSON.parse(s ?? "null") ?? fb; } catch { return fb; }
}

interface ObjectTypeRow {
  id: number;
  tenant_id: number;
  name: string;
  slug: string;
  icon: string | null;
  id_prefix: string;
  default_expiry_months: number;
  description: string | null;
  /** promotional / non_promotional, or null = not classified (treated as promotional). */
  content_type_flag: string | null;
  created_at: string;
}

interface DocumentTypeMini {
  id: number;
  type_label: string;
  category: string | null;
}

function parseDocumentTypeIds(raw: unknown): number[] | { error: string } {
  if (raw == null) return [];
  if (!Array.isArray(raw)) return { error: "document_type_ids must be an array" };
  const ids: number[] = [];
  const seen = new Set<number>();
  for (const item of raw) {
    const id = Number(item);
    if (!Number.isInteger(id) || id <= 0) return { error: "invalid_document_type_id" };
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

async function validateDocumentTypeIds(
  req: Request,
  documentTypeIds: number[],
): Promise<true | { error: string }> {
  for (const id of documentTypeIds) {
    const row = await req.tenantDb!.get<{ id: number }>(
      "SELECT id FROM content_taxonomy WHERE id = ?",
      [id],
    );
    if (!row) return { error: `invalid_document_type_id:${id}` };
  }
  return true;
}

async function listDocumentTypesForObjectType(req: Request, objectTypeId: number): Promise<DocumentTypeMini[]> {
  return req.tenantDb!.all<DocumentTypeMini>(
    `SELECT id, type_label, category
       FROM content_taxonomy
      WHERE id IN (SELECT document_type_id FROM object_type_document_types WHERE object_type_id = ?)
      ORDER BY type_label ASC`,
    [objectTypeId],
  );
}

async function syncObjectTypeDocumentTypes(
  req: Request,
  objectTypeId: number,
  documentTypeIds: number[],
): Promise<void> {
  const tenantId = req.tenantId;
  if (tenantId == null) throw new Error("missing_tenant_id");

  await req.tenantDb!.run("DELETE FROM object_type_document_types WHERE object_type_id = ?", [objectTypeId]);
  for (const documentTypeId of documentTypeIds) {
    await req.tenantDb!.raw.run(
      `INSERT INTO object_type_document_types (tenant_id, object_type_id, document_type_id)
       VALUES (?, ?, ?)
       ON CONFLICT DO NOTHING`,
      [tenantId, objectTypeId, documentTypeId],
    );
  }
}

async function enrichObjectType(req: Request, row: ObjectTypeRow & { field_count?: number }) {
  const documentTypes = await listDocumentTypesForObjectType(req, row.id);
  return {
    ...row,
    document_type_ids: documentTypes.map((d) => d.id),
    document_types: documentTypes,
  };
}

interface FieldDefRow {
  id: number;
  tenant_id: number;
  object_type_id: number;
  name: string;
  slug: string;
  field_type: string;
  required: number;
  order_index: number;
  config_json: string;
  created_at: string;
}

const OT_SELECT = "SELECT id, tenant_id, name, slug, icon, id_prefix, default_expiry_months, description, content_type_flag, created_at FROM object_types";
const FD_SELECT = "SELECT id, tenant_id, object_type_id, name, slug, field_type, required, order_index, config_json, created_at FROM field_definitions";

function parseField(row: FieldDefRow) {
  return {
    ...row,
    required: !!row.required,
    config_json: safeJsonParse<Record<string, unknown>>(row.config_json, {}),
  };
}

router.get("/", async (req: Request, res: Response) => {
  // Reverted to original subquery form now that tenantDb uses an AST-based
  // injector. Both `object_types` and the inner `field_definitions` reference
  // get their own tenant_id predicate at the correct depth.
  const rows = await req.tenantDb!.all<ObjectTypeRow & { field_count: number }>(
    `SELECT ot.id, ot.tenant_id, ot.name, ot.slug, ot.icon, ot.id_prefix, ot.default_expiry_months, ot.description, ot.content_type_flag, ot.created_at,
            (SELECT COUNT(*) FROM field_definitions fd WHERE fd.object_type_id = ot.id) AS field_count
     FROM object_types ot ORDER BY ot.name`,
  );
  res.json(await Promise.all(rows.map((r) => enrichObjectType(req, r))));
});

router.get("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const row = await req.tenantDb!.get<ObjectTypeRow>(`${OT_SELECT} WHERE id = ?`, [id]);
  if (!row) { res.status(404).json({ error: "not_found" }); return; }
  res.json(await enrichObjectType(req, row));
});

router.post("/", async (req: Request, res: Response) => {
  const { name, slug, icon, id_prefix, default_expiry_months = 24, description, document_type_ids: rawDocumentTypeIds } = req.body ?? {};
  if (!name || typeof name !== "string" || !name.trim()) {
    res.status(400).json({ error: "name is required" }); return;
  }
  if (!id_prefix || typeof id_prefix !== "string" || !id_prefix.trim()) {
    res.status(400).json({ error: "id_prefix is required" }); return;
  }
  const flag = parseContentTypeFlag((req.body ?? {}).content_type_flag);
  if (!flag.ok) { res.status(400).json({ error: "content_type_flag must be promotional, non_promotional or empty" }); return; }
  const finalSlug = (typeof slug === "string" && slug.trim()) ? kebab(slug) : kebab(name);
  if (!finalSlug) { res.status(400).json({ error: "slug could not be generated" }); return; }

  const conflict = await req.tenantDb!.get<{ id: number }>(`${OT_SELECT} WHERE slug = ?`, [finalSlug]);
  if (conflict) { res.status(409).json({ error: "slug already exists for this tenant" }); return; }

  const documentTypeIds = parseDocumentTypeIds(rawDocumentTypeIds);
  if (!Array.isArray(documentTypeIds)) { res.status(400).json({ error: documentTypeIds.error }); return; }
  const docTypesOk = await validateDocumentTypeIds(req, documentTypeIds);
  if (docTypesOk !== true) { res.status(400).json({ error: docTypesOk.error }); return; }

  const result = await req.tenantDb!.run(
    "INSERT INTO object_types (name, slug, icon, id_prefix, default_expiry_months, description, content_type_flag) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [name.trim(), finalSlug, icon ?? null, id_prefix.trim(), Number(default_expiry_months) || 24, description ?? null, flag.value ?? null],
  );
  const newId = Number(result.lastInsertRowid);
  await syncObjectTypeDocumentTypes(req, newId, documentTypeIds);
  const row = await req.tenantDb!.get<ObjectTypeRow>(`${OT_SELECT} WHERE id = ?`, [newId]);
  res.status(201).json(await enrichObjectType(req, row!));
});

router.put("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<ObjectTypeRow>(`${OT_SELECT} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const { name, slug, icon, id_prefix, default_expiry_months = 24, description, document_type_ids: rawDocumentTypeIds } = req.body ?? {};
  if (!name || typeof name !== "string" || !name.trim()) {
    res.status(400).json({ error: "name is required" }); return;
  }
  if (!id_prefix || typeof id_prefix !== "string" || !id_prefix.trim()) {
    res.status(400).json({ error: "id_prefix is required" }); return;
  }
  const flag = parseContentTypeFlag((req.body ?? {}).content_type_flag);
  if (!flag.ok) { res.status(400).json({ error: "content_type_flag must be promotional, non_promotional or empty" }); return; }
  const newFlag = flag.value === undefined ? existing.content_type_flag : flag.value;
  const newSlug = (typeof slug === "string" && slug.trim()) ? kebab(slug) : existing.slug;
  if (newSlug !== existing.slug) {
    const conflict = await req.tenantDb!.get<{ id: number }>(`${OT_SELECT} WHERE slug = ? AND id != ?`, [newSlug, id]);
    if (conflict) { res.status(409).json({ error: "slug already exists for this tenant" }); return; }
  }

  let documentTypeIds: number[] | null = null;
  if (rawDocumentTypeIds !== undefined) {
    const parsed = parseDocumentTypeIds(rawDocumentTypeIds);
    if (!Array.isArray(parsed)) { res.status(400).json({ error: parsed.error }); return; }
    const docTypesOk = await validateDocumentTypeIds(req, parsed);
    if (docTypesOk !== true) { res.status(400).json({ error: docTypesOk.error }); return; }
    documentTypeIds = parsed;
  }

  await req.tenantDb!.run(
    "UPDATE object_types SET name = ?, slug = ?, icon = ?, id_prefix = ?, default_expiry_months = ?, description = ?, content_type_flag = ? WHERE id = ?",
    [name.trim(), newSlug, icon ?? null, id_prefix.trim(), Number(default_expiry_months) || 24, description ?? null, newFlag, id],
  );
  if (documentTypeIds != null) {
    await syncObjectTypeDocumentTypes(req, id, documentTypeIds);
  }
  const row = await req.tenantDb!.get<ObjectTypeRow>(`${OT_SELECT} WHERE id = ?`, [id]);
  res.json(await enrichObjectType(req, row!));
});

router.delete("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<{ id: number }>(`${OT_SELECT} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }
  try {
    // Explicit cleanup of child fields (works regardless of PRAGMA foreign_keys state)
    await req.tenantDb!.run("DELETE FROM field_definitions WHERE object_type_id = ?", [id]);
    await req.tenantDb!.run("DELETE FROM object_types WHERE id = ?", [id]);
    res.json({ ok: true });
  } catch (err: unknown) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "23503") {
      res.status(409).json({ error: "Cannot delete object type with linked records." });
    } else { throw err; }
  }
});

// ---------- Field definitions ----------

router.get("/:id/fields", async (req: Request, res: Response) => {
  const objectTypeId = Number(req.params.id);
  if (!Number.isFinite(objectTypeId)) { res.status(400).json({ error: "invalid_id" }); return; }
  const ot = await req.tenantDb!.get<{ id: number }>(`${OT_SELECT} WHERE id = ?`, [objectTypeId]);
  if (!ot) { res.status(404).json({ error: "object_type_not_found" }); return; }
  // A Product field (migration 155) is hidden here too while the tenant's product master is off: it stays on the content
  // type and shows again when the switch is turned on.
  const productsOn = await isProductsEnabledFor(req.tenantDb!);
  const rows = (await req.tenantDb!.all<FieldDefRow>(
    `${FD_SELECT} WHERE object_type_id = ? ORDER BY order_index ASC, id ASC`,
    [objectTypeId],
  )).filter((r) => fieldTypeAllowed(r.field_type, productsOn));
  res.json(rows.map(parseField));
});

router.post("/:id/fields", async (req: Request, res: Response) => {
  const objectTypeId = Number(req.params.id);
  if (!Number.isFinite(objectTypeId)) { res.status(400).json({ error: "invalid_id" }); return; }
  const ot = await req.tenantDb!.get<{ id: number }>(`${OT_SELECT} WHERE id = ?`, [objectTypeId]);
  if (!ot) { res.status(404).json({ error: "object_type_not_found" }); return; }

  const { name, slug, field_type, required = false, config_json = {} } = req.body ?? {};
  if (!name || typeof name !== "string" || !name.trim()) {
    res.status(400).json({ error: "name is required" }); return;
  }
  if (!field_type || !FIELD_TYPES.has(field_type)) {
    res.status(400).json({ error: "invalid field_type" }); return;
  }
  if (!fieldTypeAllowed(field_type, await isProductsEnabledFor(req.tenantDb!))) {
    res.status(400).json({ error: "products_disabled", message: PRODUCTS_DISABLED_MESSAGE }); return;
  }
  const finalSlug = (typeof slug === "string" && slug.trim()) ? kebab(slug) : kebab(name);
  if (!finalSlug) { res.status(400).json({ error: "slug could not be generated" }); return; }

  const conflict = await req.tenantDb!.get<{ id: number }>(
    `${FD_SELECT} WHERE object_type_id = ? AND slug = ?`, [objectTypeId, finalSlug],
  );
  if (conflict) { res.status(409).json({ error: "slug already exists for this object type" }); return; }

  const maxRow = await req.tenantDb!.get<{ m: number | null }>(
    "SELECT MAX(order_index) AS m FROM field_definitions WHERE object_type_id = ?", [objectTypeId],
  );
  const nextOrder = (maxRow?.m ?? -1) + 1;

  const result = await req.tenantDb!.run(
    "INSERT INTO field_definitions (object_type_id, name, slug, field_type, required, order_index, config_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [objectTypeId, name.trim(), finalSlug, field_type, required ? 1 : 0, nextOrder, JSON.stringify(config_json ?? {})],
  );
  const row = await req.tenantDb!.get<FieldDefRow>(`${FD_SELECT} WHERE id = ?`, [result.lastInsertRowid]);
  res.status(201).json(parseField(row!));
});

// REORDER must be declared BEFORE the /:fieldId route, otherwise "reorder" matches :fieldId
router.put("/:id/fields/reorder", async (req: Request, res: Response) => {
  const objectTypeId = Number(req.params.id);
  if (!Number.isFinite(objectTypeId)) { res.status(400).json({ error: "invalid_id" }); return; }
  const ot = await req.tenantDb!.get<{ id: number }>(`${OT_SELECT} WHERE id = ?`, [objectTypeId]);
  if (!ot) { res.status(404).json({ error: "object_type_not_found" }); return; }

  const body = req.body;
  if (!Array.isArray(body)) { res.status(400).json({ error: "body must be an array" }); return; }

  for (const item of body) {
    if (!item || typeof item.id !== "number" || typeof item.order_index !== "number") {
      res.status(400).json({ error: "each item must have numeric id and order_index" }); return;
    }
    const f = await req.tenantDb!.get<{ id: number }>(
      `${FD_SELECT} WHERE id = ? AND object_type_id = ?`, [item.id, objectTypeId],
    );
    if (!f) { res.status(400).json({ error: `field ${item.id} not in this object type` }); return; }
  }

  await withTransaction(async (tx) => {
    const tdb = getTenantDb(tx, req.tenantId!);
    for (const it of body as Array<{ id: number; order_index: number }>) {
      await tdb.run(
        "UPDATE field_definitions SET order_index = ? WHERE id = ? AND object_type_id = ?",
        [it.order_index, it.id, objectTypeId],
      );
    }
  });

  const rows = await req.tenantDb!.all<FieldDefRow>(
    `${FD_SELECT} WHERE object_type_id = ? ORDER BY order_index ASC, id ASC`, [objectTypeId],
  );
  res.json(rows.map(parseField));
});

router.put("/:id/fields/:fieldId", async (req: Request, res: Response) => {
  const objectTypeId = Number(req.params.id);
  const fieldId = Number(req.params.fieldId);
  if (!Number.isFinite(objectTypeId) || !Number.isFinite(fieldId)) {
    res.status(400).json({ error: "invalid_id" }); return;
  }
  const existing = await req.tenantDb!.get<FieldDefRow>(
    `${FD_SELECT} WHERE id = ? AND object_type_id = ?`, [fieldId, objectTypeId],
  );
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }

  const { name, slug, field_type, required = false, config_json = {} } = req.body ?? {};
  if (!name || typeof name !== "string" || !name.trim()) {
    res.status(400).json({ error: "name is required" }); return;
  }
  if (!field_type || !FIELD_TYPES.has(field_type)) {
    res.status(400).json({ error: "invalid field_type" }); return;
  }
  // An existing Product field may be edited (renamed, made optional) and deleted; no field may BECOME one while off.
  if (field_type !== existing.field_type && !fieldTypeAllowed(field_type, await isProductsEnabledFor(req.tenantDb!))) {
    res.status(400).json({ error: "products_disabled", message: PRODUCTS_DISABLED_MESSAGE }); return;
  }
  const newSlug = (typeof slug === "string" && slug.trim()) ? kebab(slug) : existing.slug;
  if (newSlug !== existing.slug) {
    const conflict = await req.tenantDb!.get<{ id: number }>(
      `${FD_SELECT} WHERE object_type_id = ? AND slug = ? AND id != ?`,
      [objectTypeId, newSlug, fieldId],
    );
    if (conflict) { res.status(409).json({ error: "slug already exists for this object type" }); return; }
  }

  await req.tenantDb!.run(
    "UPDATE field_definitions SET name = ?, slug = ?, field_type = ?, required = ?, config_json = ? WHERE id = ? AND object_type_id = ?",
    [name.trim(), newSlug, field_type, required ? 1 : 0, JSON.stringify(config_json ?? {}), fieldId, objectTypeId],
  );
  const row = await req.tenantDb!.get<FieldDefRow>(`${FD_SELECT} WHERE id = ?`, [fieldId]);
  res.json(parseField(row!));
});

router.delete("/:id/fields/:fieldId", async (req: Request, res: Response) => {
  const objectTypeId = Number(req.params.id);
  const fieldId = Number(req.params.fieldId);
  if (!Number.isFinite(objectTypeId) || !Number.isFinite(fieldId)) {
    res.status(400).json({ error: "invalid_id" }); return;
  }
  const existing = await req.tenantDb!.get<{ id: number }>(
    `${FD_SELECT} WHERE id = ? AND object_type_id = ?`, [fieldId, objectTypeId],
  );
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }
  await req.tenantDb!.run("DELETE FROM field_definitions WHERE id = ? AND object_type_id = ?", [fieldId, objectTypeId]);
  res.json({ ok: true });
});

export default router;
