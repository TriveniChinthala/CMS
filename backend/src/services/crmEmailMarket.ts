/**
 * Approved Email: the market a template is approved for, and who it is sent as (sprint 5: P1-4, P1-11).
 *
 * MARKET (P1-4). A template is approved for the countries and language of its source document. At submit they are
 * copied onto the submission (allowed_countries = the document's ISO country codes, language_code = its language),
 * shown to the reviewers, bound into the approval hash and sent to the CRM. Salesforce refuses to send to a doctor
 * whose country is not one of them, or is not on file.
 *
 * SENDER (P1-11). Each tenant has one approved sender identity: the display name is the rep's or the company's, and
 * replies go to the rep or to one fixed address. It is copied into every submission (sender_json) so MLR reviews it
 * and the approval binds it. The From address itself is always the CRM's verified sending domain (SPF/DKIM aligned),
 * never the rep's own mailbox.
 */
import type { TenantDb } from "../db/pg/tenantDb.js";
import { CrmEmailTemplateServiceError } from "./crmEmailTemplateError.js";

export interface SenderIdentity {
  display: "rep" | "company";
  companyName: string | null;
  replyTo: "rep" | "fixed";
  replyToAddress: string | null;
}

export const DEFAULT_SENDER: SenderIdentity = { display: "rep", companyName: null, replyTo: "rep", replyToAddress: null };

const EMAIL_RE = /^[^\s@<>"]+@[^\s@<>"]+\.[A-Za-z]{2,}$/;

export async function getSenderIdentity(tdb: TenantDb): Promise<SenderIdentity> {
  const row = await tdb.get<{ sender_display: string | null; sender_company_name: string | null; reply_to_mode: string | null; reply_to_address: string | null }>(
    "SELECT sender_display, sender_company_name, reply_to_mode, reply_to_address FROM tenant_crm_oauth_settings LIMIT 1",
  );
  if (!row) return DEFAULT_SENDER;
  return {
    display: row.sender_display === "company" ? "company" : "rep",
    companyName: row.sender_company_name ?? null,
    replyTo: row.reply_to_mode === "fixed" ? "fixed" : "rep",
    replyToAddress: row.reply_to_address ?? null,
  };
}

/** Validate and store the tenant's sender identity. Needs the CRM connection row (set up by the platform admin). */
export async function saveSenderIdentity(tdb: TenantDb, raw: Record<string, unknown>): Promise<SenderIdentity> {
  const display = raw.display === "company" ? "company" : raw.display === "rep" ? "rep" : null;
  const replyTo = raw.replyTo === "fixed" ? "fixed" : raw.replyTo === "rep" ? "rep" : null;
  const companyName = typeof raw.companyName === "string" ? raw.companyName.trim().slice(0, 120) : "";
  const replyToAddress = typeof raw.replyToAddress === "string" ? raw.replyToAddress.trim().toLowerCase().slice(0, 200) : "";
  const fields: Record<string, string> = {};
  if (!display) fields.display = "Choose who the email is from: the rep or the company.";
  if (!replyTo) fields.replyTo = "Choose where replies go: the rep or a fixed address.";
  if (display === "company" && !companyName) fields.companyName = "Enter the company name shown as the sender.";
  if (/[<>"\r\n]/.test(companyName)) fields.companyName = "The company name is plain text.";
  if (replyTo === "fixed" && !EMAIL_RE.test(replyToAddress)) fields.replyToAddress = "Enter a valid reply-to address.";
  if (Object.keys(fields).length > 0) {
    throw new CrmEmailTemplateServiceError("invalid_crm_metadata", "The sender settings are invalid.", { fields });
  }
  const row = await tdb.get<{ tenant_id: number }>(
    `UPDATE tenant_crm_oauth_settings
        SET sender_display = ?, sender_company_name = ?, reply_to_mode = ?, reply_to_address = ?
      RETURNING tenant_id`,
    [display, display === "company" ? companyName : null, replyTo, replyTo === "fixed" ? replyToAddress : null],
  );
  if (!row) {
    throw new CrmEmailTemplateServiceError("crm_not_configured", "Salesforce CRM is not configured for this tenant yet. Ask the platform admin to set up the connection first.");
  }
  return getSenderIdentity(tdb);
}

function parseList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
}

/**
 * Copy the source document's market and the tenant's sender onto a submission. Called in the submit transaction
 * (and when the CRM details change), before the frozen render and the review copy are made.
 */
export async function snapshotMarketAndSender(t: TenantDb, lifecycleId: number): Promise<void> {
  const lc = await t.get<{ source_document_id: number | null }>("SELECT source_document_id FROM crm_email_template_lifecycle WHERE id = ?", [lifecycleId]);
  if (!lc) return;
  const doc = lc.source_document_id
    ? await t.get<{ countries_json: string | null; languages_json: string | null }>("SELECT countries_json, languages_json FROM documents WHERE id = ?", [lc.source_document_id])
    : null;
  const countries = [...new Set(parseList(doc?.countries_json).map((c) => c.toUpperCase()))].sort();
  const language = parseList(doc?.languages_json)[0]?.toLowerCase() ?? null;
  const sender = await getSenderIdentity(t);
  await t.run(
    "UPDATE crm_email_template_lifecycle SET allowed_countries = ?, language_code = ?, sender_json = ? WHERE id = ?",
    [countries.length > 0 ? JSON.stringify(countries) : null, language, JSON.stringify(sender), lifecycleId],
  );
}

export function parseAllowedCountries(raw: string | null | undefined): string[] {
  return parseList(raw).map((c) => c.toUpperCase());
}

export function parseSender(raw: string | null | undefined): SenderIdentity | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<SenderIdentity>;
    return {
      display: v.display === "company" ? "company" : "rep",
      companyName: v.companyName ?? null,
      replyTo: v.replyTo === "fixed" ? "fixed" : "rep",
      replyToAddress: v.replyToAddress ?? null,
    };
  } catch {
    return null;
  }
}

/** The countries as the CRM receives them: code and name (Salesforce stores either), from the tenant's reference data. */
export async function countriesForCrm(tdb: TenantDb, codes: string[]): Promise<Array<{ code: string; name: string }>> {
  if (codes.length === 0) return [];
  const rows = await tdb.all<{ country_code: string; country_name: string }>(
    `SELECT country_code, country_name FROM countries_in_scope WHERE UPPER(country_code) IN (${codes.map(() => "?").join(",")})`,
    codes,
  );
  const names = new Map(rows.map((r) => [r.country_code.toUpperCase(), r.country_name]));
  return codes.map((code) => ({ code, name: names.get(code) ?? code }));
}

/** How the sender reads in words, for reviewers and the payload check. */
export function describeSender(s: SenderIdentity | null): string {
  const who = !s || s.display === "rep" ? "the rep's name" : `"${s.companyName}"`;
  const reply = !s || s.replyTo === "rep" ? "the rep" : s.replyToAddress;
  return `From ${who} at the approved sending address; replies to ${reply}.`;
}
