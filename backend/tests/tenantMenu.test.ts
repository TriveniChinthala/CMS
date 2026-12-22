import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PRODUCTS_MENU_PATH, TENANT_MENU_ITEMS, menuItemShown, productsEnabled, routeAllowed } from "../../frontend/src/lib/tenantMenu.js";

// CMS-264: prod's menu items always show; newer ones only for tenants that
// have them switched on.

// Every menu link prod had when CMS-264 shipped (app-sidebar.tsx on main).
// Document Types and Content Types moved to /app/admin/document-types and
// /app/admin/content-types since; they are the same two prod items.
const PROD_MENU = new Set([
  "/app/tasks", "/app/notifications", "/app/insights", "/app/settings/delegation", "/app/documents",
  "/app/distribution", "/app/profile",
  "/app/admin/reference/brands", "/app/admin/reference/therapy-areas", "/app/admin/reference/molecules",
  "/app/admin/reference/countries", "/app/admin/reference/regulatory-authorities",
  "/app/admin/reference/pi-documents", "/app/admin/reference/skus", "/app/admin/reference/business-units",
  "/app/admin/reference/divisions", "/app/admin/reference/methods-of-delivery",
  "/app/admin/reference/languages", "/app/admin/reference/document-states",
  "/app/admin/document-types", "/app/admin/content-types", "/app/admin/organization", "/app/admin/users",
  "/app/admin/roles", "/app/admin/workflows", "/app/admin/solution-template", "/app/admin/approval-codes",
  "/app/admin/email-templates", "/app/admin/delegations", "/app/admin/settings", "/app/admin/security",
  "/app/admin/calendars", "/app/admin/branding",
  "/app/admin/email-log", "/app/admin/audit-log", "/app/admin/error-log",
]);

const sidebar = fs.readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../frontend/src/components/app-sidebar.tsx"),
  "utf8",
);

describe("tenant menu items (CMS-264)", () => {
  it("every menu link in the sidebar is either one of prod's or in the per-tenant catalogue", () => {
    const linked = new Set([...sidebar.matchAll(/(?:path: |to=)"(\/app[^"]*)"/g)].map((m) => m[1]));
    assert.ok(linked.size > 50, "found the sidebar's links");
    const catalogue = new Set(TENANT_MENU_ITEMS.map((i) => i.path));
    const unclassified = [...linked].filter((p) => !PROD_MENU.has(p) && !catalogue.has(p));
    assert.deepEqual(unclassified, [], "a new menu item must be added to frontend/src/lib/tenantMenu.ts");
    const prodGated = [...catalogue].filter((p) => PROD_MENU.has(p));
    assert.deepEqual(prodGated, [], "prod's menu items are never hidden");
  });

  it("shows prod's items always, and a newer item only when the tenant has it on", () => {
    assert.equal(menuItemShown("/app/documents", []), true);
    assert.equal(menuItemShown("/app/admin/branding", undefined), true);
    assert.equal(menuItemShown("/app/binders", []), false);
    assert.equal(menuItemShown("/app/binders", null), false);
    assert.equal(menuItemShown("/app/binders", ["/app/binders"]), true);
    assert.equal(menuItemShown("/app/admin/webhooks", ["/app/binders"]), false);
  });

  it("closes a hidden item's pages, including the ones below it, and leaves prod's pages open", () => {
    assert.equal(routeAllowed("/app/documents/12", []), true);
    assert.equal(routeAllowed("/app/admin/users", []), true);
    assert.equal(routeAllowed("/app/binders", []), false);
    assert.equal(routeAllowed("/app/binders/12", []), false);
    assert.equal(routeAllowed("/app/binders/12", ["/app/binders"]), true);
    assert.equal(routeAllowed("/app/briefs/new", ["/app/binders"]), false);
    // Not a prefix match on a partial segment.
    assert.equal(routeAllowed("/app/bindersx", []), true);
  });

  it("gives a page to its longest matching item, so nested items switch on separately", () => {
    // Publish Content is on, the Publishing Dashboard (/app/publishing) is not.
    assert.equal(routeAllowed("/app/publishing/queue", ["/app/publishing/queue"]), true);
    assert.equal(routeAllowed("/app/publishing", ["/app/publishing/queue"]), false);
    assert.equal(routeAllowed("/app/publishing/calendar", ["/app/publishing"]), false);
  });

  it("lists each path once", () => {
    const paths = TENANT_MENU_ITEMS.map((i) => i.path);
    assert.equal(new Set(paths).size, paths.length);
  });
});

describe("Products menu entry (the product master switch, migration 164)", () => {
  it("is a per-tenant item, off unless the platform admin ticks it, and the server reads the same switch", async () => {
    const feature = await import("../src/services/productsFeature.js");
    assert.equal(feature.PRODUCTS_MENU_PATH, PRODUCTS_MENU_PATH);
    const item = TENANT_MENU_ITEMS.find((i) => i.path === PRODUCTS_MENU_PATH);
    assert.ok(item && !item.automatic, "offered in the Edit Tenant list");
    assert.equal(menuItemShown(PRODUCTS_MENU_PATH, []), false);
    assert.equal(routeAllowed("/app/admin/reference/products", []), false, "the page is closed while it is off");
    assert.equal(routeAllowed("/app/admin/reference/products", [PRODUCTS_MENU_PATH]), true);
    assert.equal(productsEnabled(null), false);
    assert.equal(productsEnabled([]), false);
    assert.equal(productsEnabled(["/app/binders"]), false);
    assert.equal(productsEnabled([PRODUCTS_MENU_PATH]), true);
    // The server's reading of tenants.enabled_menu_items (jsonb parsed, or a JSON string).
    assert.equal(feature.productsEnabledIn([PRODUCTS_MENU_PATH, "/app/binders"]), true);
    assert.equal(feature.productsEnabledIn(JSON.stringify([PRODUCTS_MENU_PATH])), true);
    assert.equal(feature.productsEnabledIn([]), false);
    assert.equal(feature.productsEnabledIn(null), false);
    assert.equal(feature.productsEnabledIn("not json"), false);
  });
});

describe("CRM Email menu entry", () => {
  it("is added by the CRM switch, not ticked per tenant", async () => {
    const { withCrmMenuItems, CRM_EMAIL_MENU_PATH } = await import("../src/services/crmOAuth.js");
    const item = TENANT_MENU_ITEMS.find((i) => i.path === CRM_EMAIL_MENU_PATH);
    assert.ok(item?.automatic, "catalogued as automatic");
    assert.deepEqual(withCrmMenuItems(["/app/binders"], { email_template: true }), ["/app/binders", CRM_EMAIL_MENU_PATH]);
    assert.deepEqual(withCrmMenuItems(null, { email_template: true }), [CRM_EMAIL_MENU_PATH]);
    assert.deepEqual(withCrmMenuItems([CRM_EMAIL_MENU_PATH], { email_template: true }), [CRM_EMAIL_MENU_PATH]);
    assert.deepEqual(withCrmMenuItems(["/app/binders"], { email_template: false }), ["/app/binders"]);
    assert.equal(menuItemShown(CRM_EMAIL_MENU_PATH, withCrmMenuItems([], { email_template: false })), false);
    assert.equal(menuItemShown(CRM_EMAIL_MENU_PATH, withCrmMenuItems([], { email_template: true })), true);
  });
});
