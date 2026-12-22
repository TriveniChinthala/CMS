// CMS-264: menu items released per tenant. Pure (no React, no path aliases) so
// backend/tests/tenantMenu.test.ts can import it.
//
// Every menu item prod had when this was introduced is always shown. The items
// below were added after that; each one is hidden until a super-admin switches
// it on for the tenant (tenants.enabled_menu_items, Platform Admin → Edit
// Tenant). A new menu item must be added here, or the test fails.
//
// A hidden item's pages are also closed to the tenant (routeAllowed, applied in
// layouts/app-layout.tsx), so a bookmark or typed URL does not reach them
// either. Each page's own permission checks still apply on top.

export interface TenantMenuItem {
  path: string;
  label: string;
  group: string;
  /** Switched on by the system, not ticked per tenant: left out of the Edit Tenant list. */
  automatic?: boolean;
}

/** The menu item that switches the product master on for a tenant (backend/src/services/productsFeature.ts). */
export const PRODUCTS_MENU_PATH = "/app/admin/reference/products";

export const TENANT_MENU_ITEMS: TenantMenuItem[] = [
  { group: "Main menu", label: "Agent Studio", path: "/app/agent-studio" },
  { group: "Main menu", label: "Team Queue", path: "/app/team-queue" },
  { group: "Main menu", label: "Review Meetings", path: "/app/review-meetings" },
  { group: "Main menu", label: "Binders", path: "/app/binders" },
  { group: "Main menu", label: "Cart", path: "/app/cart" },

  { group: "Analytics & Insights", label: "Mission Control", path: "/app/mission-control" },
  { group: "Analytics & Insights", label: "Content Velocity", path: "/app/analytics/velocity" },
  { group: "Analytics & Insights", label: "Content Coverage", path: "/app/analytics/coverage" },
  { group: "Analytics & Insights", label: "Module Analytics", path: "/app/analytics/modules" },
  { group: "Analytics & Insights", label: "Translation Coverage", path: "/app/translation-coverage" },
  { group: "Analytics & Insights", label: "Compliance Scoring", path: "/app/compliance-scoring" },

  { group: "Content Creation", label: "Briefs", path: "/app/briefs" },
  { group: "Content Creation", label: "Generate from Brief", path: "/app/generate-from-brief" },
  { group: "Content Creation", label: "AI Assistant", path: "/app/ai-assistant" },
  { group: "Content Creation", label: "AI Localization", path: "/app/ai-localization" },
  { group: "Content Creation", label: "AI Repurposing", path: "/app/ai-repurposing" },
  { group: "Content Creation", label: "Templates", path: "/app/templates" },
  { group: "Content Creation", label: "Campaigns", path: "/app/campaigns" },

  { group: "Digital Assets", label: "Asset Library", path: "/app/dam/assets" },
  { group: "Digital Assets", label: "Pack Shots", path: "/app/dam/pack-shots" },
  { group: "Digital Assets", label: "Collections", path: "/app/dam/collections" },
  { group: "Digital Assets", label: "Brand Portal", path: "/app/portal" },
  { group: "Digital Assets", label: "DAM Dashboard", path: "/app/dam/dashboard" },

  { group: "Publishing", label: "Publishing Dashboard", path: "/app/publishing" },
  { group: "Publishing", label: "Publish Content", path: "/app/publishing/queue" },
  { group: "Publishing", label: "Publication Calendar", path: "/app/publishing/calendar" },
  { group: "Publishing", label: "Publishing Analytics", path: "/app/publishing/analytics" },
  // Listed under Publishing and in the Admin Console; one switch shows both.
  { group: "Publishing", label: "Distribution Lists", path: "/app/admin/distribution-lists" },

  { group: "Admin Console", label: "Text Assets", path: "/app/admin/text-assets" },
  { group: "Admin Console", label: "Master Data", path: "/app/admin/master-data" },
  { group: "Admin Console", label: "Approval Code Registry", path: "/app/admin/approval-code-registry" },
  { group: "Admin Console", label: "Reviewer Teams", path: "/app/admin/reviewer-teams" },
  { group: "Admin Console", label: "MCP Server", path: "/app/admin/mcp-config" },
  { group: "Admin Console", label: "Webhooks", path: "/app/admin/webhooks" },
  // Not switched on by hand: /auth/me adds it for every tenant whose platform admin has Approved Email on
  // (CRM connection > email_template), so that one switch controls the menu entry and its pages.
  { group: "Admin Console", label: "CRM Email", path: "/app/admin/crm-email-templates", automatic: true },
  { group: "Admin Console", label: "Canva", path: "/app/admin/canva" },
  { group: "Admin Console", label: "Controlled Vocabularies", path: "/app/admin/controlled-vocabularies" },
  { group: "Admin Console", label: "AI Connections", path: "/app/settings/ai-connections" },
  { group: "Admin Console", label: "AI Playground", path: "/app/admin/ai-playground" },
  { group: "Admin Console", label: "Brand Guidelines", path: "/app/admin/brand-guidelines" },
  { group: "Admin Console", label: "Standard Template Library", path: "/app/admin/template-manager" },
  { group: "Admin Console", label: "MLR Checklists", path: "/app/admin/mlr-checklists" },
  { group: "Admin Console", label: "Regulatory Rules", path: "/app/admin/regulatory-rules" },
  { group: "Admin Console", label: "Terminology", path: "/app/admin/terminology" },
  { group: "Admin Console", label: "Risk Score Configuration", path: "/app/admin/risk-config" },
  { group: "Admin Console", label: "Agencies", path: "/app/admin/agencies" },
  { group: "Admin Console", label: "Agency Performance", path: "/app/admin/agency-performance" },
  { group: "Admin Console", label: "Legal Holds", path: "/app/admin/legal-holds" },
  { group: "Admin Console", label: "Binder Templates", path: "/app/admin/binder-templates" },
  { group: "Admin Console", label: "Privacy", path: "/app/admin/privacy" },
  { group: "Admin Console", label: "Publishing Channels", path: "/app/admin/publishing-channels" },
  { group: "Admin Console", label: "Email Recipient Lists", path: "/app/admin/email-recipient-lists" },
  { group: "Admin Console", label: "HCP Personas", path: "/app/admin/personas" },
  { group: "Admin Console", label: "Retention Policies", path: "/app/admin/retention" },
  { group: "Admin Console", label: "Integrations", path: "/app/admin/integrations" },
  { group: "Admin Console › Reference Data", label: "Document Categories", path: "/app/admin/reference/document-categories" },
  // The Products switch (migration 164): this one item also shows or hides the product master everywhere else (the
  // Product field on documents, the product of a SKU or an Approved Email, the Products tab of the Master Data hub).
  { group: "Admin Console › Reference Data", label: "Products (product master)", path: PRODUCTS_MENU_PATH },
  { group: "Admin Console › Reference Data", label: "SKU Code Templates", path: "/app/admin/reference/sku-code-templates" },
  { group: "Admin Console › Logs", label: "AI Audit Log", path: "/app/admin/ai-audit-log" },

  // Document page features added since prod that have no menu item of their
  // own. Not paths: `doc:` keys never match a URL, so they only gate parts of
  // the document page (pages/documents/detail.tsx, see DOC_FEATURE). Features
  // that belong to a menu item reuse that item's switch instead.
  { group: "Document page", label: "AI review assistant (summary, pre-review, AI history, Ask AI)", path: "doc:ai-review" },
  { group: "Document page", label: "SLA prediction", path: "doc:sla-prediction" },
  { group: "Document page", label: "Content reuse suggestions", path: "doc:content-reuse" },
  { group: "Document page", label: "PI / ISI safety links", path: "doc:safety-links" },
  { group: "Document page", label: "Data classification", path: "doc:data-classification" },
  { group: "Document page", label: "Priority", path: "doc:priority" },
  { group: "Document page", label: "Copy Document", path: "doc:copy-document" },
  { group: "Document page", label: "Request Amendment", path: "doc:amendments" },
  { group: "Document page", label: "Emergency Bypass", path: "doc:emergency-bypass" },
  { group: "Document page", label: "Export for LMS (SCORM)", path: "doc:scorm-export" },
  { group: "Document page", label: "Email Builder", path: "doc:email-builder" },
  { group: "Document page", label: "Translations", path: "doc:translations" },
  { group: "Document page", label: "Chain of Custody", path: "doc:chain-of-custody" },
];

/**
 * Which switch shows each document-page feature that prod's document page did
 * not have. A feature that belongs to a menu item uses that item's path, so
 * one switch shows both; the rest use their own `doc:` key above.
 */
export const DOC_FEATURE = {
  binders: "/app/binders",
  cart: "/app/cart",
  publishing: "/app/publishing/queue",
  mlrChecklist: "/app/admin/mlr-checklists",
  regulatory: "/app/admin/regulatory-rules",
  riskScore: "/app/admin/risk-config",
  canva: "/app/admin/canva",
  design: "/app/templates",
  aiReview: "doc:ai-review",
  slaPrediction: "doc:sla-prediction",
  contentReuse: "doc:content-reuse",
  safetyLinks: "doc:safety-links",
  dataClassification: "doc:data-classification",
  priority: "doc:priority",
  copyDocument: "doc:copy-document",
  amendments: "doc:amendments",
  emergencyBypass: "doc:emergency-bypass",
  scormExport: "doc:scorm-export",
  emailBuilder: "doc:email-builder",
  translations: "doc:translations",
  chainOfCustody: "doc:chain-of-custody",
} as const;

const GATED = new Set(TENANT_MENU_ITEMS.map((i) => i.path));

/** Whether a menu item shows for this tenant: always for prod's items, else only when switched on. */
export function menuItemShown(path: string, enabled: readonly string[] | null | undefined): boolean {
  return !GATED.has(path) || (enabled ?? []).includes(path);
}

/** Whether the product master is on for this tenant: the Products menu item is ticked. */
export function productsEnabled(enabled: readonly string[] | null | undefined): boolean {
  return menuItemShown(PRODUCTS_MENU_PATH, enabled);
}

/**
 * Whether the tenant may open this page. A page belongs to the menu item whose
 * path is its longest prefix ("/app/binders/12" is Binders; "/app/publishing/queue"
 * is Publish Content, not the Publishing Dashboard); pages under no item are open.
 */
/**
 * Approved Email (the automatic CRM Email item) also opens the pages CRM email design needs,
 * even when their own menu items are off: Content Creation → Templates (its Email tab) and the
 * Standard Template Library, where email layouts are designed (list and email layout builder).
 */
export function pageAllowed(pathname: string, enabled: readonly string[] | null | undefined): boolean {
  if (routeAllowed(pathname, enabled)) return true;
  // CRM publishing is part of Publish Content (its CRM tabs): either CRM item opens that page, which then
  // shows only the tabs the tenant has.
  if (pathname === "/app/publishing/queue" &&
      ((enabled ?? []).includes("/app/distribution") || (enabled ?? []).includes("/app/admin/crm-email-templates"))) return true;
  if (!(enabled ?? []).includes("/app/admin/crm-email-templates")) return false;
  return (
    pathname === "/app/templates" ||
    pathname === "/app/admin/template-manager" ||
    pathname.startsWith("/app/admin/template-manager/email/")
  );
}

export function routeAllowed(pathname: string, enabled: readonly string[] | null | undefined): boolean {
  let owner: string | null = null;
  for (const path of GATED) {
    if ((pathname === path || pathname.startsWith(path + "/")) && path.length > (owner?.length ?? 0)) owner = path;
  }
  return owner === null || (enabled ?? []).includes(owner);
}
