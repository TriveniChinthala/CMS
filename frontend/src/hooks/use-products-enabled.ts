import { useAuth } from "@/context/AuthContext";
import { productsEnabled } from "@/lib/tenantMenu";

/**
 * Is the product master on for this tenant? The platform admin ticks "Products" in Edit Tenant > Menu items (migration
 * 164). Off hides every product surface: the Products page, the Product field on documents, the product of a SKU or an
 * Approved Email, the Products tab of the Master Data hub. Nothing is deleted when it is off.
 */
export function useProductsEnabled(): boolean {
  const { tenant } = useAuth();
  return productsEnabled(tenant?.enabled_menu_items);
}
