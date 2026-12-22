// ---------------------------------------------------------------------------
// Products: a per-tenant feature (migration 164)
//
// The product master (Reference Data > Products, the Product field on documents, the product of an Approved Email, the
// Products tab and checks of the Master Data hub) is off for every tenant unless the platform admin switches it on in
// Edit Tenant > Menu items. The switch is the tenant's menu item for Products (tenants.enabled_menu_items), so one tick
// shows the page AND the product fields everywhere else; nothing else is stored.
//
// Off means hidden, never deleted: product rows, documents.product_id, skus.product_id and the product of an email
// template stay in the database and show again when the switch is turned on. While it is off the product endpoints
// answer 404 products_disabled, forms neither show nor accept a product, and the brand carries the molecule and therapy
// area (as it did before products).
// ---------------------------------------------------------------------------

import type { NextFunction, Request, Response } from "express";
import { db as rawDb, type Db } from "../db/pg/index.js";
import type { TenantDb } from "../db/pg/tenantDb.js";

/** The menu item that is the switch (frontend/src/lib/tenantMenu.ts). */
export const PRODUCTS_MENU_PATH = "/app/admin/reference/products";

/** Whether the tenant's switched-on menu items include Products. */
export function productsEnabledIn(items: unknown): boolean {
  let list: unknown[] = [];
  if (Array.isArray(items)) list = items;
  else if (typeof items === "string") {
    try {
      const v: unknown = JSON.parse(items);
      if (Array.isArray(v)) list = v;
    } catch {
      list = [];
    }
  }
  return list.includes(PRODUCTS_MENU_PATH);
}

/** Has the platform admin switched Products on for this tenant? */
export async function isProductsEnabled(db: Db, tenantId: number): Promise<boolean> {
  const row = await db.get<{ enabled_menu_items: unknown }>("SELECT enabled_menu_items FROM tenants WHERE id = ?", [tenantId]);
  return productsEnabledIn(row?.enabled_menu_items);
}

/** The same, for a service that only holds the tenant-scoped db. */
export function isProductsEnabledFor(tdb: TenantDb): Promise<boolean> {
  return isProductsEnabled(tdb.raw, tdb.tenantId);
}

/** The field types a tenant's forms may use: the Product Picker only while the product master is on. */
export function fieldTypeAllowed(fieldType: string, productsOn: boolean): boolean {
  return productsOn || fieldType !== PRODUCT_FIELD_TYPE;
}

/** The field type of the Product field on a content type (migration 155). */
export const PRODUCT_FIELD_TYPE = "product_picker";

export const PRODUCTS_DISABLED_MESSAGE = "Products are not enabled for this tenant. Ask the platform admin to switch them on.";

/** Route guard: 404 products_disabled while the tenant has Products off. */
export function requireProductsEnabled(req: Request, res: Response, next: NextFunction): void {
  const tenantId = req.tenantId;
  if (!tenantId) {
    res.status(401).json({ error: "unauthenticated" });
    return;
  }
  isProductsEnabled(rawDb, tenantId).then(
    (on) => {
      if (on) next();
      else res.status(404).json({ error: "products_disabled", message: PRODUCTS_DISABLED_MESSAGE });
    },
    next,
  );
}
