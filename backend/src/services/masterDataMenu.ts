/**
 * Presentation metadata for the Master Data Upload entity picker.
 *
 * The uploader's hard part is not the spreadsheet, it's knowing which file to
 * do first: brands cannot land before molecules, users cannot land before the
 * roles and divisions they are assigned to. That ordering is implicit in the
 * foreign keys but invisible in a flat dropdown, so it is stated here once —
 * grouped, numbered, and with the prerequisites spelled out per entry — and
 * rendered as tooltips next to each option.
 *
 * `slug` values must match `ENTITY_REGISTRY`, `CATALOG_SHEETS`, the combined
 * catalog slug, or the Users entity; the route drops anything that does not
 * resolve, so a renamed entity degrades to "missing from the menu" rather than
 * a broken page.
 */

export interface MasterDataMenuEntry {
  slug: string;
  /** Position in the recommended end-to-end import sequence. */
  step: number;
  /** One line shown under the label in the dropdown. */
  summary: string;
  /** Full guidance behind the info icon. */
  tooltip: string;
  /** Labels of what must exist first. Empty means it can go first. */
  requires: readonly string[];
  /** Highlighted as the fast path for a fresh tenant. */
  recommended?: boolean;
}

export interface MasterDataMenuGroup {
  id: string;
  label: string;
  description: string;
  entries: readonly MasterDataMenuEntry[];
}

export const MASTER_DATA_MENU: readonly MasterDataMenuGroup[] = [
  {
    id: "bundles",
    label: "Bundles",
    description: "One workbook covering a whole dependency chain.",
    entries: [
      {
        slug: "product_catalog",
        step: 4,
        recommended: true,
        summary: "Therapy Areas, Molecules, Brands, Products, SKUs and Divisions in one file",
        tooltip:
          "The fastest way to stand up a catalog. Six sheets in dependency order, each with dropdowns of your " +
          "current values, imported in a single all-or-nothing transaction. Because the sheets run in order, a " +
          "therapy area you add on sheet 1 can be used by a molecule on sheet 2 and a brand on sheet 3 in the " +
          "same upload — which is the one thing the single-entity files cannot do.",
        requires: ["Organizations", "Countries in Scope"],
      },
    ],
  },
  {
    id: "foundation",
    label: "Foundation — import these first",
    description: "Referenced by almost everything else and created by nothing else.",
    entries: [
      {
        slug: "business_units",
        step: 1,
        summary: "Organizations that divisions hang from",
        tooltip:
          "The top of the org tree. Divisions point at an organization by name or slug, and no other upload " +
          "creates one, so this goes first. Matched on slug — the seeded \"general\" row is reused, not duplicated.",
        requires: [],
      },
      {
        slug: "countries_in_scope",
        step: 2,
        summary: "ISO country codes your tenant operates in",
        tooltip:
          "The registry that Brands' Registered Countries validates against, so load it before the catalog. " +
          "Matched on country code.",
        requires: [],
      },
      {
        slug: "regulatory_authorities",
        step: 3,
        summary: "Regulators and the frameworks they enforce",
        tooltip:
          "Reference list of authorities per country. Independent of the catalog — it can be loaded at any point.",
        requires: [],
      },
    ],
  },
  {
    id: "catalog",
    label: "Product catalog — one entity at a time",
    description: "Same columns and dropdowns as the bundle, split per entity. Import strictly top to bottom.",
    entries: [
      {
        slug: "therapy_areas",
        step: 4,
        summary: "Disease areas, optionally nested under a parent",
        tooltip:
          "The root of the catalog. Matched on name, so editing a name creates a second area instead of renaming " +
          "the first — rename in the admin screen. Parents must be listed above their children.",
        requires: [],
      },
      {
        slug: "molecules",
        step: 5,
        summary: "Active substances, linked to a therapy area",
        tooltip:
          "Matched on INN name. The Therapy Area dropdown is filled from your existing areas; an unknown area is " +
          "rejected here, so create it first or use the bundle. Parent Molecules is for fixed-dose combinations.",
        requires: ["Therapy Areas"],
      },
      {
        slug: "brands",
        step: 6,
        summary: "Marketed brands, each pointing at a molecule",
        tooltip:
          "Matched on brand name. Molecule is required, exactly as on the Brands admin screen: it is what ties a " +
          "brand to a therapy area. The Therapy Area column is a cross-check: fill it and a molecule from a " +
          "different area is rejected, which catches a mis-picked row.",
        requires: ["Molecules", "Countries in Scope"],
      },
      {
        slug: "products",
        step: 7,
        summary: "Products, one row per product code (the Salesforce product sheet)",
        tooltip:
          "Takes the columns of the Salesforce product sheet. Matched on Parent Brand + Product Code. Parent Brand " +
          "tolerates a trailing \" Group\"; Parent Molecule and Parent Therapy must already exist and agree. Dates are " +
          "m/d/yyyy; a launch date before the start date is a warning, not an error.",
        requires: ["Brands", "Molecules", "Therapy Areas"],
      },
      {
        slug: "skus",
        step: 7,
        summary: "Packs of a brand, with the code generated for you",
        tooltip:
          "Leave the code column blank for a new pack — it is generated from Brand, Strength, Pack Size and " +
          "Dosage Form using the same rule as the SKUs admin screen. Existing packs are exported with their " +
          "current code so your edits land on the right row.",
        requires: ["Brands"],
      },
    ],
  },
  {
    id: "org",
    label: "Organization and access",
    description: "Who can see what. Divisions need brands, users need roles and divisions.",
    entries: [
      {
        slug: "divisions",
        step: 8,
        summary: "Divisions and the brands each one owns",
        tooltip:
          "Matched on the slug derived from the name. The Brands column REPLACES a division's current brand list " +
          "on every import, so download first and edit in place rather than uploading a partial list.",
        requires: ["Organizations", "Brands"],
      },
      {
        slug: "roles",
        step: 9,
        summary: "Role records and their content-type access",
        tooltip:
          "Creates and updates role records only. Workflow permissions and stage ownership stay in Workflow " +
          "settings. Built-in system roles accept name, description and content-type access edits; their slug " +
          "never changes.",
        requires: [],
      },
      {
        slug: "users",
        step: 12,
        summary: "People, with their roles, divisions and manager",
        tooltip:
          "Last, because every column points at something else: roles, divisions, brand scope and a manager who " +
          "must already be a user. New users come back with a one-time temp password shown only on the import screen.",
        requires: ["Roles", "Divisions", "Brands"],
      },
    ],
  },
  {
    id: "content",
    label: "Content model",
    description: "How documents are classified and numbered. Independent of the catalog.",
    entries: [
      {
        slug: "object_types",
        step: 10,
        summary: "Content types and their document ID prefixes",
        tooltip:
          "Creates the content-type records that approval codes and lifecycles attach to. Field definitions, " +
          "lifecycles and stage ownership are configured on the admin pages, not here.",
        requires: [],
      },
      {
        slug: "content_taxonomy",
        step: 10,
        summary: "Document types users pick when creating a document",
        tooltip:
          "Matched on type code. New rows are always created as custom types; standard platform types are updated " +
          "in place when the code matches, and are deactivated rather than deleted.",
        requires: [],
      },
      {
        slug: "approval_code_templates",
        step: 11,
        summary: "Approval-code naming patterns per content type",
        tooltip:
          "Uploads the code TEMPLATES, e.g. {BRAND:3}-{YYYY}-{SEQ:4} — never the codes already issued on " +
          "documents. Sequence counters and triggering stages are left untouched.",
        requires: ["Content Types"],
      },
    ],
  },
];

const BY_SLUG = new Map<string, MasterDataMenuEntry & { group: string }>(
  MASTER_DATA_MENU.flatMap((g) => g.entries.map((e) => [e.slug, { ...e, group: g.id }] as const)),
);

export function getMenuEntry(slug: string): (MasterDataMenuEntry & { group: string }) | undefined {
  return BY_SLUG.get(slug);
}
