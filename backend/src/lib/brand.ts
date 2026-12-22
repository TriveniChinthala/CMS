// Step 16: product-owner (Sciagen) global constants — server-side
// mirror, used by email templates and watermark renderer.

export const PRODUCT_OWNER = {
  name: "Sciagen.ai",
  tagline: "Compliance technology for emerging-market pharma",
  logo_url: "/assets/sciagen-logo.png",
  primary_color: "#003D7A",
  website: "https://sciagen.com",
} as const;

export const PRODUCT = {
  name: "Sciagen CMS",
  tagline: "Content Management System",
  description: "Multi-tenant pharma promotional content management",
} as const;
