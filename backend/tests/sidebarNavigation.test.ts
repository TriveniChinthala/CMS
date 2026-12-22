import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TENANT_MENU_ITEMS, menuItemShown, routeAllowed } from "../../frontend/src/lib/tenantMenu.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sidebarPath = path.resolve(__dirname, "../../frontend/src/components/app-sidebar.tsx");
const sidebarSource = fs.readFileSync(sidebarPath, "utf8").replace(/\r\n/g, "\n");
const appRoutesPath = path.resolve(__dirname, "../../frontend/src/App.tsx");
const appRoutesSource = fs.readFileSync(appRoutesPath, "utf8").replace(/\r\n/g, "\n");

describe("CMS Sidebar Navigation & Intermittent Visibility Fixes", () => {
  describe("1. Distribution Navigation Item", () => {
    it("renders Distribution for authorized tenant admins without being gated on async CRM connection status", () => {
      // Must NOT gate Distribution on crmConnected
      assert.ok(
        !sidebarSource.includes("isTenantAdmin && crmConnected"),
        "Distribution item must not be gated on crmConnected, which causes intermittent disappearance on async loading/polling",
      );

      // Must be gated on tenant-admin / CRM function switches and tenant menu configuration
      assert.ok(
        sidebarSource.includes('shown("/app/distribution") && crmFunctions.distribution'),
        "Distribution item must be shown when the user is a tenant-admin and the item is enabled for the tenant",
      );

      // Distribution link must exist with proper path and data-testid
      // CRM publishing is part of Publish Content: the CRM user gets Publish Content even when its own item is off.
      assert.ok(
        sidebarSource.includes("(item.path === PUBLISH_CONTENT_PATH && canSeeCrmPublishing)"),
        "Publish Content shows for a user who may publish to the CRM",
      );
      assert.ok(sidebarSource.includes("to={PUBLISH_CONTENT_PATH}"), "without the Publishing section, Publish Content stands on its own");
      assert.ok(
        sidebarSource.includes('data-testid="nav-distribution"'),
        "Distribution link must have data-testid='nav-distribution'",
      );
    });

    it("verifies Distribution is allowed by default in tenantMenu", () => {
      // /app/distribution is a prod menu item and must always be allowed for any tenant configuration
      assert.equal(menuItemShown("/app/distribution", []), true);
      assert.equal(menuItemShown("/app/distribution", null), true);
      assert.equal(menuItemShown("/app/distribution", undefined), true);
      assert.equal(routeAllowed("/app/distribution", []), true);
    });

    it("does not poll CRM status in sidebar to prevent unnecessary background network churn", () => {
      assert.ok(
        !sidebarSource.includes("useSalesforceConnection(isTenantAdmin)"),
        "app-sidebar must not poll useSalesforceConnection; CRM status is handled in DistributionPage and DocumentDetail",
      );
    });
  });

  describe("2. Reference Data Navigation & Submenu Auto-Expansion", () => {
    it("auto-expands Admin Console and Reference Data when navigating to Reference Data routes", () => {
      // Auto-expansion effect on inRefData
      assert.ok(
        sidebarSource.includes("if (inRefData && !isPromotedAdminRoute) {\n      setAdminOpen(true);\n      setRefDataOpen(true);\n    }"),
        "app-sidebar must include useEffect to auto-expand both Admin Console and Reference Data on navigating to Reference Data routes",
      );

      // Auto-expansion effect on inAdminConsole
      assert.ok(
        sidebarSource.includes("if (inAdminConsole) setAdminOpen(true);"),
        "app-sidebar must include useEffect to auto-expand Admin Console on navigating to admin console routes",
      );
    });

    it("provides data-testids for Reference Data toggle and children container", () => {
      assert.ok(
        sidebarSource.includes('data-testid="button-reference-data"'),
        "Reference Data button must have data-testid='button-reference-data'",
      );
      assert.ok(
        sidebarSource.includes('data-testid="ref-data-children"'),
        "Reference Data children container must have data-testid='ref-data-children'",
      );
    });

    it("ensures Reference Data items are valid prod menu items or gated catalog items", () => {
      const refDataPaths = [
        "/app/admin/reference/brands",
        "/app/admin/reference/therapy-areas",
        "/app/admin/reference/molecules",
        "/app/admin/reference/countries",
        "/app/admin/reference/regulatory-authorities",
        "/app/admin/reference/pi-documents",
        "/app/admin/reference/skus",
        "/app/admin/reference/business-units",
        "/app/admin/reference/divisions",
        "/app/admin/reference/methods-of-delivery",
        "/app/admin/reference/languages",
        "/app/admin/reference/document-states",
      ];

      for (const itemPath of refDataPaths) {
        assert.equal(menuItemShown(itemPath, []), true, `${itemPath} should be shown by default`);
        assert.equal(routeAllowed(itemPath, []), true, `${itemPath} route should be allowed by default`);
      }
    });
  });

  describe("3. Admin Console Accordion & Active Pill Synchronization", () => {
    it("does not claim data-sidebar-active on button-admin-console when admin is open", () => {
      assert.ok(
        sidebarSource.includes('data-sidebar-active={adminConsoleActive && !adminOpen ? "true" : undefined}'),
        "button-admin-console must only set data-sidebar-active when collapsed (!adminOpen) to prevent active pill overlapping section labels",
      );
      assert.ok(
        sidebarSource.includes('adminConsoleActive && !adminOpen\n                        ? "text-primary-foreground"'),
        "button-admin-console must not apply white text (text-primary-foreground) when open on a light background",
      );
    });

    it("includes refDataOpen, logsOpen, and filtersOpen in useLayoutEffect dependencies for pill syncing", () => {
      const match = sidebarSource.match(/useLayoutEffect\(\(\) => \{[\s\S]*?\}, \[(?<deps>[\s\S]*?)\]\);/);
      assert.ok(match && match.groups?.deps, "useLayoutEffect for active pill must exist");
      const deps = match.groups.deps;
      assert.ok(deps.includes("refDataOpen"), "useLayoutEffect dependencies must include refDataOpen");
      assert.ok(deps.includes("logsOpen"), "useLayoutEffect dependencies must include logsOpen");
      assert.ok(deps.includes("filtersOpen"), "useLayoutEffect dependencies must include filtersOpen");
    });
  });

  describe("4. CRM Publishing & Consolidated Email Distribution Navigation Check", () => {
    // CRM Email template approvals and publishing live inside CRM Publishing -> Email Distribution
    // so there is no duplicate Admin Console menu item or duplicate UI.
    it("removes the duplicate CRM Email sidebar item from Admin Console and keeps Email Templates for system emails", () => {
      const sidebarLinks = [...sidebarSource.matchAll(/(?:path: |to=)"(\/app[^"]*)"/g)].map((m) => m[1]);
      assert.equal(sidebarLinks.filter((p) => p === "/app/admin/crm-email-templates").length, 0, "no duplicate CRM Email entry in Admin Console");
      assert.ok(sidebarLinks.includes("/app/admin/email-templates"), "the standard Email Templates entry is kept");
      assert.equal(sidebarLinks.filter((p) => p === "/app/distribution").length, 0, "no separate CRM Publishing entry: it is part of Publish Content");
      assert.equal(sidebarLinks.filter((p) => p === "/app/publishing/queue").length, 1, "one Publish Content entry");
    });

    it("gates CRM Publishing on distribution and email_template per-function switches", () => {
      assert.ok(
        sidebarSource.includes('shown("/app/distribution") && crmFunctions.distribution'),
        "the CLM Distribution capability follows the per-function switch",
      );
      assert.ok(
        sidebarSource.includes("crmEmailEnabled && shown(CRM_EMAIL_PATH)"),
        "the Email Distribution capability follows the Approved Email switch",
      );
    });

    it("redirects legacy /app/admin/crm-email-templates to CRM Publishing Email tab and guards editor/review routes", () => {
      assert.ok(appRoutesSource.includes('<Route path="admin/crm-email-templates" element={<RequireCrmFunction fn="email_template"><LegacyCrmEmailRedirect />'));
      assert.ok(appRoutesSource.includes('<Route path="admin/crm-email-templates/:key" element={<RequireCrmFunction fn="email_template" authorOnly><CrmTemplateEditorPage />'));
      assert.ok(appRoutesSource.includes('<Route path="admin/crm-email-templates/review/:id" element={<RequireCrmFunction fn="email_template"><CrmEmailReviewPage />'));
      assert.ok(!appRoutesSource.includes("/app/admin/email-templates?tab=crm"), "CRM templates no longer live in a tab of Email Templates");
      assert.ok(appRoutesSource.includes('<Route path="distribution" element={<CrmPublishingRedirect />} />'), "the old CRM Publishing address opens Publish Content's CRM tabs");
    });
  });

  describe("4b. CRM Email Approver permission", () => {
    it("gives an approver who is not a tenant admin access to CRM Publishing behind the Approved Email switch", () => {
      assert.ok(
        sidebarSource.includes("isReviewer && crmEmailEnabled && shown(CRM_EMAIL_PATH)"),
        "the publisher's CRM Publishing entry follows the Approved Email switch",
      );
      assert.ok(sidebarSource.includes('data-testid="nav-distribution"'));
    });

    it("keeps CLM Distribution and the Administration section for tenant admins only", () => {
      const distPage = fs.readFileSync(path.resolve(__dirname, "../../frontend/src/pages/distribution/index.tsx"), "utf8").replace(/\r\n/g, "\n");
      assert.ok(distPage.includes("canAccessClm: isTenantAdmin && crmFunctions.distribution"));
      assert.ok(sidebarSource.includes("{isTenantAdmin && ("));
    });

    it("keeps the template editor away from publishers and offers the permission on the Roles page", () => {
      assert.ok(appRoutesSource.includes('<RequireCrmFunction fn="email_template" authorOnly><CrmTemplateEditorPage />'));
      const roles = fs.readFileSync(path.resolve(__dirname, "../../frontend/src/pages/admin/roles.tsx"), "utf8");
      assert.ok(roles.includes('key: "crm_email.approve"') && roles.includes('label: "CRM Email Publisher"'));
    });
  });

  describe("5. Role & Permission Security Checks", () => {
    it("enforces tenant-admin restriction on Distribution and Administration", () => {
      assert.ok(
        sidebarSource.includes("const isTenantAdmin =\n    userType === \"admin\" || (user?.roles ?? []).includes(\"tenant-admin\");"),
        "isTenantAdmin must check for admin userType or tenant-admin role",
      );
      assert.ok(
        sidebarSource.includes("{isTenantAdmin && ("),
        "Administration section must be gated on isTenantAdmin",
      );
    });
  });
});
