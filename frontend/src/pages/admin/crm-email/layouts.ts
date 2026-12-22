import type { CrmTemplateField } from "../crm-metadata-form";

/** A ready-made starting point: wording, plus the fields the wording uses. */
export interface CrmLayout {
  id: string;
  /** Needs a brand theme: only offered to tenants that have one. */
  branded?: boolean;
  name: string;
  description: string;
  subject: string;
  headline: string;
  preheader: string;
  bodyHtml: string;
  fields: CrmTemplateField[];
}

const text = (key: string, label: string, maxLength = 80, required = true, defaultValue = ""): CrmTemplateField => ({
  key, type: "text", label, required, defaultValue, maxLength, options: [],
});

/**
 * The mandatory information of a branded email, in plain words. A starting text: the country's own prescribing
 * information must still be approved (MLR) and can replace it in the block.
 */
export const DEFAULT_MANDATORY_TEXT =
  "This message is intended for healthcare professionals only. Before prescribing, please read the full Prescribing Information (Summary of Product Characteristics). " +
  "Suspected side effects should be reported to your national authority and to Allergopharma GmbH & Co. KG.";
export const MANDATORY_BLOCK = `<div data-cms-block="mandatory"><p>${DEFAULT_MANDATORY_TEXT}</p></div>`;

/** The layouts a tenant can start from: the branded ones only when it has a brand theme. */
export const layoutsFor = (hasThemes: boolean): CrmLayout[] => CRM_LAYOUTS.filter((l) => hasThemes || !l.branded);

/** The body has a Mandatory information block with some text in it. */
export const hasMandatoryBlock = (html: string): boolean =>
  (/data-cms-block="mandatory"[^>]*>([\s\S]*?)<\/div>/i.exec(html)?.[1] ?? "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").trim() !== "";

export const CRM_LAYOUTS: CrmLayout[] = [
  {
    id: "standard",
    name: "Standard follow-up",
    description: "A short, ready-to-send follow-up. Uses only what Salesforce fills in, so it works with the current iPad.",
    subject: "Following up, {{HCP Name}}",
    headline: "Thank you for your time",
    preheader: "A short follow-up from your representative",
    bodyHtml:
      "<p>Dear {{HCP Name}},</p>\n" +
      "<p>Thank you for your time. Please let me know if you would like any further information.</p>\n" +
      "<p>Regards,<br/>{{Rep Name}}<br/>{{Rep Phone}}<br/>{{Rep Email}}</p>",
    fields: [],
  },
  {
    id: "branded-product",
    branded: true,
    name: "Branded product email",
    description: "A product message in a brand theme: key message, argument bars, documents and the required mandatory information. Pick the theme above.",
    subject: "{{Product Name}}: the information you asked for",
    headline: "Product information",
    preheader: "Approved material for your reference",
    bodyHtml:
      "<p>Dear {{HCP Name}},</p>\n" +
      "<p>Thank you for your time. As discussed, here is the approved information on {{Product Name}}.</p>\n" +
      '<div data-cms-block="highlight"><p>Write the key message here.</p></div>\n' +
      '<div data-cms-block="argument" data-title="Efficacious">A short supporting statement.</div>\n' +
      '<div data-cms-block="argument" data-title="Well tolerated">A short supporting statement.</div>\n' +
      "<div>{{attachments}}</div>\n" +
      "<p>Regards,<br/>{{Rep Name}}<br/>{{Rep Phone}}<br/>{{Rep Email}}</p>\n" +
      MANDATORY_BLOCK,
    fields: [],
  },
  {
    id: "blank",
    name: "Blank",
    description: "A greeting and a sign-off. Add everything else from the elements.",
    subject: "",
    headline: "",
    preheader: "",
    bodyHtml: "<p>Dear {{HCP Name}},</p>\n<p></p>\n<p>Regards,<br/>{{Rep Name}}</p>",
    fields: [],
  },
  {
    id: "meeting-follow-up",
    name: "Meeting follow-up",
    description: "Thank the doctor after a visit and recap the topic you discussed.",
    subject: "Thank you for your time, {{HCP Name}}",
    headline: "Thank you for meeting with me",
    preheader: "A short recap of our discussion",
    bodyHtml:
      "<p>Dear {{HCP Name}},</p>\n" +
      "<p>Thank you for taking the time to meet with me. As discussed, here is a short recap on {{topic}}.</p>\n" +
      "<p>{{personal_note}}</p>\n" +
      "<p>Please let me know if I can help with anything else.</p>\n" +
      "<p>Regards,<br/>{{Rep Name}}<br/>{{Rep Phone}}</p>",
    fields: [
      text("topic", "Topic discussed", 120),
      text("personal_note", "Personal note", 400, false),
    ],
  },
  {
    id: "product-information",
    name: "Product information",
    description: "Share approved product material. The attached documents appear as view-only links.",
    subject: "{{product_name}}: the information you asked for",
    headline: "Product information",
    preheader: "Approved material for your reference",
    bodyHtml:
      "<p>Dear {{HCP Name}},</p>\n" +
      "<p>As requested, please find the approved information on {{product_name}} below.</p>\n" +
      "<div>{{attachments}}</div>\n" +
      "<p>The documents open in a secure viewer in your browser.</p>\n" +
      "<p>Regards,<br/>{{Rep Name}}<br/>{{Rep Email}}</p>",
    fields: [text("product_name", "Product name", 80)],
  },
  {
    id: "event-invitation",
    name: "Educational event invitation",
    description: "Invite a doctor to a medical education event with the date and venue.",
    subject: "Invitation: {{event_name}}",
    headline: "You are invited",
    preheader: "{{event_name}} on {{event_date}}",
    bodyHtml:
      "<p>Dear {{HCP Name}},</p>\n" +
      "<p>We would be glad to have you join <strong>{{event_name}}</strong>.</p>\n" +
      "<p><strong>Date:</strong> {{event_date}}<br/><strong>Venue:</strong> {{event_venue}}</p>\n" +
      "<p>Please reply to confirm your attendance.</p>\n" +
      "<p>Regards,<br/>{{Rep Name}}</p>",
    fields: [
      text("event_name", "Event name", 120),
      text("event_date", "Date and time", 60),
      text("event_venue", "Venue", 120),
    ],
  },
];

/** The tokens Salesforce and the iPad fill themselves. Anything else fails the send unless it is a rep field. */
export const SALESFORCE_TOKENS = [
  "HCP Name", "HCP Specialty", "HCO Name", "Rep Name", "Rep Email", "Rep Phone",
  "Territory", "Product Name", "Brand Name", "Call Date", "Meeting Date", "Next Visit Date",
] as const;

export type ElementKind = "snippet" | "merge" | "text-field" | "picklist-field" | "attachments" | "fragment-slot";

export interface CrmElement {
  id: string;
  kind: ElementKind;
  label: string;
  hint: string;
  /** Inserted at the cursor (snippet / merge / attachments). */
  insert?: string;
}

export interface CrmElementGroup {
  id: string;
  /** Needs a brand theme: only offered to tenants that have one. */
  branded?: boolean;
  /** G1: offered in email templates only, never inside a fragment. */
  templatesOnly?: boolean;
  title: string;
  note?: string;
  items: CrmElement[];
}

/** What the editor's element palette offers. */
export const CRM_ELEMENT_GROUPS: CrmElementGroup[] = [
  {
    id: "structure",
    title: "Content blocks",
    note: "Locked wording: reps cannot change it.",
    items: [
      { id: "heading", kind: "snippet", label: "Heading", hint: "A section title", insert: "<h2>Heading</h2>" },
      { id: "paragraph", kind: "snippet", label: "Paragraph", hint: "A block of text", insert: "<p>Write your text here.</p>" },
      { id: "bullets", kind: "snippet", label: "Bullet list", hint: "Key points", insert: "<ul>\n  <li>First point</li>\n  <li>Second point</li>\n</ul>" },
      { id: "divider", kind: "snippet", label: "Divider", hint: "A thin line", insert: "<hr/>" },
      {
        id: "disclaimer", kind: "snippet", label: "Safety note", hint: "Small print for the end",
        insert: '<p style="font-size:12px;color:#6b7280">For healthcare professionals only. Please refer to the full prescribing information.</p>',
      },
    ],
  },
  {
    id: "brand",
    branded: true,
    title: "Brand blocks",
    note: "Drawn by the brand theme you pick above: its colours, type and layout. The wording is yours.",
    items: [
      { id: "b-highlight", kind: "snippet", label: "Key message", hint: "Bold text with a colour line", insert: '<div data-cms-block="highlight"><p>Write the key message here.</p></div>' },
      { id: "b-argument", kind: "snippet", label: "Argument bar", hint: "A colour bar with a check mark", insert: '<div data-cms-block="argument" data-title="Efficacious">A short supporting statement.</div>' },
      { id: "b-info", kind: "snippet", label: "Info box", hint: "A tinted box with a title", insert: '<div data-cms-block="info" data-title="Good to know">A helpful detail.</div>' },
      { id: "b-table", kind: "snippet", label: "Table", hint: "Header row in the brand colour", insert: "<table>\n  <tr><th>Column</th><th>Column</th></tr>\n  <tr><td>Value</td><td>Value</td></tr>\n</table>" },
      { id: "b-mandatory", kind: "snippet", label: "Mandatory information", hint: "Simple legal text, required", insert: MANDATORY_BLOCK },
    ],
  },
  {
    id: "merge",
    title: "Filled in by Salesforce",
    note: "Salesforce replaces these when the email is sent. Only these names work: any other {{name}} makes the send fail.",
    items: SALESFORCE_TOKENS.map((t) => ({
      id: `m-${t.toLowerCase().replace(/\s+/g, "-")}`,
      kind: "merge" as const,
      label: t,
      hint: `{{${t}}}`,
      insert: `{{${t}}}`,
    })),
  },
  {
    id: "rep-fields",
    // G1: a fragment's wording is fixed at approval, so it has no rep fields.
    templatesOnly: true,
    title: "Filled in by the rep",
    note: "The rep types or picks these on the iPad before sending.",
    items: [
      { id: "f-text", kind: "text-field", label: "Text input", hint: "Free text with a length limit" },
      { id: "f-pick", kind: "picklist-field", label: "Picklist", hint: "Choose from approved options" },
    ],
  },
  {
    id: "documents",
    title: "Documents",
    items: [
      {
        id: "attachments", kind: "attachments", label: "Attached documents", hint: "Where the view-only links go",
        insert: "<div>{{attachments}}</div>",
      },
    ],
  },
  {
    id: "fragments",
    templatesOnly: true,
    title: "Email fragments",
    note: "Reps add approved fragments (one product each) here. Set how many in Details & fields.",
    items: [
      {
        id: "fragment-slot", kind: "fragment-slot", label: "Fragment slot", hint: "Where the rep's fragments go",
        insert: "<div>{{insertEmailFragments}}</div>",
      },
    ],
  },
];

/** G1: the slot token where a rep's approved fragments go (one per template). */
export const FRAGMENT_SLOT_TOKEN = "insertEmailFragments";

export const ATTACHMENTS_TOKEN = "attachments";

/** Rep fields or attached documents make a template "rich": it publishes a schemaVersion 2 file. */
export const layoutIsRich = (l: CrmLayout, linksInBody = false): boolean =>
  l.fields.length > 0 || (!linksInBody && l.bodyHtml.includes(`{{${ATTACHMENTS_TOKEN}}}`));

/** Every {{token}} used in some text. */
export function tokensIn(...texts: string[]): Set<string> {
  const out = new Set<string>();
  for (const t of texts) for (const m of t.matchAll(/\{\{\s*([a-zA-Z0-9_]+(?: [a-zA-Z0-9_]+)*)\s*\}\}/g)) out.add(m[1]);
  return out;
}
