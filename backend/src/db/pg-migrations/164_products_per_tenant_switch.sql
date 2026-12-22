-- Migration 164: Products become a per-tenant feature, off for every tenant.
--
-- The product master (migrations 153 to 156: the Products page, the Product field on documents, the product of a SKU and of
-- an Approved Email template) is switched on per tenant by the platform admin, through the tenant's Products menu item
-- (tenants.enabled_menu_items, Edit Tenant > Menu items; services/productsFeature.ts reads it). It starts off for every
-- tenant: a tenant that had the item ticked before loses the tick here, and the platform admin ticks it again on purpose.
--
-- Nothing is deleted. Product rows, documents.product_id, skus.product_id and the product of an email template stay and
-- show again when the switch is turned on. The brand carries the molecule and therapy area again (its form requires them).
UPDATE tenants
   SET enabled_menu_items = enabled_menu_items - '/app/admin/reference/products'
 WHERE enabled_menu_items @> '["/app/admin/reference/products"]'::jsonb;
