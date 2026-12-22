import type { Db } from "../../src/db/pg/index.js";
import { PRODUCTS_MENU_PATH } from "../../src/services/productsFeature.js";

/**
 * The product master is a per-tenant switch (migration 164), off unless the platform admin ticks the Products menu item.
 * A test that exercises products switches it on for its tenant first; `setProductsEnabled(db, tenantId, false)` turns it
 * off again to test the hidden state.
 */
export async function setProductsEnabled(db: Db, tenantId: number, on = true): Promise<void> {
  await db.run(
    on
      ? `UPDATE tenants SET enabled_menu_items = CASE WHEN enabled_menu_items @> ?::jsonb THEN enabled_menu_items ELSE enabled_menu_items || ?::jsonb END WHERE id = ?`
      : `UPDATE tenants SET enabled_menu_items = enabled_menu_items - ? WHERE id = ?`,
    on ? [JSON.stringify([PRODUCTS_MENU_PATH]), JSON.stringify([PRODUCTS_MENU_PATH]), tenantId] : [PRODUCTS_MENU_PATH, tenantId],
  );
}

export const enableProducts = (db: Db, tenantId: number) => setProductsEnabled(db, tenantId, true);
