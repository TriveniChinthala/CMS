import type { TenantDb } from "../db/pg/tenantDb.js";

export interface ReferenceOption {
  id: number;
  name: string;
}

export class RelationalReferenceValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RelationalReferenceValidationError";
  }
}

export async function listTherapyAreas(tdb: TenantDb): Promise<ReferenceOption[]> {
  return tdb.all<ReferenceOption>(
    "SELECT id, name FROM therapy_areas WHERE status = 'active' ORDER BY name ASC",
  );
}

export async function listBrands(
  tdb: TenantDb,
  opts?: { divisionId?: number | null },
): Promise<ReferenceOption[]> {
  const divisionId = opts?.divisionId;
  if (divisionId != null) {
    return tdb.all<ReferenceOption>(
      `SELECT id, name
         FROM brands
        WHERE status = 'active'
          AND id IN (SELECT brand_id FROM division_brands WHERE division_id = ?)
        ORDER BY name ASC`,
      [divisionId],
    );
  }
  return tdb.all<ReferenceOption>(
    `SELECT id, name
       FROM brands
      WHERE status = 'active'
      ORDER BY name ASC`,
  );
}

export interface BrandHierarchy {
  brand_id: number;
  brand_name: string;
  /**
   * The brand has a stored molecule (the brand form requires one; a brand stored without one is tolerated). Without one
   * nothing is filled from the brand, and the form lets the user choose them. A brand whose stored molecule is no longer
   * active has this true and the ids below null.
   */
  has_molecule: boolean;
  molecule_id: number | null;
  molecule_name: string | null;
  therapy_area_id: number | null;
  therapy_area_name: string | null;
}

/**
 * Resolve Brand → Molecule → Therapy Area for document-create autofill. A brand stored without a molecule resolves with
 * null molecule and therapy area and `has_molecule` false: nothing to autofill.
 *
 * Sequential scoped lookups, not a LEFT JOIN: the tenantDb walker injects
 * `table.tenant_id = ?` into the top-level WHERE for every tenant-scoped
 * table referenced in FROM/JOIN (tenantDb.ts walkSelect). For a LEFT JOIN
 * whose right side has no match, that side's columns -- including
 * tenant_id -- are NULL, so the injected predicate evaluates false and
 * silently drops the whole row, turning the LEFT JOIN into an effective
 * INNER JOIN. A molecule with no therapy_area_id (real, valid data) would
 * make the entire brand hierarchy vanish. Same pitfall already worked
 * around elsewhere (see Step 12A assets/annotations, /history's
 * approval_codes scalar subquery) -- here solved by never joining across
 * an optional FK at all.
 */
export async function getBrandHierarchy(
  tdb: TenantDb,
  brandId: number,
): Promise<BrandHierarchy | null> {
  const brand = await tdb.get<{ id: number; name: string; molecule_id: number | null }>(
    "SELECT id, name, molecule_id FROM brands WHERE id = ? AND status = 'active'",
    [brandId],
  );
  if (!brand) return null;

  const molecule = brand.molecule_id != null
    ? await tdb.get<{ id: number; inn_name: string; therapy_area_id: number | null }>(
        "SELECT id, inn_name, therapy_area_id FROM molecules WHERE id = ? AND status = 'active'",
        [brand.molecule_id],
      )
    : undefined;

  const therapyArea = molecule?.therapy_area_id != null
    ? await tdb.get<{ id: number; name: string }>(
        "SELECT id, name FROM therapy_areas WHERE id = ? AND status = 'active'",
        [molecule.therapy_area_id],
      )
    : undefined;

  return {
    brand_id: brand.id,
    brand_name: brand.name,
    has_molecule: brand.molecule_id != null,
    molecule_id: molecule?.id ?? null,
    molecule_name: molecule?.inn_name ?? null,
    therapy_area_id: therapyArea?.id ?? null,
    therapy_area_name: therapyArea?.name ?? null,
  };
}

export async function listMoleculesForTherapyArea(
  tdb: TenantDb,
  therapyAreaId: number,
): Promise<ReferenceOption[]> {
  return tdb.all<ReferenceOption>(
    `SELECT id, inn_name AS name
       FROM molecules
      WHERE therapy_area_id = ? AND status = 'active'
      ORDER BY inn_name ASC`,
    [therapyAreaId],
  );
}

/**
 * The active brands of a molecule: those whose own (older, stored) molecule it is, and those with an active product of
 * that molecule. EXISTS keeps a brand that matches both ways to one row.
 */
export async function listBrandsForMolecule(
  tdb: TenantDb,
  moleculeId: number,
): Promise<ReferenceOption[]> {
  return tdb.all<ReferenceOption>(
    `SELECT b.id, b.name
       FROM brands b
      WHERE b.status = 'active'
        AND (b.molecule_id = ?
             OR EXISTS (SELECT 1 FROM products p
                         WHERE p.brand_id = b.id AND p.molecule_id = ? AND p.status = 'active'))
      ORDER BY b.name ASC`,
    [moleculeId, moleculeId],
  );
}

export interface RelationalSelection {
  therapyAreaId: number | null;
  /** Every selected therapy area (a multi picker); defaults to [therapyAreaId]. */
  therapyAreaIds?: number[];
  moleculeId: number | null;
  brandId: number | null;
  /** Selected SKUs; each must belong to brandId. */
  skuIds?: number[];
  /** The object type has a Brand field, so a SKU without a brand is rejected. */
  brandFieldPresent?: boolean;
  /**
   * The product row chosen in a Product Picker field. Only set when the object type has that field: a product derived
   * from the SKU of a document without the field is never validated here, so such documents behave exactly as before.
   */
  productId?: number | null;
  /** The object type has a Product Picker field. */
  productFieldPresent?: boolean;
  /** The product the document already holds; it stays acceptable after it was deactivated. */
  currentProductId?: number | null;
}

/**
 * Enforce the tenant-scoped Brand → Molecule → Therapy Area chain before a
 * document version is written. Callers may omit a level when the Object Type
 * does not define that picker; every supplied level is still existence-checked
 * and cross-linked (molecule belongs to therapy; a brand that has its own molecule belongs to it; a chosen product
 * belongs to the brand and gives the molecule and therapy area).
 */
export async function validateRelationalSelection(
  tdb: TenantDb,
  selection: RelationalSelection,
): Promise<void> {
  const { therapyAreaId, moleculeId, brandId } = selection;

  if (therapyAreaId != null) {
    const therapyArea = await tdb.get<{ id: number; status: string }>(
      "SELECT id, status FROM therapy_areas WHERE id = ?",
      [therapyAreaId],
    );
    if (!therapyArea || therapyArea.status !== "active") {
      throw new RelationalReferenceValidationError("Please select a valid Therapy Area.");
    }
  }

  if (moleculeId != null) {
    const molecule = await tdb.get<{ id: number; therapy_area_id: number | null; status: string }>(
      "SELECT id, therapy_area_id, status FROM molecules WHERE id = ?",
      [moleculeId],
    );
    if (!molecule || molecule.status !== "active") {
      throw new RelationalReferenceValidationError("Please select a valid Molecule.");
    }
    if (therapyAreaId != null && molecule.therapy_area_id !== therapyAreaId) {
      throw new RelationalReferenceValidationError(
        "The selected Molecule does not belong to the selected Therapy Area.",
      );
    }
  }

  const productId = selection.productId ?? null;
  if (brandId != null) {
    const brand = await tdb.get<{ id: number; molecule_id: number | null; status: string }>(
      "SELECT id, molecule_id, status FROM brands WHERE id = ?",
      [brandId],
    );
    if (!brand || brand.status !== "active") {
      throw new RelationalReferenceValidationError("Please select an active Brand.");
    }
    // The brand's own molecule is the rule for a brand that HAS one (the brand form requires it; a brand stored without
    // one is tolerated) and a document WITHOUT a product. With a product (product master on) the molecule is the product's
    // (one brand may have products of different molecules), checked below. With neither, nothing is checked against
    // the brand.
    if (productId == null && brand.molecule_id != null && moleculeId != null && brand.molecule_id !== moleculeId) {
      throw new RelationalReferenceValidationError(
        "The selected Brand does not belong to the selected Molecule.",
      );
    }
  }

  // The product row chosen in a Product Picker field: of the brand, active, and the source of the molecule and therapy
  // area the document carries.
  let product: { id: number; brand_id: number; name: string; code: string; status: string; molecule_id: number; therapy_area_id: number } | undefined;
  if (productId != null) {
    product = await tdb.get(
      "SELECT id, brand_id, name, code, status, molecule_id, therapy_area_id FROM products WHERE id = ?",
      [productId],
    );
    if (!product) throw new RelationalReferenceValidationError("Please select a valid Product.");
    if (brandId == null) {
      throw new RelationalReferenceValidationError(`Select the Brand that product ${product.name} belongs to.`);
    }
    if (Number(product.brand_id) !== brandId) {
      throw new RelationalReferenceValidationError(`Product ${product.name} (${product.code}) does not belong to the selected Brand.`);
    }
    if (product.status !== "active" && Number(product.id) !== (selection.currentProductId ?? null)) {
      throw new RelationalReferenceValidationError(`Product ${product.name} (${product.code}) is inactive. Select an active product.`);
    }
    if (moleculeId != null && Number(product.molecule_id) !== moleculeId) {
      throw new RelationalReferenceValidationError(`The selected Molecule is not the molecule of product ${product.name}.`);
    }
    const tas = selection.therapyAreaIds?.length ? selection.therapyAreaIds : therapyAreaId != null ? [therapyAreaId] : [];
    if (tas.length > 0 && !tas.includes(Number(product.therapy_area_id))) {
      throw new RelationalReferenceValidationError(`The selected Therapy Area is not the therapy area of product ${product.name}.`);
    }
  }

  // Beta #4: a SKU must belong to the document's brand. Existence only, not
  // is_active, so editing an older document whose SKU was since retired works.
  const skuIds = [...new Set(selection.skuIds ?? [])];
  if (skuIds.length > 0) {
    const skus = await tdb.all<{ id: number; brand_id: number | null; code: string; product_id: number | null }>(
      `SELECT id, brand_id, code, product_id FROM skus WHERE id IN (${skuIds.map(() => "?").join(",")})`,
      skuIds,
    );
    // With a product chosen, a SKU linked to a product must be one of that product name's rows (any variant). Older
    // SKUs with no product stay selectable.
    const productNameOf = new Map<number, string>();
    if (product) {
      const linked = [...new Set(skus.map((s) => s.product_id).filter((x): x is number => x != null).map(Number))];
      if (linked.length > 0) {
        const rows = await tdb.all<{ id: number; name: string; brand_id: number }>(
          `SELECT id, name, brand_id FROM products WHERE id IN (${linked.map(() => "?").join(",")})`,
          linked,
        );
        for (const r of rows) productNameOf.set(Number(r.id), `${r.brand_id}|${r.name.trim().toLowerCase()}`);
      }
    }
    for (const id of skuIds) {
      const sku = skus.find((s) => s.id === id);
      if (!sku) throw new RelationalReferenceValidationError("Please select a valid SKU.");
      if (brandId == null) {
        if (selection.brandFieldPresent) {
          throw new RelationalReferenceValidationError(`Select the Brand that SKU ${sku.code} belongs to.`);
        }
        continue;
      }
      if (sku.brand_id !== brandId) {
        throw new RelationalReferenceValidationError(`SKU ${sku.code} does not belong to the selected Brand.`);
      }
      if (product && sku.product_id != null
        && productNameOf.get(Number(sku.product_id)) !== `${product.brand_id}|${product.name.trim().toLowerCase()}`) {
        throw new RelationalReferenceValidationError(`SKU ${sku.code} does not belong to product ${product.name}.`);
      }
    }
  }
}
