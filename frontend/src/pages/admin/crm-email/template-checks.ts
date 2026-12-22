import type { CrmTemplateField } from "../crm-metadata-form";
import { ATTACHMENTS_TOKEN, FRAGMENT_SLOT_TOKEN, SALESFORCE_TOKENS, hasMandatoryBlock, tokensIn } from "./layouts";
import type { Content } from "./types";

/** Tokens Salesforce fills itself, compared in lower case (Salesforce trims and lower-cases them). {{HCP}} and {{REP}} are its legacy names. */
export const MERGE_TOKENS: ReadonlySet<string> = new Set([...SALESFORCE_TOKENS.map((t) => t.toLowerCase()), "hcp", "rep"]);

/** Names the CMS used before it adopted Salesforce's; the message points the designer to the right one. */
const FORMER_NAMES: Record<string, string> = {
  recipient_name: "HCP Name", hcp_name: "HCP Name", hcp_specialty: "HCP Specialty", hco_name: "HCO Name",
  rep_name: "Rep Name", rep_email: "Rep Email", rep_phone: "Rep Phone", product_name: "Product Name",
  brand_name: "Brand Name", call_date: "Call Date", meeting_date: "Meeting Date", next_visit_date: "Next Visit Date",
};

/** Salesforce has no value for these when the doctor's or the rep's record lacks them, and an empty merge field blocks that email. */
const OFTEN_EMPTY = ["HCP Specialty", "HCO Name", "Rep Phone", "Territory", "Next Visit Date", "Meeting Date", "Call Date"];

export interface TemplateChecks {
  /** Block submitting: the approval would reject these. */
  errors: string[];
  /** Worth a look, but allowed. */
  warnings: string[];
  /** Tokens used in the subject / body. */
  used: ReadonlySet<string>;
  /** Rep fields or attached documents: publishes a schemaVersion 2 file that iPad and Salesforce must support. */
  needsRich: boolean;
}

/** What the approval will check, so the designer sees it while editing. Mirrors the server rules. */
export function checkTemplate(content: Pick<Content, "subject" | "bodyHtml">, fields: CrmTemplateField[], allowedContent: string[], linksInBody = false, themed = false, kind: "template" | "fragment" = "template"): TemplateChecks {
  const used = tokensIn(content.subject, content.bodyHtml);
  const errors: string[] = [];
  const warnings: string[] = [];
  // G1: one fragment slot per email; a fragment is fixed approved wording with no slot and no rep fields.
  const slots = `${content.subject}\n${content.bodyHtml}`.match(/\{\{\s*insertEmailFragments\s*\}\}/gi)?.length ?? 0;
  if (kind === "fragment") {
    if (slots > 0) errors.push("A fragment cannot hold a fragment slot. Remove {{insertEmailFragments}}.");
    if (fields.length > 0) errors.push("A fragment has no rep fields: its wording is fixed when it is approved.");
  } else if (slots > 1) {
    errors.push("An email can have only one fragment slot.");
  }
  for (const f of fields) {
    if (!used.has(f.key)) {
      errors.push(`The field "${f.label || f.key}" is not placed in the text. Add {{${f.key}}} where its value should go, or remove the field.`);
    }
  }
  const hasToken = used.has(ATTACHMENTS_TOKEN);
  if (allowedContent.length > 0 && !hasToken) errors.push("Allowed documents are selected but the Attached documents element is not in the email.");
  const fieldKeys = new Set(fields.map((f) => f.key));
  const unknown = [...used].filter((t) => !fieldKeys.has(t) && !MERGE_TOKENS.has(t.trim().toLowerCase()) && t !== ATTACHMENTS_TOKEN && t !== FRAGMENT_SLOT_TOKEN);
  if (unknown.length > 0) {
    const named = unknown.map((t) => {
      const better = FORMER_NAMES[t.trim().toLowerCase()];
      return better ? `{{${t}}} (use {{${better}}})` : `{{${t}}}`;
    });
    errors.push(`Salesforce cannot fill ${named.join(", ")}, so the send would fail. Use one of Salesforce's names or add it as a rep field.`);
  }
  // Salesforce puts the title in front of the doctor's name itself: "Dr. {{HCP Name}}" can print "Dr. Dr. A. Malik".
  if (/\bDr\.?\s*\{\{\s*HCP(?: Name)?\s*\}\}/i.test(`${content.subject}\n${content.bodyHtml}`)) {
    warnings.push("Salesforce adds the title to {{HCP Name}} itself, so \"Dr. {{HCP Name}}\" can print \"Dr. Dr. A. Malik\". Write just {{HCP Name}}.");
  }
  const sparse = OFTEN_EMPTY.filter((t) => [...used].some((u) => u.trim().toLowerCase() === t.toLowerCase()));
  if (sparse.length > 0) {
    warnings.push(`${sparse.map((t) => `{{${t}}}`).join(", ")} may be empty for some doctors or reps, and Salesforce blocks an email whose merge field has no value. Keep them only if that data is always filled.`);
  }
  if (themed) {
    if (!hasMandatoryBlock(content.bodyHtml)) {
      errors.push("Add the Mandatory information block with the country's prescribing/legal text: a branded email cannot be published without it.");
    }
  }
  // Documents need the rich file only when reps pick them; links written into the body keep it plain.
  return { errors, warnings, used, needsRich: fields.length > 0 || (hasToken && !linksInBody) };
}
