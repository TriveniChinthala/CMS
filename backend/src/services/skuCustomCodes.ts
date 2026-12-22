// ---------------------------------------------------------------------------
// Custom SKUs: the code is generated from a template, once, by the server
//
// The user picks a brand and a SKU code template, and types the SKU variant label (AB, ABB ...) when the template uses
// {SKU}. There is no strength, dosage form or pack size. The server renders the code with renderSkuCode, the function the
// preview uses too, and stores it with the variant, the template id and a copy of the template text. The code is never
// regenerated: editing the template changes only SKUs created afterwards.
//
// A tenant with the product master on (services/productsFeature.ts) may also link the SKU to a product row of its brand;
// the link never takes part in the code. While the product master is off, a product in the request is ignored.
//
// The client never supplies a code. Creating takes the {SEQ} number inside a transaction, serialised per tenant with an
// advisory lock (the approach of approval code issuance, services/approvalCode.ts), so two SKUs made at the same moment
// cannot get the same number or the same code. {SEQ} counts per template and brand.
// ---------------------------------------------------------------------------

import { withTransaction } from "../db/pg/index.js";
import { getTenantDb, type TenantDb } from "../db/pg/tenantDb.js";
import { writeAudit } from "./audit.js";
import { isProductsEnabledFor } from "./productsFeature.js";
import { SkuCodeError, renderSkuCode, skuTemplateProblems, templateUsesSequence, templateUsesSku } from "./skuCodeTemplates.js";

/** Advisory-lock namespace for Custom SKU creation; the tenant id is the second key. */
const SKU_CODE_LOCK_NAMESPACE = 837453000;
export const SKU_LABEL_MAX = 200;
export const SKU_VARIANT_MAX = 20;
/** A numbered template never needs more than this many tries to find a free number. */
const MAX_SEQUENCE_TRIES = 1000;

export interface CustomSkuInput {
  brand_id?: unknown;
  template_id?: unknown;
  /** The SKU variant label (AB, ABB ...): {SKU} in the template. Required when the template uses it. */
  sku_variant?: unknown;
  label?: unknown;
  is_active?: unknown;
  /** An optional product link (product master on); never part of the code. */
  product_id?: unknown;
}

/** A product row as a SKU refers to it. */
export interface SkuProduct {
  id: number;
  brand_id: number;
  name: string;
  code: string;
  sku_variant: string | null;
  status: string;
}

interface Resolved {
  brand: { id: number; name: string };
  template: { id: number; name: string; template_string: string; counter: number };
  /** The variant label typed on the form, trimmed; null when none. */
  variant: string | null;
  /** The product link, when the product master is on and one was given. */
  product: SkuProduct | null;
}

export function toPositiveInt(raw: unknown): number | null {
  const n = typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw;
  return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * The product picked on a SKU form: it exists, belongs to the SKU's brand and is active (the product the SKU already has
 * is always accepted, so an older SKU can still be saved after its product was deactivated). Blank gives null unless
 * `required`. Throws the per-field message the form shows under Product.
 */
export async function resolveSkuProduct(
  t: TenantDb,
  rawProductId: unknown,
  brandId: number | null,
  opts: { required?: boolean; currentProductId?: number | null } = {},
): Promise<SkuProduct | null> {
  const fail = (message: string): never => {
    throw new SkuCodeError(400, "invalid_sku", message, { product_id: message });
  };
  if (rawProductId === undefined || rawProductId === null || rawProductId === "") {
    return opts.required ? fail("Select a product and its variant.") : null;
  }
  const id = toPositiveInt(rawProductId);
  if (!id) return fail("Select a product from the list.");
  const product = await t.get<SkuProduct>(
    "SELECT id, brand_id, name, code, sku_variant, status FROM products WHERE id = ?",
    [id],
  );
  if (!product) return fail("This product does not exist. Select a product from the list.");
  if (brandId && Number(product.brand_id) !== brandId) return fail("This product belongs to another brand. Select a product of the SKU's brand.");
  if (product.status !== "active" && product.id !== (opts.currentProductId ?? null)) {
    return fail(`${product.name} (${product.code}) is inactive. Select an active product.`);
  }
  return { ...product, id: Number(product.id), brand_id: Number(product.brand_id) };
}

/** The variant label as typed: trimmed, at most SKU_VARIANT_MAX characters; null when blank. Throws the per-field message. */
export function parseSkuVariant(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new SkuCodeError(400, "invalid_sku", "The SKU variant must be text.", { sku_variant: "The SKU variant must be text." });
  }
  const v = raw.replace(/\s+/g, " ").trim();
  if (!v) return null;
  if (v.length > SKU_VARIANT_MAX) {
    throw new SkuCodeError(400, "invalid_sku", `The SKU variant is at most ${SKU_VARIANT_MAX} characters.`, { sku_variant: `At most ${SKU_VARIANT_MAX} characters.` });
  }
  return v;
}

/** Check the brand, the template, the variant and (product master on) the product link, and report every wrong field at once. */
async function resolveCustomInput(t: TenantDb, input: CustomSkuInput): Promise<Resolved> {
  const fields: Record<string, string> = {};

  let variant: string | null = null;
  try {
    variant = parseSkuVariant(input.sku_variant);
  } catch (err) {
    if (!(err instanceof SkuCodeError) || !err.fields) throw err;
    Object.assign(fields, err.fields);
  }

  let brand: { id: number; name: string; status: string } | undefined;
  const brandId = toPositiveInt(input.brand_id);
  if (!brandId) fields.brand_id = "Select a brand.";
  else if (!(brand = await t.get<{ id: number; name: string; status: string }>("SELECT id, name, status FROM brands WHERE id = ?", [brandId]))) fields.brand_id = "This brand does not exist.";
  else if (brand.status !== "active") fields.brand_id = `Brand ${brand.name} is inactive. Select an active brand.`;

  let template: { id: number; name: string; template_string: string; counter: number; is_active: number } | undefined;
  const templateId = toPositiveInt(input.template_id);
  if (!templateId) fields.template_id = "Select a SKU code template.";
  else if (!(template = await t.get("SELECT id, name, template_string, counter, is_active FROM sku_code_templates WHERE id = ?", [templateId]))) {
    fields.template_id = "This template does not exist.";
  } else if (Number(template.is_active) !== 1) fields.template_id = "This template is not active.";
  else {
    // A template from the earlier design (naming a product) cannot make a SKU until it is edited.
    const problems = skuTemplateProblems(template.template_string);
    if (problems.length > 0) fields.template_id = `This template cannot be used until it is edited: ${problems[0]}`;
    else if (templateUsesSku(template.template_string) && !variant && !fields.sku_variant) {
      fields.sku_variant = "Type the SKU variant label (e.g. AB); the template needs one ({SKU}).";
    }
  }

  // The product link is only read while the product master is on; off, nothing in the request names a product.
  let product: SkuProduct | null = null;
  if (input.product_id !== undefined && input.product_id !== null && input.product_id !== "" && (await isProductsEnabledFor(t))) {
    try {
      product = await resolveSkuProduct(t, input.product_id, brand?.id ?? null);
    } catch (err) {
      if (!(err instanceof SkuCodeError) || !err.fields) throw err;
      Object.assign(fields, err.fields);
    }
  }

  if (Object.keys(fields).length > 0) throw new SkuCodeError(400, "invalid_sku", Object.values(fields)[0]!, fields);
  return {
    brand: { id: Number(brand!.id), name: brand!.name },
    template: { id: Number(template!.id), name: template!.name, template_string: template!.template_string, counter: Number(template!.counter) },
    variant,
    product,
  };
}

/** The next {SEQ} number of a template for a brand: one more than the highest already given. */
async function nextSequence(t: TenantDb, templateId: number, brandId: number): Promise<number> {
  const row = await t.get<{ n: number }>(
    "SELECT COALESCE(MAX(sku_seq), 0) + 1 AS n FROM skus WHERE sku_template_id = ? AND brand_id = ?",
    [templateId, brandId],
  );
  return Number(row?.n ?? 1);
}

/**
 * The code a SKU made now would get. With {SEQ} the number is the next free one for the template and brand, skipping a
 * number whose code another SKU of the tenant already has. `exists` is true only when no free code was found, which for a
 * template without {SEQ} means the code simply exists.
 */
async function findCode(t: TenantDb, r: Resolved, now: Date): Promise<{ code: string; sequence: number | null; exists: boolean }> {
  let sequence = templateUsesSequence(r.template.template_string) ? await nextSequence(t, r.template.id, r.brand.id) : null;
  for (let attempt = 0; ; attempt++) {
    const code = renderSkuCode(r.template.template_string, { brand: r.brand.name, variant: r.variant, sequence: sequence ?? undefined, now });
    if (!(await t.get("SELECT id FROM skus WHERE lower(code) = lower(?)", [code]))) return { code, sequence, exists: false };
    if (sequence === null || attempt >= MAX_SEQUENCE_TRIES) return { code, sequence, exists: true };
    sequence += 1;
  }
}

export type CustomSkuPreview =
  | { ok: true; code: string; exists: boolean; sequence: number | null; label: string }
  | { ok: false; error: string; message: string; fields?: Record<string, string> };

/** The label a Custom SKU gets when none is typed: the product and the variant when linked, else the brand and the variant or the code. */
const defaultLabel = (r: Resolved, code: string) =>
  r.product
    ? [r.product.name, r.variant ?? r.product.sku_variant].filter((x) => x && String(x).trim()).join(" - ")
    : r.variant ? `${r.brand.name} - ${r.variant}` : `${r.brand.name} ${code}`;

/**
 * What creating the SKU would produce right now, without writing anything. A problem with the input is an answer, not an
 * error: the form shows it next to the Code field. A {SEQ} number is only taken when the SKU is created.
 */
export async function previewCustomSkuCode(t: TenantDb, input: CustomSkuInput): Promise<CustomSkuPreview> {
  try {
    const r = await resolveCustomInput(t, input);
    const found = await findCode(t, r, new Date());
    return { ok: true, code: found.code, exists: found.exists, sequence: found.sequence, label: defaultLabel(r, found.code) };
  } catch (err) {
    if (err instanceof SkuCodeError) return { ok: false, error: err.code, message: err.message, ...(err.fields ? { fields: err.fields } : {}) };
    throw err;
  }
}

export interface CreatedCustomSku {
  id: number;
  code: string;
  sequence: number | null;
}

/**
 * Create a Custom SKU. The code is generated here, inside a transaction that holds the tenant's SKU lock; the row stores
 * the code, the template id, a copy of the template text and, when given, the product link. Any `code` the client sent is
 * never read. A code that already exists (any SKU of the tenant, either kind, any case) is refused with `sku_code_exists`.
 */
export async function createCustomSku(
  tenantId: number,
  input: CustomSkuInput,
  actor: { userId: number | null; ip?: string | null; userAgent?: string | null },
): Promise<CreatedCustomSku> {
  const label = typeof input.label === "string" ? input.label.replace(/\s+/g, " ").trim() : "";
  if (label.length > SKU_LABEL_MAX) {
    throw new SkuCodeError(400, "invalid_sku", `Label must be at most ${SKU_LABEL_MAX} characters.`, { label: `Label must be at most ${SKU_LABEL_MAX} characters.` });
  }
  const active = input.is_active === false || input.is_active === 0 ? 0 : 1;

  return withTransaction(async (tx) => {
    // Serialise SKU creation per tenant: the next number and the "does this code exist" check must not race.
    await tx.get("SELECT pg_advisory_xact_lock(?, ?)", [SKU_CODE_LOCK_NAMESPACE, tenantId]);
    const t = getTenantDb(tx, tenantId);
    const r = await resolveCustomInput(t, input);
    const found = await findCode(t, r, new Date());
    if (found.exists) {
      throw new SkuCodeError(409, "sku_code_exists", `SKU code "${found.code}" already exists.`, { code: `The code ${found.code} already exists.` });
    }
    const id = Number(
      (
        await t.run(
          `INSERT INTO skus (brand_id, code, label, is_active, code_mode, product_id, sku_template_id, template_snapshot, sku_seq, sku_variant)
           VALUES (?, ?, ?, ?, 'custom', ?, ?, ?, ?, ?)`,
          [r.brand.id, found.code, label || defaultLabel(r, found.code), active, r.product?.id ?? null, r.template.id, r.template.template_string, found.sequence, r.variant],
        )
      ).lastInsertRowid,
    );
    if (found.sequence !== null && found.sequence > r.template.counter) {
      // The template's own counter is a high-water mark (as for approval codes); the numbering is per template and brand.
      await t.run("UPDATE sku_code_templates SET counter = ? WHERE id = ?", [found.sequence, r.template.id]);
    }
    // Same transaction: the audit row rolls back with the SKU. The code is kept as `skuCode` (a key named plain `code`
    // is masked by the audit writer).
    await writeAudit(tx, {
      actorId: actor.userId,
      actorType: "user",
      action: "sku.created",
      targetType: "sku",
      targetId: id,
      after: {
        codeMode: "custom", skuCode: found.code, brandId: r.brand.id, templateId: r.template.id, templateText: r.template.template_string,
        skuVariant: r.variant,
        ...(r.product ? { productId: r.product.id, productCode: r.product.code } : {}),
      },
      ipAddress: actor.ip ?? null,
      userAgent: actor.userAgent ?? null,
      module: "reference_data",
      tenantId,
    });
    return { id, code: found.code, sequence: found.sequence };
  });
}
