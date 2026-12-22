/**
 * The merge fields Salesforce and the iPad fill themselves. A {{token}} that is neither one of these, nor a
 * rep field the template declares, nor {{attachments}}, is not replaced and makes Salesforce refuse the send
 * ("Template uses the merge field ..."). Salesforce trims and lower-cases the name before looking it up, and
 * still knows {{HCP}} and {{REP}} from its first version.
 */
export const SALESFORCE_TOKENS = [
  "HCP Name", "HCP Specialty", "HCO Name", "Rep Name", "Rep Email", "Rep Phone",
  "Territory", "Product Name", "Brand Name", "Call Date", "Meeting Date", "Next Visit Date",
] as const;

const KNOWN = new Set<string>([...SALESFORCE_TOKENS.map((t) => t.toLowerCase()), "hcp", "rep"]);

/** Names the CMS used before it adopted Salesforce's; the message points the designer to the right one. */
const FORMER_NAMES: Record<string, string> = {
  recipient_name: "HCP Name",
  hcp_name: "HCP Name",
  hcp_specialty: "HCP Specialty",
  hco_name: "HCO Name",
  rep_name: "Rep Name",
  rep_email: "Rep Email",
  rep_phone: "Rep Phone",
  product_name: "Product Name",
  brand_name: "Brand Name",
  call_date: "Call Date",
  meeting_date: "Meeting Date",
  next_visit_date: "Next Visit Date",
};

const norm = (t: string) => t.trim().toLowerCase();

export function isSalesforceToken(token: string): boolean {
  return KNOWN.has(norm(token));
}

/** The tokens in `used` that Salesforce cannot fill: not its own, not a declared rep field, not {{attachments}}. */
export function unsupportedTokens(used: Iterable<string>, fieldKeys: Iterable<string>): string[] {
  const own = new Set([...fieldKeys].map(norm));
  // {{insertEmailFragments}} is the G1 fragment slot: allowed here, and limited to templates (one slot) at submit.
  return [...new Set(used)].filter((t) => !isSalesforceToken(t) && !own.has(norm(t)) && norm(t) !== "attachments" && norm(t) !== "insertemailfragments");
}

/** "Use {{HCP Name}} instead of {{recipient_name}}" where the old name has a Salesforce equivalent. */
export function unsupportedTokensMessage(tokens: string[]): string {
  const list = tokens
    .map((t) => (FORMER_NAMES[norm(t)] ? `{{${t}}} (use {{${FORMER_NAMES[norm(t)]}}})` : `{{${t}}}`))
    .join(", ");
  return `Salesforce cannot fill ${list}, so the send would fail. Use one of Salesforce's names (${SALESFORCE_TOKENS.join(", ")}) or add the value as a rep field.`;
}
