import { Router, type IRouter, type Request, type Response } from "express";
import { db as rawDb } from "../../../db/pg/index.js";
import { SkuCodeError } from "../../../services/skuCodeTemplates.js";
import { createCustomSku, parseSkuVariant, previewCustomSkuCode, resolveSkuProduct } from "../../../services/skuCustomCodes.js";
import { describeSkuUsage, skuUsage, skuUsageCounts, usageOf, type SkuUsage } from "../../../services/skuUsage.js";
import { isProductsEnabledFor } from "../../../services/productsFeature.js";

// Reference Data > SKUs (tenant admin; mounted behind requireTenantAdmin).
//
// Two kinds of SKU (skus.code_mode):
//   system  the code is built from brand + strength + pack size + dosage form (generateSkuCode), as it always was;
//   custom  the code is generated ONCE by the server from a SKU code template, the brand and the SKU variant label typed on
//           the form (services/skuCustomCodes.ts). The variant (skus.sku_variant, migration 166) is the SKU's own: a system
//           SKU may carry one too, as a label that is not part of its code.
// While the tenant's product master is on (services/productsFeature.ts) either kind may be linked to a product row of its
// brand (skus.product_id); while it is off a product in a request is ignored and an existing link is kept, unseen.
//
// A SKU that is used (services/skuUsage.ts: documents.sku_id, a version's data_json "sku" array, an Approved Email
// template) keeps its code and identity: only its label and active flag can change, and it cannot be deleted. A code is
// never regenerated unless what it is made from changed on a system SKU that nothing uses.

const router: IRouter = Router();

interface SkuRow {
  id: number;
  tenant_id: number;
  brand_id: number;
  code: string;
  label: string;
  strength: string | null;
  dosage_form: string | null;
  pack_size: string | null;
  is_active: number;
  created_at: string;
  product_id: number | null;
  code_mode: "system" | "custom";
  sku_template_id: number | null;
  template_snapshot: string | null;
  sku_variant: string | null;
}

interface SkuListRow extends SkuRow {
  brand_name: string | null;
  product_name: string | null;
  product_code: string | null;
  product_status: string | null;
  template_name: string | null;
}

const SKU_SELECT =
  `SELECT id, tenant_id, brand_id, code, label, strength, dosage_form, pack_size, is_active, created_at,
          product_id, code_mode, sku_template_id, template_snapshot, sku_variant
     FROM skus`;

// Scalar subqueries, not LEFT JOINs: the tenantDb rewriter would turn a LEFT JOIN on an optional product into an inner
// join (services/relationalReferenceData.ts getBrandHierarchy explains why).
const LIST_SELECT =
  `SELECT s.id, s.tenant_id, s.brand_id, s.code, s.label, s.strength, s.dosage_form, s.pack_size, s.is_active, s.created_at,
          s.product_id, s.code_mode, s.sku_template_id, s.template_snapshot, s.sku_variant,
          (SELECT name FROM brands b WHERE b.id = s.brand_id) AS brand_name,
          (SELECT p.name FROM products p WHERE p.id = s.product_id) AS product_name,
          (SELECT p.code FROM products p WHERE p.id = s.product_id) AS product_code,
          (SELECT p.status FROM products p WHERE p.id = s.product_id) AS product_status,
          (SELECT t.name FROM sku_code_templates t WHERE t.id = s.sku_template_id) AS template_name
     FROM skus s`;

function withUsage<T extends { id: number }>(row: T, usage: SkuUsage) {
  return { ...row, usage, usage_count: usage.total };
}

function sendError(res: Response, err: unknown): void {
  if (err instanceof SkuCodeError) {
    res.status(err.status).json({ error: err.code, message: err.message, ...(err.fields ? { details: { fields: err.fields } } : {}) });
    return;
  }
  throw err;
}

function generateSkuCode(brandName: string, strength: string, packSize: string, dosageForm: string): string {
  const brand = brandName.replace(/[^a-zA-Z0-9]/g, "").slice(0, 3).toUpperCase();
  const strengthPart = strength.match(/\d+(?:\.\d+)?/)?.[0]
    ?? strength.replace(/[^a-zA-Z0-9]/g, "").slice(0, 12).toUpperCase();
  const pack = packSize.match(/\d+/)?.[0] ?? "";
  const dosageInitial = dosageForm.trim().charAt(0).toUpperCase();
  if (!brand || !strengthPart || !pack || !dosageInitial) {
    throw new Error("Brand, strength, pack size and dosage form are required to generate SKU code");
  }
  return `${brand}-${strengthPart}-${pack.padStart(2, "0")}${dosageInitial}`;
}

// List all SKUs (active + inactive) with brand, product, code type and usage.
// Optional filters: ?brand_id= ?product_id=<id>|none ?code_mode=system|custom
router.get("/", async (req: Request, res: Response) => {
  const clauses: string[] = [];
  const params: unknown[] = [];
  const brandId = Number(req.query.brand_id);
  if (Number.isInteger(brandId) && brandId > 0) { clauses.push("s.brand_id = ?"); params.push(brandId); }
  if (req.query.product_id === "none") clauses.push("s.product_id IS NULL");
  else {
    const productId = Number(req.query.product_id);
    if (Number.isInteger(productId) && productId > 0) { clauses.push("s.product_id = ?"); params.push(productId); }
  }
  if (req.query.code_mode === "system" || req.query.code_mode === "custom") { clauses.push("s.code_mode = ?"); params.push(req.query.code_mode); }
  const rows = await req.tenantDb!.all<SkuListRow>(
    `${LIST_SELECT}${clauses.length ? ` WHERE ${clauses.join(" AND ")}` : ""}
      ORDER BY s.is_active DESC, s.brand_id ASC, s.code ASC`,
    params,
  );
  const usage = await skuUsageCounts(rawDb, req.tenantId!);
  res.json(rows.map((r) => withUsage(r, usageOf(usage, Number(r.id)))));
});

// The code a Custom SKU would get now (nothing is written; the {SEQ} number is only taken on create).
router.post("/preview-code", async (req: Request, res: Response) => {
  res.json(await previewCustomSkuCode(req.tenantDb!, req.body ?? {}));
});

router.get("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const row = await req.tenantDb!.get<SkuListRow>(`${LIST_SELECT} WHERE s.id = ?`, [id]);
  if (!row) { res.status(404).json({ error: "not_found" }); return; }
  res.json(withUsage(row, await skuUsage(rawDb, req.tenantId!, id)));
});

interface SkuBody {
  brand_id?: unknown;
  label?: unknown;
  strength?: unknown;
  dosage_form?: unknown;
  pack_size?: unknown;
  is_active?: unknown;
  product_id?: unknown;
  sku_variant?: unknown;
}

function validateBody(body: SkuBody): { ok: true; v: {
  brand_id: number; label: string;
  strength: string; dosage_form: string; pack_size: string;
  is_active: number;
  /** undefined = not sent (an update keeps what it has). */
  sku_variant: string | null | undefined;
}} | { ok: false; error: string; fields?: Record<string, string> } {
  const brand_id = Number(body.brand_id);
  if (!Number.isFinite(brand_id) || brand_id <= 0) {
    return { ok: false, error: "brand_id required" };
  }
  const label = typeof body.label === "string" ? body.label.trim() : "";
  if (!label) return { ok: false, error: "label required" };
  const strength = typeof body.strength === "string" ? body.strength.trim() : "";
  if (!strength) return { ok: false, error: "strength required" };
  const dosage_form = typeof body.dosage_form === "string" ? body.dosage_form.trim() : "";
  if (!dosage_form) return { ok: false, error: "dosage_form required" };
  const pack_size = typeof body.pack_size === "string" ? body.pack_size.trim() : "";
  if (!pack_size) return { ok: false, error: "pack_size required" };
  const is_active = body.is_active === false || body.is_active === 0 ? 0 : 1;
  let sku_variant: string | null | undefined;
  try {
    sku_variant = body.sku_variant === undefined ? undefined : parseSkuVariant(body.sku_variant);
  } catch (err) {
    if (err instanceof SkuCodeError) return { ok: false, error: err.message, fields: err.fields };
    throw err;
  }
  return { ok: true, v: { brand_id, label, strength, dosage_form, pack_size, is_active, sku_variant } };
}

/** Another SKU of the tenant (either kind) has this code: exact for system codes (as before), any case for custom ones. */
async function codeTaken(req: Request, code: string, exceptId: number | null): Promise<boolean> {
  const hit = await req.tenantDb!.get<{ id: number }>(
    `SELECT id FROM skus
      WHERE (code = ? OR (code_mode = 'custom' AND lower(code) = lower(?)))${exceptId ? " AND id != ?" : ""}
      LIMIT 1`,
    exceptId ? [code, code, exceptId] : [code, code],
  );
  return Boolean(hit);
}

router.post("/", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as SkuBody & { code_mode?: unknown };
  if (body.code_mode === "custom") {
    // The server makes the code; a `code` in the body is ignored.
    try {
      const created = await createCustomSku(req.tenantId!, body, {
        userId: req.session.userId ?? null,
        ip: req.ip ?? null,
        userAgent: req.get("user-agent") ?? null,
      });
      const row = await req.tenantDb!.get<SkuListRow>(`${LIST_SELECT} WHERE s.id = ?`, [created.id]);
      res.status(201).json(withUsage(row!, usageOf(new Map(), created.id)));
    } catch (err) {
      sendError(res, err);
    }
    return;
  }
  if (body.code_mode !== undefined && body.code_mode !== null && body.code_mode !== "system") {
    res.status(400).json({ error: "invalid_code_mode", message: "Code type must be system or custom." });
    return;
  }

  const parsed = validateBody(body);
  if (!parsed.ok) { res.status(400).json({ error: parsed.error, ...(parsed.fields ? { details: { fields: parsed.fields } } : {}) }); return; }
  const v = parsed.v;
  // Brand FK guard (tenant-scoped via req.tenantDb)
  const brand = await req.tenantDb!.get<{ id: number; name: string; status: string }>("SELECT id, name, status FROM brands WHERE id = ?", [v.brand_id]);
  if (!brand) { res.status(400).json({ error: "brand_id not found in this tenant" }); return; }
  // An inactive brand is kept for history but cannot be given to a new SKU.
  if (brand.status !== "active") { res.status(400).json({ error: "inactive_brand", message: `Brand ${brand.name} is inactive. Select an active brand.` }); return; }

  let productId: number | null = null;
  if (await isProductsEnabledFor(req.tenantDb!)) {
    try {
      productId = (await resolveSkuProduct(req.tenantDb!, body.product_id, v.brand_id))?.id ?? null;
    } catch (err) {
      sendError(res, err);
      return;
    }
  }

  let code: string;
  try {
    code = generateSkuCode(brand.name, v.strength, v.pack_size, v.dosage_form);
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : "Unable to generate SKU code" });
    return;
  }
  // Safety net — sequence should never collide, but guard uniqueness anyway.
  if (await codeTaken(req, code, null)) {
    res.status(409).json({ error: "sku_code_exists", message: `SKU code "${code}" already exists.` });
    return;
  }

  const result = await req.tenantDb!.run(
    "INSERT INTO skus (brand_id, code, label, strength, dosage_form, pack_size, is_active, product_id, sku_variant) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [v.brand_id, code, v.label, v.strength, v.dosage_form, v.pack_size, v.is_active, productId, v.sku_variant ?? null],
  );
  const row = await req.tenantDb!.get<SkuRow>(`${SKU_SELECT} WHERE id = ?`, [result.lastInsertRowid]);
  res.status(201).json(row);
});

router.put("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<SkuRow>(`${SKU_SELECT} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }
  const body = (req.body ?? {}) as SkuBody & { code_mode?: unknown };
  const usage = await skuUsage(rawDb, req.tenantId!, id);
  const used = usage.total > 0;
  const locked = (fields: string[]) =>
    res.status(409).json({
      error: "sku_locked",
      message: `This SKU is used by ${describeSkuUsage(usage)}, so its code and ${fields.join(", ")} cannot change. You can still change its label and deactivate it.`,
    });

  if (body.code_mode !== undefined && body.code_mode !== null && body.code_mode !== existing.code_mode) {
    res.status(409).json({ error: "sku_code_mode_fixed", message: "The code type of a SKU cannot change." });
    return;
  }

  if (existing.code_mode === "custom") {
    // A custom SKU's code was made once from its brand and template: neither changes, ever; nor does a product link it has.
    const changed: string[] = [];
    if (body.brand_id !== undefined && Number(body.brand_id) !== Number(existing.brand_id)) changed.push("brand");
    if (body.product_id !== undefined && existing.product_id != null && Number(body.product_id) !== Number(existing.product_id)) changed.push("product");
    const tplId = (body as Record<string, unknown>).template_id;
    if (tplId !== undefined && Number(tplId) !== Number(existing.sku_template_id)) changed.push("template");
    if (changed.length > 0) {
      res.status(409).json({
        error: "sku_custom_fixed",
        message: `A custom SKU's code is made once from its brand and template, so its ${changed.join(", ")} cannot change.`,
      });
      return;
    }
    const label = typeof body.label === "string" && body.label.trim() ? body.label.replace(/\s+/g, " ").trim() : existing.label;
    const isActive = body.is_active === undefined ? existing.is_active : body.is_active === false || body.is_active === 0 ? 0 : 1;
    await req.tenantDb!.run("UPDATE skus SET label = ?, is_active = ? WHERE id = ?", [label, isActive, id]);
    const row = await req.tenantDb!.get<SkuListRow>(`${LIST_SELECT} WHERE s.id = ?`, [id]);
    res.json(withUsage(row!, usage));
    return;
  }

  const parsed = validateBody(body);
  if (!parsed.ok) { res.status(400).json({ error: parsed.error, ...(parsed.fields ? { details: { fields: parsed.fields } } : {}) }); return; }
  const v = parsed.v;

  const brand = await req.tenantDb!.get<{ id: number; name: string; status: string }>("SELECT id, name, status FROM brands WHERE id = ?", [v.brand_id]);
  if (!brand) { res.status(400).json({ error: "brand_id not found in this tenant" }); return; }
  // The brand the SKU already has stays acceptable after it was deactivated; a new one must be active.
  if (brand.status !== "active" && Number(existing.brand_id) !== v.brand_id) {
    res.status(400).json({ error: "inactive_brand", message: `Brand ${brand.name} is inactive. Select an active brand.` });
    return;
  }

  const same = (a: string | null, b: string) => String(a ?? "").trim() === b.trim();
  const identityChanged: string[] = [];
  if (Number(existing.brand_id) !== v.brand_id) identityChanged.push("brand");
  if (!same(existing.strength, v.strength)) identityChanged.push("strength");
  if (!same(existing.pack_size, v.pack_size)) identityChanged.push("pack size");
  if (!same(existing.dosage_form, v.dosage_form)) identityChanged.push("dosage form");

  // The product link: absent keeps it; null/"" clears it; an id sets it (a product of the SKU's brand). While the product
  // master is off nothing in the request is read: the link the SKU has stays as it is.
  let productId: number | null = existing.product_id == null ? null : Number(existing.product_id);
  const productsOn = await isProductsEnabledFor(req.tenantDb!);
  if (body.product_id !== undefined && productsOn) {
    try {
      productId = (await resolveSkuProduct(req.tenantDb!, body.product_id, v.brand_id, { currentProductId: existing.product_id }))?.id ?? null;
    } catch (err) {
      sendError(res, err);
      return;
    }
  } else if (productId != null && identityChanged.includes("brand") && productsOn) {
    res.status(400).json({ error: "invalid_sku", message: "The SKU's product belongs to its current brand: choose a product of the new brand.", details: { fields: { product_id: "Choose a product of the new brand." } } });
    return;
  }
  const productChanged = productId !== (existing.product_id == null ? null : Number(existing.product_id));

  if (used) {
    const fields = [...identityChanged];
    // A used SKU without a product may be linked to one; a product it has stays.
    if (productChanged && existing.product_id != null) fields.push("product");
    if (fields.length > 0) { locked(fields); return; }
  }

  // The code is regenerated only when what it is made from changed (never for a used SKU, see above).
  let code = existing.code;
  if (identityChanged.length > 0) {
    try {
      code = generateSkuCode(brand.name, v.strength, v.pack_size, v.dosage_form);
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Unable to generate SKU code" });
      return;
    }
    if (code !== existing.code && (await codeTaken(req, code, id))) {
      res.status(409).json({ error: "sku_code_exists", message: `SKU code "${code}" already exists.` });
      return;
    }
  }

  // The variant of a system SKU is a label, not part of its code: it may change at any time; absent keeps it.
  const skuVariant = v.sku_variant === undefined ? existing.sku_variant : v.sku_variant;
  await req.tenantDb!.run(
    `UPDATE skus
        SET brand_id = ?, code = ?, label = ?, strength = ?, dosage_form = ?, pack_size = ?, is_active = ?, product_id = ?, sku_variant = ?
      WHERE id = ?`,
    [v.brand_id, code, v.label, v.strength, v.dosage_form, v.pack_size, v.is_active, productId, skuVariant, id],
  );
  const row = await req.tenantDb!.get<SkuRow>(`${SKU_SELECT} WHERE id = ?`, [id]);
  res.json(row);
});

router.delete("/:id", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "invalid_id" }); return; }
  const existing = await req.tenantDb!.get<SkuRow>(`${SKU_SELECT} WHERE id = ?`, [id]);
  if (!existing) { res.status(404).json({ error: "not_found" }); return; }
  // Reference guard: a SKU named by a document (column or any version's data_json "sku" array) or by an Approved Email
  // template must be deactivated, not deleted, to keep history resolvable.
  const usage = await skuUsage(rawDb, req.tenantId!, id);
  if (usage.total > 0) {
    res.status(409).json({
      error: "sku_in_use",
      message: `Cannot delete: ${describeSkuUsage(usage)} reference this SKU. Deactivate it instead.`,
    });
    return;
  }
  await req.tenantDb!.run("DELETE FROM skus WHERE id = ?", [id]);
  res.json({ ok: true });
});

export default router;
