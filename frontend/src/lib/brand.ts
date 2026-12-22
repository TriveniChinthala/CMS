// Step 16: product-owner (Sciagen) global constants.
// Hardcoded; not in DB because the product owner doesn't vary per tenant.

export const PRODUCT_OWNER = {
  name: "Sciagen.ai",
  tagline: "Compliance technology for emerging-market pharma",
  logo_url: "/assets/sciagen-logo.png",
  logo_dark_url: "/assets/sciagen-logo.png",
  primary_color: "#003D7A",
  website: "https://sciagen.com",
} as const;

export const PRODUCT = {
  name: "Sciagen CMS",
  tagline: "Content Management System",
  description: "Multi-tenant pharma promotional content management",
} as const;

export const DEFAULT_TENANT_PRIMARY = "#030460";
export const DEFAULT_TENANT_SECONDARY = "#6B7280";

/** Injected by vite.config.ts from APP_VERSION / the repo-root VERSION file. */
declare const __APP_VERSION__: string | undefined;

/**
 * Offline fallback only: every version label shows GET /api/app-version
 * (AppVersionLabel). This is the build's own version, from the same source the
 * server syncs from, used only if that request fails.
 */
export const APP_VERSION: string =
  (typeof __APP_VERSION__ === "string" && __APP_VERSION__) || "";
